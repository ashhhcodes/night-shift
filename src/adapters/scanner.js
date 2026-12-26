import fs from "node:fs";
import path from "node:path";
import { TaskSource, createFingerprint, createTask } from "../contracts.js";
import { sanitizeUntrustedText } from "../engine/prompt-guard.js";
import { normalizeRepoRelPath, runTestCommand } from "../engine/verifier.js";

function unquoteYamlScalar(raw) {
  const trimmed = raw.trim();
  if (
    (trimmed.startsWith("'") && trimmed.endsWith("'")) ||
    (trimmed.startsWith('"') && trimmed.endsWith('"'))
  ) {
    return trimmed.slice(1, -1).replace(/\\\\/g, "\\");
  }
  return trimmed;
}

function stripLocationLineCol(locationValue) {
  const match = String(locationValue || "").match(/^(.*?):(\d+):(\d+)$/);
  return match ? match[1] : String(locationValue || "");
}

function toRepoRelative(targetRepo, rawPath) {
  if (!rawPath) return null;
  let cleaned = rawPath.trim();
  if (cleaned.startsWith("file:///")) {
    cleaned = cleaned.slice("file:///".length);
  }
  cleaned = decodeURIComponent(cleaned);
  if (/^\/[A-Za-z]:\//.test(cleaned)) {
    cleaned = cleaned.slice(1);
  }
  const absTarget = path.resolve(targetRepo);
  const absFile = path.resolve(absTarget, cleaned);
  const rel = path.relative(absTarget, absFile);
  if (rel.startsWith("..") || path.isAbsolute(rel)) {
    return null;
  }
  return normalizeRepoRelPath(rel);
}

export function parseTapOutput(tapText, targetRepo) {
  const lines = String(tapText || "").split(/\r?\n/);
  const failures = [];

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const notOkMatch = line.match(/^(\s*)not ok\s+(\d+)\s*-\s*(.+)$/);
    if (!notOkMatch) continue;

    const indent = notOkMatch[1];
    const title = notOkMatch[3].trim();
    const yamlIndent = `${indent}  `;
    let type = "test";
    let location = null;
    let errorText = "";
    const stackLines = [];

    if (i + 1 < lines.length && lines[i + 1].trim() === "---") {
      let j = i + 2;
      let inStack = false;
      let inErrorBlock = false;
      while (j < lines.length) {
        const yLine = lines[j];
        if (yLine === `${yamlIndent}...` || yLine.trim() === "...") {
          break;
        }
        if (inStack) {
          if (yLine.startsWith(`${yamlIndent}  `)) {
            stackLines.push(yLine.trim());
            j++;
            continue;
          }
          inStack = false;
        }
        if (inErrorBlock) {
          if (yLine.startsWith(`${yamlIndent}  `)) {
            errorText += (errorText ? "\n" : "") + yLine.trim();
            j++;
            continue;
          }
          inErrorBlock = false;
        }

        const trimmed = yLine.trim();
        if (trimmed.startsWith("type:")) {
          type = unquoteYamlScalar(trimmed.slice("type:".length));
        } else if (trimmed.startsWith("location:")) {
          location = stripLocationLineCol(unquoteYamlScalar(trimmed.slice("location:".length)));
        } else if (trimmed.startsWith("error:")) {
          const val = trimmed.slice("error:".length).trim();
          if (val === "|-" || val === "|") {
            inErrorBlock = true;
          } else {
            errorText = unquoteYamlScalar(val);
          }
        } else if (trimmed.startsWith("stack:")) {
          const val = trimmed.slice("stack:".length).trim();
          if (val === "|-" || val === "|") {
            inStack = true;
          }
        }
        j++;
      }
      i = j;
    }

    if (type === "suite") {
      continue;
    }

    const relTestFile = toRepoRelative(targetRepo, location);
    let relTargetFile = null;

    for (const sLine of stackLines) {
      const fileUrlMatch = sLine.match(/\((file:\/\/\/[^)]+?):\d+:\d+\)/);
      const rawCandidate = fileUrlMatch ? fileUrlMatch[1] : null;
      const rel = rawCandidate ? toRepoRelative(targetRepo, rawCandidate) : null;
      if (rel && rel.startsWith("src/")) {
        relTargetFile = rel;
        break;
      }
    }

    failures.push({
      title,
      testFile: relTestFile,
      targetFile: relTargetFile,
      errorText,
      stack: stackLines.join("\n")
    });
  }

  return failures;
}

