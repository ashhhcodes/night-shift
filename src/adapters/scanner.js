import fs from "node:fs";
import path from "node:path";
import { TaskSource, createFingerprint, createTask } from "../contracts.js";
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
  // e.g. D:\nightshift\sandbox-target\test\math.test.js:5:1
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

async function inferTargetFileFromTest(targetRepo, testFile) {
  if (!testFile) return null;
  const fullTestPath = path.resolve(targetRepo, testFile);
  try {
    const content = await fs.promises.readFile(fullTestPath, "utf8");
    const importRegex = /from\s+["'](\.[^"']*?\/src\/[^"']+)["']/g;
    let match;
    while ((match = importRegex.exec(content)) !== null) {
      const resolved = path.resolve(path.dirname(fullTestPath), match[1]);
      const rel = normalizeRepoRelPath(path.relative(targetRepo, resolved));
      if (rel.startsWith("src/")) {
        return rel;
      }
    }
  } catch {
    // ignore read failure and fall back to naming convention
  }

  const base = path.basename(testFile).replace(/\.(test|spec)\.(js|mjs|cjs|ts)$/i, "");
  for (const ext of [".js", ".mjs", ".ts"]) {
    const candidate = `src/${base}${ext}`;
    if (fs.existsSync(path.resolve(targetRepo, candidate))) {
      return candidate;
    }
  }
  return null;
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
  const res = await runTestCommand({
    cwd: targetRepo,
    cmd: process.execPath,
    args: ["--test", "--test-reporter=tap"],
    timeoutMs
  });

  if (res.exitCode === 0) {
    return { tasks: [], rawOutput: res.output, exitCode: 0 };
  }

  const rawFailures = parseTapOutput(res.output, targetRepo);
  const failingTestFilesLower = new Set(
    rawFailures.map((f) => normalizeRepoRelPath(f.testFile || "").toLowerCase()).filter(Boolean)
  );
  const allTestFiles = await findRepoTestFiles(targetRepo);
  const regressionTestFiles = allTestFiles.filter(
    (f) => !failingTestFilesLower.has(f.toLowerCase())
  );

  const grouped = new Map();

  for (const failure of rawFailures) {
    const targetFile =
      failure.targetFile || (await inferTargetFileFromTest(targetRepo, failure.testFile));
    const groupKey = `${failure.testFile || "unknown"}::${targetFile || failure.title}`;
    if (!grouped.has(groupKey)) {
      grouped.set(groupKey, {
        testFile: failure.testFile,
        targetFile,
        failures: []
      });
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
        targetFiles: group.targetFile ? [group.targetFile] : [],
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

  return { tasks, rawOutput: res.output, exitCode: res.exitCode };
}

/**
 * Phase 2 Scanner Stub — GitHub Issues.
 * Skips gracefully when GITHUB_TOKEN (or repo config) is unset.
 */
export async function scanGitHubIssues({ env = process.env } = {}) {
  if (!env.GITHUB_TOKEN) {
    return {
      tasks: [],
      skipped: true,
      reason: "GITHUB_TOKEN unset (Phase 2 GitHub Issues scanner skipped)"
    };
  }
  return {
    tasks: [],
    skipped: true,
    reason: "GitHub Issues scanner is scheduled for Phase 2"
  };
}

/**
 * Phase 2 Scanner Stub — SonarQube Cloud.
 * Skips gracefully when SONAR_TOKEN or SONAR_PROJECT_KEY is unset.
 */
export async function scanSonarQube({ env = process.env } = {}) {
  if (!env.SONAR_TOKEN || !env.SONAR_PROJECT_KEY) {
    return {
      tasks: [],
      skipped: true,
      reason: "SONAR_TOKEN or SONAR_PROJECT_KEY unset (Phase 2 SonarQube scanner skipped)"
    };
  }
  return {
    tasks: [],
    skipped: true,
    reason: "SonarQube Cloud scanner is scheduled for Phase 2"
  };
}

export async function scanAll({ targetRepo, env = process.env, timeoutMs = 60_000 }) {
  const nodeResult = await scanNodeTests({ targetRepo, timeoutMs });
  const githubResult = await scanGitHubIssues({ env });
  const sonarResult = await scanSonarQube({ env });

  const deduped = new Map();
  for (const task of [...nodeResult.tasks, ...githubResult.tasks, ...sonarResult.tasks]) {
    if (!deduped.has(task.fingerprint)) {
      deduped.set(task.fingerprint, task);
    }
  }

  return {
    tasks: [...deduped.values()],
    scannerStatus: {
      nodeTest: { exitCode: nodeResult.exitCode, taskCount: nodeResult.tasks.length },
      githubIssues: { skipped: githubResult.skipped, reason: githubResult.reason },
      sonarqube: { skipped: sonarResult.skipped, reason: sonarResult.reason }
    }
  };
}
