import { spawn } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { isPathInsideRoot } from "../engine/verifier.js";
import {
  listTargetBranches,
  listTraces,
  loadBranchDiff,
  loadEvals,
  loadOverview,
  loadTrace,
  sanitizeForResponse,
  sanitizeSecretString
} from "./data.js";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const PUBLIC_DIR = path.join(REPO_ROOT, "src", "ui", "public");
const ALLOWED_DRY_RUN_SOURCES = new Set(["local_test", "github_issue", "sonarqube"]);
const MAX_BODY_BYTES = 16 * 1024;
const DRY_RUN_TIMEOUT_MS = 60_000;

const MIME_TYPES = Object.freeze({
  ".html": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml"
});

const SECURITY_HEADERS = Object.freeze({
  "X-Content-Type-Options": "nosniff",
  "Cache-Control": "no-store",
  "Referrer-Policy": "no-referrer",
  "Content-Security-Policy":
    "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self'; frame-ancestors 'none'"
});

function setSecurityHeaders(res) {
  for (const [key, value] of Object.entries(SECURITY_HEADERS)) {
    res.setHeader(key, value);
  }
}

function sendJson(res, statusCode, payload) {
  setSecurityHeaders(res);
  res.statusCode = statusCode;
  res.setHeader("Content-Type", "application/json; charset=utf-8");
  res.end(JSON.stringify(sanitizeForResponse(payload)));
}

function isLoopbackHostname(hostname) {
  return hostname === "127.0.0.1" || hostname === "localhost";
}

function isAllowedHostAndOrigin(req, expectedPort) {
  const hostHeader = String(req.headers.host || "").trim();
  if (!hostHeader) {
    return { ok: false, reason: "Missing Host header" };
  }
  let hostUrl;
  try {
    hostUrl = new URL(`http://${hostHeader}`);
  } catch {
    return { ok: false, reason: "Invalid Host header" };
  }
  if (!isLoopbackHostname(hostUrl.hostname)) {
    return { ok: false, reason: "Non-loopback Host header rejected" };
  }
  if (expectedPort && hostUrl.port && Number(hostUrl.port) !== Number(expectedPort)) {
    return { ok: false, reason: "Host port mismatch" };
  }

  const originHeader = req.headers.origin;
  if (originHeader !== undefined) {
    let originUrl;
    try {
      originUrl = new URL(String(originHeader));
    } catch {
      return { ok: false, reason: "Invalid Origin header" };
    }
    if (!isLoopbackHostname(originUrl.hostname)) {
      return { ok: false, reason: "Cross-origin request rejected" };
    }
    if (expectedPort && originUrl.port && Number(originUrl.port) !== Number(expectedPort)) {
      return { ok: false, reason: "Cross-port Origin rejected" };
    }
  }
  return { ok: true };
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    let size = 0;
    let body = "";
    req.on("data", (chunk) => {
      size += chunk.length;
      if (size > MAX_BODY_BYTES) {
        reject(Object.assign(new Error("Request body too large"), { statusCode: 413 }));
        req.destroy();
        return;
      }
      body += chunk.toString("utf8");
    });
    req.on("end", () => {
      if (!body.trim()) {
        resolve({});
        return;
      }
      try {
        const parsed = JSON.parse(body);
        if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
          reject(Object.assign(new Error("JSON body must be an object"), { statusCode: 400 }));
          return;
        }
        resolve(parsed);
      } catch {
        reject(Object.assign(new Error("Invalid JSON body"), { statusCode: 400 }));
      }
    });
    req.on("error", reject);
  });
}

function writeSseEvent(res, event, data) {
  if (res.writableEnded || res.destroyed) return;
  const payload = JSON.stringify(sanitizeForResponse(data));
  res.write(`event: ${event}\ndata: ${payload}\n\n`);
}

function resolveDefaultTargetRepo() {
  const fromEnv = process.env.TARGET_REPO_PATH;
  if (fromEnv && fs.existsSync(fromEnv)) {
    return path.resolve(fromEnv);
  }
  const sandboxDefault = path.resolve("D:\\nightshift\\sandbox-target");
  if (fs.existsSync(sandboxDefault)) {
    return sandboxDefault;
  }
  return fromEnv ? path.resolve(fromEnv) : null;
}

