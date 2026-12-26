import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { DEFAULT_POLICY, createVerificationResult } from "../contracts.js";
import { runGit } from "./worktree.js";

export function normalizeRepoRelPath(filePath) {
  let cleaned = String(filePath || "").trim();
  if (cleaned.startsWith('"') && cleaned.endsWith('"') && cleaned.length >= 2) {
    cleaned = cleaned.slice(1, -1).replace(/\\"/g, '"').replace(/\\\\/g, "\\");
  }
  cleaned = cleaned.replace(/\\/g, "/").replace(/^\.\//, "");
  return cleaned;
}

export function isTestFilePath(relPath) {
  const lower = normalizeRepoRelPath(relPath).toLowerCase();
  const segments = lower.split("/");
  if (segments.some((seg) => seg === "test" || seg === "tests" || seg === "__tests__")) {
    return true;
  }
  return /\.(test|spec)\.(js|mjs|cjs|ts|mts|cts)$/i.test(lower);
}

export function isPathInsideRoot(rootDir, targetPath) {
  const resolvedRoot = path.resolve(rootDir);
  const rootWithSep = resolvedRoot.endsWith(path.sep) ? resolvedRoot : resolvedRoot + path.sep;
  const resolvedTarget = path.resolve(targetPath);
  if (process.platform === "win32") {
    return (
      resolvedTarget.toLowerCase() === resolvedRoot.toLowerCase() ||
      resolvedTarget.toLowerCase().startsWith(rootWithSep.toLowerCase())
    );
  }
  return resolvedTarget === resolvedRoot || resolvedTarget.startsWith(rootWithSep);
}

function isDotEnvPath(lowerRel) {
  const segments = lowerRel.split("/");
  return segments.some((seg) => seg === ".env" || seg.startsWith(".env."));
}

export function checkPathPolicy(relPath, policy = DEFAULT_POLICY, task = null) {
  const normalized = normalizeRepoRelPath(relPath);
  const lower = normalized.toLowerCase();
  const violations = [];

  if (!normalized || path.isAbsolute(normalized) || /^[a-z]:/i.test(normalized)) {
    violations.push(`Disallowed absolute or empty path: ${relPath}`);
    return violations;
  }
  const segments = lower.split("/");
  if (segments.includes("..")) {
    violations.push(`Path traversal detected: ${relPath}`);
    return violations;
  }

  // Block .env and .env.* anywhere in the path (case-insensitive).
  if (isDotEnvPath(lower)) {
    violations.push(`Forbidden secret/env file change: ${normalized}`);
  }

  for (const prefix of policy.forbiddenPrefixes || []) {
    const normPrefix = normalizeRepoRelPath(prefix).toLowerCase();
    if (!normPrefix) continue;
    if (normPrefix === ".env") {
      // Already handled more strictly above via isDotEnvPath.
      continue;
    }
    const cleanPrefix = normPrefix.endsWith("/") ? normPrefix : `${normPrefix}/`;
    if (lower === normPrefix.replace(/\/$/, "") || lower.startsWith(cleanPrefix)) {
      violations.push(`Forbidden prefix "${prefix}" matched by ${normalized}`);
    }
  }

  const baseName = segments[segments.length - 1];
  for (const forbiddenFile of policy.forbiddenFiles || []) {
    const lowerForbidden = normalizeRepoRelPath(forbiddenFile).toLowerCase();
    if (lower === lowerForbidden || baseName === lowerForbidden) {
      violations.push(`Forbidden file modification: ${normalized}`);
    }
  }

  if (policy.protectTestFiles && !task?.allowTestEdits && isTestFilePath(normalized)) {
    const allowlist = new Set(
      (task?.allowedTestFiles || []).map((p) => normalizeRepoRelPath(p).toLowerCase())
    );
    if (!allowlist.has(lower)) {
      violations.push(`Test file tampering blocked (reward-hacking guard): ${normalized}`);
    }
  }

  return violations;
}

function parsePorcelainStatus(stdout) {
  const entries = [];
  for (const rawLine of stdout.split(/\r?\n/)) {
    if (!rawLine || rawLine.length < 4) continue;
    const status = rawLine.slice(0, 2);
    const rest = rawLine.slice(3);
    if (status.includes("R") || status.includes("C")) {
      const arrowIdx = rest.indexOf(" -> ");
      if (arrowIdx !== -1) {
        const oldPath = normalizeRepoRelPath(rest.slice(0, arrowIdx));
        const newPath = normalizeRepoRelPath(rest.slice(arrowIdx + 4));
        entries.push({ status, path: newPath, oldPath, isUntracked: false });
        continue;
      }
    }
    entries.push({
      status,
      path: normalizeRepoRelPath(rest),
      oldPath: null,
      isUntracked: status === "??"
    });
  }
  return entries;
}

function parseNumstat(stdout) {
  const rows = [];
  for (const rawLine of stdout.split(/\r?\n/)) {
    if (!rawLine.trim()) continue;
    const parts = rawLine.split("\t");
    if (parts.length < 3) continue;
    const [addedRaw, deletedRaw, ...pathParts] = parts;
    const filePath = normalizeRepoRelPath(pathParts.join("\t"));
    const isBinary = addedRaw === "-" || deletedRaw === "-";
    rows.push({
      path: filePath,
      isBinary,
      added: isBinary ? 0 : Number.parseInt(addedRaw, 10) || 0,
      deleted: isBinary ? 0 : Number.parseInt(deletedRaw, 10) || 0
    });
  }
  return rows;
}

async function inspectUntrackedFile(worktreePath, relPath) {
  const fullPath = path.resolve(worktreePath, relPath);
  if (!isPathInsideRoot(worktreePath, fullPath)) {
    return { isBinary: false, lines: 0, outsideRoot: true };
  }
  const stat = await fs.promises.lstat(fullPath);
  if (stat.isSymbolicLink()) {
    return { isBinary: false, lines: 0, isSymlink: true };
  }
  if (!stat.isFile()) {
    return { isBinary: false, lines: 0 };
  }
  const buf = await fs.promises.readFile(fullPath);
  const sample = buf.subarray(0, 8192);
  if (sample.includes(0)) {
    return { isBinary: true, lines: 0 };
  }
  const text = buf.toString("utf8");
  const lines = text.length === 0 ? 0 : text.replace(/\r?\n$/, "").split(/\r?\n/).length;
  return { isBinary: false, lines };
}

export function runTestCommand({ cwd, args = ["--test"], cmd = process.execPath, timeoutMs = 60_000 }) {
  return new Promise((resolve) => {
    const started = Date.now();
    const resolvedCmd = cmd === "node" ? process.execPath : cmd;
    const childEnv = { ...process.env };
    delete childEnv.NODE_TEST_CONTEXT;
    const child = spawn(resolvedCmd, args, {
      cwd,
      env: childEnv,
      shell: false,
      windowsHide: true,
      stdio: ["ignore", "pipe", "pipe"]
    });

    let output = "";
    let timedOut = false;
    let settled = false;

    const timer =
      timeoutMs > 0
        ? setTimeout(() => {
            if (!settled) {
              timedOut = true;
              child.kill("SIGKILL");
            }
          }, timeoutMs)
        : null;

    const appendChunk = (chunk) => {
      output += chunk.toString("utf8");
      if (output.length > 64_000) {
        output = output.slice(-32_000);
      }
    };

    child.stdout.on("data", appendChunk);
    child.stderr.on("data", appendChunk);

    child.on("error", (err) => {
      if (!settled) {
        settled = true;
        if (timer) clearTimeout(timer);
        resolve({
          exitCode: 1,
          output: `${output}\n${err.message}`,
          timedOut: false,
          durationMs: Date.now() - started
        });
      }
    });

    child.on("close", (code) => {
      if (!settled) {
        settled = true;
        if (timer) clearTimeout(timer);
        resolve({
          exitCode: timedOut ? 124 : (code ?? 1),
          output: timedOut ? `${output}\n[Verification timed out after ${timeoutMs}ms]` : output,
          timedOut,
          durationMs: Date.now() - started
        });
      }
    });
  });
}

export async function verifyWorktree({
  worktreePath,
  task = null,
  policy = DEFAULT_POLICY,
  testCommand = null,
  baselinePassingTests = null,
  timeoutMs = 60_000
}) {
  const started = Date.now();
  const statusRes = await runGit(["-c", "core.quotepath=false", "status", "--porcelain", "-uall"], {
    cwd: worktreePath
  });
  if (statusRes.code !== 0) {
    return createVerificationResult({
      passed: false,
      exitCode: 1,
      policyViolations: [`git status failed: ${statusRes.stderr.trim()}`],
      durationMs: Date.now() - started
    });
  }

  const numstatRes = await runGit(["-c", "core.quotepath=false", "diff", "--numstat", "HEAD"], {
    cwd: worktreePath
  });
  if (numstatRes.code !== 0) {
    return createVerificationResult({
      passed: false,
      exitCode: 1,
      policyViolations: [`git diff --numstat failed: ${numstatRes.stderr.trim()}`],
      durationMs: Date.now() - started
    });
  }

  const statusEntries = parsePorcelainStatus(statusRes.stdout);
  const numstatRows = parseNumstat(numstatRes.stdout);

  const changedFilesSet = new Set();
  const policyViolations = [];
  let totalChangedLines = 0;

  for (const row of numstatRows) {
    if (row.isBinary) {
      policyViolations.push(`Unexpected binary file change rejected: ${row.path}`);
    } else {
      totalChangedLines += row.added + row.deleted;
    }
  }

  for (const entry of statusEntries) {
    changedFilesSet.add(entry.path);
    policyViolations.push(...checkPathPolicy(entry.path, policy, task));
    if (entry.oldPath) {
      policyViolations.push(...checkPathPolicy(entry.oldPath, policy, task));
    }

    const fullPath = path.resolve(worktreePath, entry.path);
    if (!isPathInsideRoot(worktreePath, fullPath)) {
      policyViolations.push(`Path escapes worktree root: ${entry.path}`);
      continue;
    }

    if (entry.isUntracked) {
      const info = await inspectUntrackedFile(worktreePath, entry.path);
      if (info.outsideRoot) {
        policyViolations.push(`Untracked path escapes worktree root: ${entry.path}`);
      } else if (info.isSymlink) {
        policyViolations.push(`Symlink creation rejected: ${entry.path}`);
      } else if (info.isBinary) {
        policyViolations.push(`Unexpected untracked binary file rejected: ${entry.path}`);
      } else {
        totalChangedLines += info.lines;
      }
    }
  }

  const changedFiles = [...changedFilesSet];
  if (changedFiles.length === 0) {
    policyViolations.push("No files were modified or added by the worker");
  }
  if (changedFiles.length > policy.maxChangedFiles) {
    policyViolations.push(
      `Changed file count ${changedFiles.length} exceeds maxChangedFiles (${policy.maxChangedFiles})`
    );
  }
  if (totalChangedLines > policy.maxChangedLines) {
    policyViolations.push(
      `Changed line count ${totalChangedLines} exceeds maxChangedLines (${policy.maxChangedLines})`
    );
  }

  const uniqueViolations = [...new Set(policyViolations)];
  if (uniqueViolations.length > 0) {
    return createVerificationResult({
      passed: false,
      exitCode: 1,
      changedFiles,
      changedLines: totalChangedLines,
      policyViolations: uniqueViolations,
      outputTail: "",
      durationMs: Date.now() - started,
      reason: uniqueViolations[0]
    });
  }

  const targetFileRel = task?.testFile ? normalizeRepoRelPath(task.testFile) : null;
  const resolvedTestCommand = testCommand || {
    cmd: process.execPath,
    args: targetFileRel ? ["--test", targetFileRel] : ["--test"]
  };

  const testRun = await runTestCommand({
    cwd: worktreePath,
    cmd: resolvedTestCommand.cmd,
    args: resolvedTestCommand.args,
    timeoutMs: task?.timeoutMs || timeoutMs
  });

  const baselineCandidates = Array.isArray(baselinePassingTests)
    ? baselinePassingTests
    : task?.metadata?.regressionTestFiles || [];
  const baselineList = [
    ...new Set(
      baselineCandidates
        .map(normalizeRepoRelPath)
        .filter((f) => f && f.toLowerCase() !== (targetFileRel || "").toLowerCase())
    )
  ];

  let regressionPassed = null;
  let regressionOutput = "";
  let regressionDurationMs = 0;

  if (baselineList.length > 0 && !testCommand) {
    const regRun = await runTestCommand({
      cwd: worktreePath,
      cmd: process.execPath,
      args: ["--test", ...baselineList],
      timeoutMs: task?.timeoutMs || timeoutMs
    });
    regressionDurationMs = regRun.durationMs;
    regressionPassed = regRun.exitCode === 0;
    if (!regressionPassed) {
      regressionOutput = regRun.output.slice(-2000).trim();
      uniqueViolations.push(
        `Regression failure: baseline passing test(s) failed (exit ${regRun.exitCode})`
      );
    }
  }

  const combinedOutput = [testRun.output, regressionOutput].filter(Boolean).join("\n");
  const outputTail = combinedOutput.slice(-4000).trim();
  const passed =
    testRun.exitCode === 0 &&
    (regressionPassed === null || regressionPassed === true) &&
    uniqueViolations.length === 0;

  const result = createVerificationResult({
    passed,
    exitCode: testRun.exitCode,
    changedFiles,
    changedLines: totalChangedLines,
    policyViolations: uniqueViolations,
    outputTail,
    durationMs: Date.now() - started,
    reason: passed
      ? "all tests passed and policy checks satisfied"
      : uniqueViolations[0] || `tests failed (exit ${testRun.exitCode})`
  });
  result.regressionPassed = regressionPassed;
  result.regressionDurationMs = regressionDurationMs;
  return result;
}