async function inferTargetFilesFromTest(targetRepo, testFile) {
  const discovered = new Set();
  if (!testFile) return [];

  const fullTestPath = path.resolve(targetRepo, testFile);
  const directSrcImports = [];

  try {
    const content = await fs.promises.readFile(fullTestPath, "utf8");
    const importRegex = /from\s+["'](\.[^"']*?\/src\/[^"']+)["']/g;
    let match;
    while ((match = importRegex.exec(content)) !== null) {
      const resolved = path.resolve(path.dirname(fullTestPath), match[1]);
      const rel = normalizeRepoRelPath(path.relative(targetRepo, resolved));
      if (rel.startsWith("src/")) {
        discovered.add(rel);
        directSrcImports.push(resolved);
      }
    }
  } catch {
    // ignore read failure and fall back to naming convention
  }

  // One-hop transitive local imports from discovered src/ files (captures multi-file contracts).
  for (const srcAbs of directSrcImports) {
    try {
      const srcText = await fs.promises.readFile(srcAbs, "utf8");
      const relRegex = /from\s+["'](\.[^"']+)["']/g;
      let m;
      while ((m = relRegex.exec(srcText)) !== null) {
        const resolved = path.resolve(path.dirname(srcAbs), m[1]);
        const rel = normalizeRepoRelPath(path.relative(targetRepo, resolved));
        if (rel.startsWith("src/") && fs.existsSync(resolved)) {
          discovered.add(rel);
        }
      }
    } catch {
      // ignore missing/unreadable imported file
    }
  }

  if (discovered.size === 0) {
    const base = path.basename(testFile).replace(/\.(test|spec)\.(js|mjs|cjs|ts)$/i, "");
    for (const ext of [".js", ".mjs", ".ts"]) {
      const candidate = `src/${base}${ext}`;
      if (fs.existsSync(path.resolve(targetRepo, candidate))) {
        discovered.add(candidate);
        break;
      }
    }
  }

  return [...discovered];
}

async function findRepoTestFiles(targetRepo) {
  const results = [];
  const ignoredDirs = new Set([".git", "node_modules", ".worktrees", "runs", "reports"]);

  async function walk(dir) {
    let entries;
    try {
      entries = await fs.promises.readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (entry.isDirectory()) {
        if (!ignoredDirs.has(entry.name)) {
          await walk(path.join(dir, entry.name));
        }
      } else if (entry.isFile()) {
        const full = path.join(dir, entry.name);
        const rel = normalizeRepoRelPath(path.relative(targetRepo, full));
        if (/\.(test|spec)\.(js|mjs|cjs|ts)$/i.test(rel)) {
          results.push(rel);
        }
      }
    }
  }

  await walk(path.resolve(targetRepo));
  return results.sort();
}