export function parseUiCliArgs(argv) {
  const opts = {
    port: Number.parseInt(process.env.UI_PORT || "", 10) || 4173,
    target: null,
    stateDir: null,
    reportPath: null
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--port" && argv[i + 1]) {
      opts.port = Number.parseInt(argv[++i], 10) || 4173;
    } else if (arg === "--target" && argv[i + 1]) {
      opts.target = argv[++i];
    } else if (arg === "--state-dir" && argv[i + 1]) {
      opts.stateDir = argv[++i];
    } else if (arg === "--report-path" && argv[i + 1]) {
      opts.reportPath = argv[++i];
    }
  }
  return opts;
}

function serveStaticFile(res, urlPath, publicDir) {
  const normalizedReq = urlPath === "/" ? "index.html" : urlPath.replace(/^\/+/, "");
  if (normalizedReq.includes("\0") || normalizedReq.includes("\\") || normalizedReq.includes("..")) {
    sendJson(res, 400, { error: "Invalid static path" });
    return;
  }
  // Decode defensively and re-check traversal.
  let decoded;
  try {
    decoded = decodeURIComponent(normalizedReq);
  } catch {
    sendJson(res, 400, { error: "Invalid URL encoding" });
    return;
  }
  if (decoded.includes("\0") || decoded.includes("..") || decoded.startsWith("/") || decoded.includes("\\")) {
    sendJson(res, 400, { error: "Invalid static path" });
    return;
  }

  const resolvedPublic = path.resolve(publicDir);
  const fullPath = path.resolve(resolvedPublic, decoded);
  if (!isPathInsideRoot(resolvedPublic, fullPath) || fullPath === resolvedPublic) {
    sendJson(res, 400, { error: "Path traversal blocked" });
    return;
  }

  fs.promises
    .stat(fullPath)
    .then(async (stat) => {
      if (!stat.isFile()) {
        sendJson(res, 404, { error: "Not found" });
        return;
      }
      const ext = path.extname(fullPath).toLowerCase();
      const mime = MIME_TYPES[ext];
      if (!mime) {
        sendJson(res, 404, { error: "Not found" });
        return;
      }
      const content = await fs.promises.readFile(fullPath);
      setSecurityHeaders(res);
      res.statusCode = 200;
      res.setHeader("Content-Type", mime);
      res.end(content);
    })
    .catch((err) => {
      if (err?.code === "ENOENT") {
        sendJson(res, 404, { error: "Not found" });
      } else {
        sendJson(res, 500, { error: "Failed to read static asset" });
      }
    });
}