export async function scanNodeTests({ targetRepo, timeoutMs = 60_000 }) {
  const allTestFiles = await findRepoTestFiles(targetRepo);
  const res = await runTestCommand({
    cwd: targetRepo,
    cmd: process.execPath,
    args: ["--test", "--test-reporter=tap"],
    timeoutMs
  });

  if (res.exitCode === 0) {
    return {
      tasks: [],
      baselinePassingTests: allTestFiles,
      rawOutput: res.output,
      exitCode: 0
    };
  }

  const rawFailures = parseTapOutput(res.output, targetRepo);
  const failingTestFilesLower = new Set(
    rawFailures.map((f) => normalizeRepoRelPath(f.testFile || "").toLowerCase()).filter(Boolean)
  );
  const regressionTestFiles = allTestFiles.filter(
    (f) => !failingTestFilesLower.has(f.toLowerCase())
  );

  const grouped = new Map();

  for (const failure of rawFailures) {
    const inferredFiles = await inferTargetFilesFromTest(targetRepo, failure.testFile);
    const targetFiles = [...new Set([failure.targetFile, ...inferredFiles].filter(Boolean))];
    const targetFile = failure.targetFile || targetFiles[0] || null;
    const groupKey = `${failure.testFile || "unknown"}::${targetFile || failure.title}`;
    if (!grouped.has(groupKey)) {
      grouped.set(groupKey, {
        testFile: failure.testFile,
        targetFile,
        targetFiles,
        failures: []
      });
    } else {
      const existing = grouped.get(groupKey);
      existing.targetFiles = [...new Set([...existing.targetFiles, ...targetFiles])];
    }
    grouped.get(groupKey).failures.push(failure);
  }

  const tasks = [];
  for (const group of grouped.values()) {
    const subject = group.targetFile || group.testFile || group.failures[0]?.title || "failing-test";
    const title = `Fix failing tests for ${subject}`;
    const failureOutput = group.failures
      .map(
        (f) =>
          `Test: ${f.title}\nError: ${f.errorText || "(see stack)"}\nStack:\n${f.stack || "(no stack)"}`
      )
      .join("\n\n---\n\n");

    const fingerprint = createFingerprint({
      source: TaskSource.NODE_TEST,
      title,
      testFile: group.testFile,
      targetFile: group.targetFile
    });

    tasks.push(
      createTask({
        source: TaskSource.NODE_TEST,
        title,
        description: `${group.failures.length} failing test(s) in ${group.testFile || "suite"}`,
        testFile: group.testFile,
        targetFile: group.targetFile,
        targetFiles: group.targetFiles?.length
          ? group.targetFiles
          : group.targetFile
            ? [group.targetFile]
            : [],
        failureOutput,
        fingerprint,
        metadata: {
          failingTestNames: group.failures.map((f) => f.title),
          failureCount: group.failures.length,
          regressionTestFiles
        }
      })
    );
  }

  return {
    tasks,
    baselinePassingTests: regressionTestFiles,
    rawOutput: res.output,
    exitCode: res.exitCode
  };
}

function extractRepoFilePaths(text) {
  const matches = new Set();
  const regex = /\b((?:src|lib|app|packages)\/[A-Za-z0-9_./-]+\.(?:js|mjs|cjs|ts|tsx|jsx))\b/g;
  let m;
  while ((m = regex.exec(String(text || ""))) !== null) {
    matches.add(normalizeRepoRelPath(m[1]));
  }
  return [...matches];
}