export function createUiServer({
  stateDir = path.join(REPO_ROOT, "runs"),
  reportPath = path.join(REPO_ROOT, "reports", "morning-report.md"),
  evalResultsDir = path.join(REPO_ROOT, "evals", "results"),
  tasksPath = path.join(REPO_ROOT, "evals", "tasks.json"),
  targetRepo = undefined,
  publicDir = PUBLIC_DIR,
  host = "127.0.0.1",
  port = 4173,
  dryRunArgsBuilder = null,
  dryRunRunner = null
} = {}) {
  if (host !== "127.0.0.1" && host !== "localhost") {
    throw new Error(`Refusing to bind Control Tower UI to non-loopback host "${host}". Use "127.0.0.1".`);
  }

  const resolvedStateDir = path.resolve(stateDir);
  const resolvedReportPath = path.resolve(reportPath);
  const resolvedEvalResultsDir = path.resolve(evalResultsDir);
  const resolvedTasksPath = path.resolve(tasksPath);
  const resolvedTargetRepo = targetRepo === undefined ? resolveDefaultTargetRepo() : targetRepo ? path.resolve(targetRepo) : null;

  let dryRunActive = false;

  const server = http.createServer(async (req, res) => {
    const method = req.method || "GET";
    let parsedUrl;
    try {
      parsedUrl = new URL(req.url || "/", `http://${host}`);
    } catch {
      sendJson(res, 400, { error: "Invalid request URL" });
      return;
    }

    const pathname = parsedUrl.pathname;
    const rawPath = String(req.url || "/").split("?")[0];

    // Check raw path for encoded or literal traversal before routing.
    if (rawPath.includes("..") || /%2e%2e/i.test(rawPath) || /%5c/i.test(rawPath)) {
      sendJson(res, 400, { error: "Path traversal blocked" });
      return;
    }

    try {
      if (method === "GET" && pathname === "/api/health") {
        const [traces, evals, branchInfo] = await Promise.all([
          listTraces({ stateDir: resolvedStateDir }),
          loadEvals({ evalResultsDir: resolvedEvalResultsDir, tasksPath: resolvedTasksPath }),
          listTargetBranches({ targetRepo: resolvedTargetRepo })
        ]);
        const hasReport = fs.existsSync(resolvedReportPath);
        sendJson(res, 200, {
          ok: true,
          bindHost: host,
          readOnly: true,
          targetRepoConfigured: branchInfo.configured,
          targetRepo: branchInfo.targetRepo,
          targetRepoReason: branchInfo.reason || null,
          hasRuns: traces.length > 0 || fs.existsSync(path.join(resolvedStateDir, "checkpoint.json")),
          hasReport,
          traceCount: traces.length,
          evalCount: evals.totalResultFiles,
          branchCount: branchInfo.branches.length,
          dryRunActive
        });
        return;
      }

      if (method === "GET" && pathname === "/api/overview") {
        const overview = await loadOverview({
          stateDir: resolvedStateDir,
          reportPath: resolvedReportPath
        });
        sendJson(res, 200, overview);
        return;
      }

      if (method === "GET" && pathname === "/api/traces") {
        const traces = await listTraces({ stateDir: resolvedStateDir });
        sendJson(res, 200, { traces });
        return;
      }

      if (method === "GET" && pathname.startsWith("/api/traces/")) {
        const encodedId = pathname.slice("/api/traces/".length);
        const runId = decodeURIComponent(encodedId);
        const trace = await loadTrace({ stateDir: resolvedStateDir, runId });
        sendJson(res, 200, trace);
        return;
      }

      if (method === "GET" && pathname === "/api/evals") {
        const evals = await loadEvals({
          evalResultsDir: resolvedEvalResultsDir,
          tasksPath: resolvedTasksPath
        });
        sendJson(res, 200, evals);
        return;
      }

      if (method === "GET" && pathname === "/api/diffs") {
        const listing = await listTargetBranches({ targetRepo: resolvedTargetRepo });
        sendJson(res, 200, listing);
        return;
      }

      if (method === "GET" && pathname.startsWith("/api/diffs/")) {
        const encodedBranch = pathname.slice("/api/diffs/".length);
        const branch = decodeURIComponent(encodedBranch);
        const diff = await loadBranchDiff({ targetRepo: resolvedTargetRepo, branch });
        sendJson(res, 200, diff);
        return;
      }

      if (method === "POST" && pathname === "/api/runs/dry-run") {
        const boundPort = server.address()?.port || port;
        const access = isAllowedHostAndOrigin(req, boundPort);
        if (!access.ok) {
          sendJson(res, 403, { error: access.reason });
          return;
        }

        if (dryRunActive) {
          sendJson(res, 409, { error: "A dry-run scan is already active" });
          return;
        }

        const body = await readJsonBody(req);
        const allowedBodyKeys = new Set(["sources"]);
        for (const key of Object.keys(body)) {
          if (!allowedBodyKeys.has(key)) {
            sendJson(res, 400, { error: `Disallowed field "${key}" in dry-run request` });
            return;
          }
        }

        const rawSources = body.sources === undefined ? ["local_test"] : body.sources;
        if (!Array.isArray(rawSources) || rawSources.length === 0) {
          sendJson(res, 400, { error: "sources must be a non-empty array" });
          return;
        }
        const validatedSources = [];
        for (const src of rawSources) {
          if (typeof src !== "string" || !ALLOWED_DRY_RUN_SOURCES.has(src)) {
            sendJson(res, 400, { error: `Disallowed source "${String(src)}"` });
            return;
          }
          if (!validatedSources.includes(src)) {
            validatedSources.push(src);
          }
        }

        if (!resolvedTargetRepo || !fs.existsSync(resolvedTargetRepo)) {
          sendJson(res, 400, { error: "Target repository is not configured or does not exist" });
          return;
        }

        dryRunActive = true;
        setSecurityHeaders(res);
        res.statusCode = 200;
        res.setHeader("Content-Type", "text/event-stream; charset=utf-8");
        res.setHeader("Connection", "keep-alive");
        res.flushHeaders?.();

        const args = dryRunArgsBuilder
          ? dryRunArgsBuilder({
              targetRepo: resolvedTargetRepo,
              sources: validatedSources,
              stateDir: resolvedStateDir,
              reportPath: resolvedReportPath
            })
          : [
              path.join(REPO_ROOT, "src", "index.js"),
              "--target",
              resolvedTargetRepo,
              "--sources",
              validatedSources.join(","),
              "--dry-run",
              "--state-dir",
              resolvedStateDir,
              "--report-path",
              resolvedReportPath
            ];

        writeSseEvent(res, "start", {
          mode: "dry-run",
          sources: validatedSources,
          targetRepo: resolvedTargetRepo
        });

        let finished = false;
        let child = null;
        let timeoutId = null;

        const finish = (eventName, payload) => {
          if (finished) return;
          finished = true;
          dryRunActive = false;
          if (timeoutId) clearTimeout(timeoutId);
          writeSseEvent(res, eventName, payload);
          if (!res.writableEnded) {
            res.end();
          }
        };

        const killChild = () => {
          if (child && child.exitCode === null && child.signalCode === null) {
            child.kill("SIGKILL");
          }
        };

        req.on("close", () => {
          if (!finished) {
            killChild();
            dryRunActive = false;
            finished = true;
            if (timeoutId) clearTimeout(timeoutId);
          }
        });

        timeoutId = setTimeout(() => {
          killChild();
          finish("error", { message: `Dry-run timed out after ${DRY_RUN_TIMEOUT_MS / 1000}s` });
        }, DRY_RUN_TIMEOUT_MS);

        if (dryRunRunner) {
          Promise.resolve()
            .then(() =>
              dryRunRunner({
                sources: validatedSources,
                targetRepo: resolvedTargetRepo,
                stateDir: resolvedStateDir,
                reportPath: resolvedReportPath,
                emit: (event, data) => writeSseEvent(res, event, data)
              })
            )
            .then((result) => {
              finish("done", { exitCode: result?.exitCode ?? 0 });
            })
            .catch((err) => {
              finish("error", { message: sanitizeSecretString(err?.message || "Dry-run failed") });
            });
          return;
        }

        child = spawn(process.execPath, args, {
          cwd: REPO_ROOT,
          shell: false,
          windowsHide: true,
          stdio: ["ignore", "pipe", "pipe"]
        });

        child.stdout.on("data", (chunk) => {
          writeSseEvent(res, "stdout", { text: sanitizeSecretString(chunk.toString("utf8")) });
        });
        child.stderr.on("data", (chunk) => {
          writeSseEvent(res, "stderr", { text: sanitizeSecretString(chunk.toString("utf8")) });
        });
        child.on("error", (err) => {
          finish("error", { message: sanitizeSecretString(err.message) });
        });
        child.on("close", (code) => {
          finish("done", { exitCode: code ?? 1 });
        });
        return;
      }

      if (pathname.startsWith("/api/")) {
        sendJson(res, 404, { error: "API route not found" });
        return;
      }

      if (method !== "GET" && method !== "HEAD") {
        sendJson(res, 405, { error: "Method not allowed" });
        return;
      }

      serveStaticFile(res, pathname, publicDir);
    } catch (err) {
      const code = Number(err?.statusCode) || 500;
      sendJson(res, code, {
        error: sanitizeSecretString(err?.message || "Internal server error")
      });
    }
  });

  return server;
}

const isMainModule =
  process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));

if (isMainModule) {
  const opts = parseUiCliArgs(process.argv.slice(2));
  const server = createUiServer({
    port: opts.port,
    targetRepo: opts.target || undefined,
    stateDir: opts.stateDir || path.join(REPO_ROOT, "runs"),
    reportPath: opts.reportPath || path.join(REPO_ROOT, "reports", "morning-report.md")
  });

  const shutdown = () => {
    server.close(() => {
      process.exit(0);
    });
    setTimeout(() => process.exit(0), 2000).unref();
  };
  process.once("SIGINT", shutdown);
  process.once("SIGTERM", shutdown);

  server.listen(opts.port, "127.0.0.1", () => {
    const addr = server.address();
    console.log(`Night Shift Control Tower running (read-only) at http://127.0.0.1:${addr.port}`);
  });
}