export async function scanGitHubIssues({
  token = process.env.GITHUB_TOKEN,
  repo = process.env.GITHUB_REPO,
  labels = "",
  limit = 20,
  fetchImpl = fetch,
  timeoutMs = 15_000
} = {}) {
  if (!token || !repo) {
    return {
      tasks: [],
      skipped: true,
      reason: "GITHUB_TOKEN or GITHUB_REPO unset (GitHub Issues scanner skipped)"
    };
  }

  const parts = String(repo).trim().split("/");
  if (parts.length !== 2 || !parts[0] || !parts[1]) {
    return {
      tasks: [],
      skipped: true,
      reason: `Invalid GITHUB_REPO format "${repo}" (expected owner/repo)`
    };
  }
  const [owner, name] = parts;
  const query = new URLSearchParams({
    state: "open",
    per_page: String(Math.min(100, Math.max(1, Number(limit) || 20)))
  });
  if (labels) {
    query.set("labels", String(labels));
  }
  const url = `https://api.github.com/repos/${encodeURIComponent(owner)}/${encodeURIComponent(name)}/issues?${query.toString()}`;

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(new Error(`GitHub API timed out after ${timeoutMs}ms`)), timeoutMs);

  try {
    const response = await fetchImpl(url, {
      method: "GET",
      headers: {
        Accept: "application/vnd.github+json",
        Authorization: `Bearer ${token}`,
        "User-Agent": "night-shift-maintainer"
      },
      signal: controller.signal
    });
    clearTimeout(timer);

    if (!response.ok) {
      return {
        tasks: [],
        skipped: false,
        error: `GitHub API HTTP ${response.status}`
      };
    }

    const items = await response.json();
    if (!Array.isArray(items)) {
      return {
        tasks: [],
        skipped: false,
        error: "GitHub API returned non-array payload"
      };
    }

    const tasks = [];
    for (const item of items) {
      if (!item || item.pull_request) {
        continue;
      }
      const extractedFiles = extractRepoFilePaths(`${item.title || ""}\n${item.body || ""}`);
      const sanitizedBody = sanitizeUntrustedText(item.body || "", { maxChars: 3500 });
      const title = `GitHub #${item.number}: ${String(item.title || "Untitled issue").slice(0, 120)}`;
      const fingerprint = createFingerprint({
        source: TaskSource.GITHUB_ISSUE,
        title: `issue-${item.number}`,
        testFile: "",
        targetFile: extractedFiles[0] || String(item.number)
      });

      tasks.push(
        createTask({
          source: TaskSource.GITHUB_ISSUE,
          title,
          description: sanitizedBody,
          targetFile: extractedFiles[0] || null,
          targetFiles: extractedFiles,
          failureOutput: sanitizedBody,
          fingerprint,
          metadata: {
            issueNumber: item.number,
            htmlUrl: item.html_url || null,
            labels: Array.isArray(item.labels) ? item.labels.map((l) => l?.name || l).filter(Boolean) : []
          }
        })
      );
    }

    const dedupedTasks = new Map();
    for (const t of tasks) {
      if (!dedupedTasks.has(t.fingerprint)) dedupedTasks.set(t.fingerprint, t);
    }
    const uniqueTasks = [...dedupedTasks.values()];

    return {
      tasks: uniqueTasks,
      skipped: false,
      taskCount: uniqueTasks.length
    };
  } catch (err) {
    clearTimeout(timer);
    return {
      tasks: [],
      skipped: false,
      error: `GitHub Issues scan failed: ${err.message}`
    };
  }
}

export async function scanSonarQube({
  token = process.env.SONAR_TOKEN,
  projectKey = process.env.SONAR_PROJECT_KEY,
  baseUrl = process.env.SONAR_HOST_URL || "https://sonarcloud.io",
  limit = 20,
  fetchImpl = fetch,
  timeoutMs = 15_000
} = {}) {
  if (!token || !projectKey) {
    return {
      tasks: [],
      skipped: true,
      reason: "SONAR_TOKEN or SONAR_PROJECT_KEY unset (SonarQube scanner skipped)"
    };
  }

  const cleanBase = String(baseUrl || "https://sonarcloud.io").replace(/\/+$/, "");
  const query = new URLSearchParams({
    componentKeys: String(projectKey),
    resolved: "false",
    types: "BUG,CODE_SMELL,VULNERABILITY",
    ps: String(Math.min(100, Math.max(1, Number(limit) || 20)))
  });
  const url = `${cleanBase}/api/issues/search?${query.toString()}`;

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(new Error(`SonarQube API timed out after ${timeoutMs}ms`)), timeoutMs);

  try {
    const response = await fetchImpl(url, {
      method: "GET",
      headers: {
        Accept: "application/json",
        Authorization: `Bearer ${token}`
      },
      signal: controller.signal
    });
    clearTimeout(timer);

    if (!response.ok) {
      return {
        tasks: [],
        skipped: false,
        error: `SonarQube API HTTP ${response.status}`
      };
    }

    const data = await response.json();
    const issues = Array.isArray(data?.issues) ? data.issues : [];
    const prefix = `${projectKey}:`;
    const tasks = [];

    for (const issue of issues) {
      const rawComp = String(issue?.component || "");
      const relFile = normalizeRepoRelPath(
        rawComp.startsWith(prefix) ? rawComp.slice(prefix.length) : rawComp.split(":").pop() || ""
      );
      const safeMessage = sanitizeUntrustedText(
        `${issue?.type || "ISSUE"} (${issue?.severity || "MAJOR"}) [${issue?.rule || "unknown"}] at line ${issue?.line ?? "?"}: ${issue?.message || ""}`,
        { maxChars: 2000 }
      );
      const title = `Sonar ${issue?.rule || issue?.key}: ${relFile || "repo"}`;
      const fingerprint = createFingerprint({
        source: TaskSource.SONARQUBE,
        title: String(issue?.rule || issue?.key || ""),
        testFile: "",
        targetFile: relFile
      });

      tasks.push(
        createTask({
          source: TaskSource.SONARQUBE,
          title,
          description: safeMessage,
          targetFile: relFile || null,
          targetFiles: relFile ? [relFile] : [],
          failureOutput: safeMessage,
          fingerprint,
          metadata: {
            sonarKey: issue?.key || null,
            rule: issue?.rule || null,
            severity: issue?.severity || null,
            type: issue?.type || null,
            line: issue?.line ?? null
          }
        })
      );
    }

    const dedupedTasks = new Map();
    for (const t of tasks) {
      if (!dedupedTasks.has(t.fingerprint)) dedupedTasks.set(t.fingerprint, t);
    }
    const uniqueTasks = [...dedupedTasks.values()];

    return {
      tasks: uniqueTasks,
      skipped: false,
      taskCount: uniqueTasks.length
    };
  } catch (err) {
    clearTimeout(timer);
    return {
      tasks: [],
      skipped: false,
      error: `SonarQube scan failed: ${err.message}`
    };
  }
}

export function normalizeSourcesList(sourcesInput) {
  const rawList = Array.isArray(sourcesInput)
    ? sourcesInput
    : String(sourcesInput || "local_test")
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean);

  const normalized = new Set();
  for (const item of rawList) {
    const lower = item.toLowerCase();
    if (lower === "local_test" || lower === "node_test" || lower === "local") {
      normalized.add("local_test");
    } else if (lower === "github_issue" || lower === "github") {
      normalized.add("github_issue");
    } else if (lower === "sonarqube" || lower === "sonar") {
      normalized.add("sonarqube");
    } else {
      throw new Error(`Unsupported scanner source "${item}". Expected local_test, github_issue, or sonarqube.`);
    }
  }
  return [...normalized];
}

export async function scanAll({
  targetRepo,
  sources = ["local_test"],
  env = process.env,
  fetchImpl = fetch,
  timeoutMs = 60_000
}) {
  const enabled = normalizeSourcesList(sources);
  const enabledSet = new Set(enabled);

  const localResult = enabledSet.has("local_test")
    ? await scanNodeTests({ targetRepo, timeoutMs })
    : { tasks: [], baselinePassingTests: [], skipped: true, exitCode: 0 };

  const githubResult = enabledSet.has("github_issue")
    ? await scanGitHubIssues({
        token: env.GITHUB_TOKEN,
        repo: env.GITHUB_REPO,
        fetchImpl
      })
    : { tasks: [], skipped: true, reason: "source not enabled via --sources" };

  const sonarResult = enabledSet.has("sonarqube")
    ? await scanSonarQube({
        token: env.SONAR_TOKEN,
        projectKey: env.SONAR_PROJECT_KEY,
        baseUrl: env.SONAR_HOST_URL,
        fetchImpl
      })
    : { tasks: [], skipped: true, reason: "source not enabled via --sources" };

  const deduped = new Map();
  for (const task of [...localResult.tasks, ...githubResult.tasks, ...sonarResult.tasks]) {
    if (!deduped.has(task.fingerprint)) {
      deduped.set(task.fingerprint, task);
    }
  }

  return {
    tasks: [...deduped.values()],
    baselinePassingTests: localResult.baselinePassingTests || [],
    scannerStatus: {
      localTest: enabledSet.has("local_test")
        ? { exitCode: localResult.exitCode, taskCount: localResult.tasks.length }
        : { skipped: true, reason: "source not enabled via --sources" },
      githubIssues: {
        skipped: Boolean(githubResult.skipped),
        reason: githubResult.reason || null,
        error: githubResult.error || null,
        taskCount: githubResult.tasks.length
      },
      sonarqube: {
        skipped: Boolean(sonarResult.skipped),
        reason: sonarResult.reason || null,
        error: sonarResult.error || null,
        taskCount: sonarResult.tasks.length
      }
    }
  };
}
