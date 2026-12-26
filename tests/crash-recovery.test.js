import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { runGit } from "../src/engine/worktree.js";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const ENTRY_FILE = path.join(REPO_ROOT, "src", "index.js");

async function seedTempSandboxRepo() {
  const dir = await fs.promises.mkdtemp(path.join(os.tmpdir(), "ns-crash-repo-"));
  await fs.promises.mkdir(path.join(dir, "src"), { recursive: true });
  await fs.promises.mkdir(path.join(dir, "test"), { recursive: true });
  await fs.promises.writeFile(
    path.join(dir, "package.json"),
    JSON.stringify({ name: "crash-sandbox", type: "module", scripts: { test: "node --test" } }, null, 2),
    "utf8"
  );
  await fs.promises.writeFile(path.join(dir, ".gitignore"), "node_modules/\n.worktrees/\n", "utf8");
  await fs.promises.writeFile(
    path.join(dir, "src", "math.js"),
    `export function paginate(items, page = 1, pageSize = 10) {\n  const start = page * pageSize;\n  return items.slice(start, start + pageSize);\n}\n`,
    "utf8"
  );
  await fs.promises.writeFile(
    path.join(dir, "test", "math.test.js"),
    `import test from "node:test";\nimport assert from "node:assert/strict";\nimport { paginate } from "../src/math.js";\ntest("paginate page 1", () => assert.deepEqual(paginate(["a", "b", "c"], 1, 2), ["a", "b"]));\n`,
    "utf8"
  );
  await fs.promises.writeFile(
    path.join(dir, "src", "user.js"),
    `export function formatDisplayName(user) {\n  return \`\${user.firstName.trim()} \${user.lastName.trim()}\`;\n}\n`,
    "utf8"
  );
  await fs.promises.writeFile(
    path.join(dir, "test", "user.test.js"),
    `import test from "node:test";\nimport assert from "node:assert/strict";\nimport { formatDisplayName } from "../src/user.js";\ntest("null user", () => assert.equal(formatDisplayName(null), "Anonymous"));\n`,
    "utf8"
  );
  await fs.promises.writeFile(
    path.join(dir, "src", "stats.js"),
    `export function sortScoresDescending(scores) {\n  return scores.sort();\n}\n`,
    "utf8"
  );
  await fs.promises.writeFile(
    path.join(dir, "test", "stats.test.js"),
    `import test from "node:test";\nimport assert from "node:assert/strict";\nimport { sortScoresDescending } from "../src/stats.js";\ntest("numeric desc", () => assert.deepEqual(sortScoresDescending([10, 2, 100]), [100, 10, 2]));\n`,
    "utf8"
  );
  await fs.promises.writeFile(
    path.join(dir, "src", "slug.js"),
    `export function slugify(t) { return String(t || "").toLowerCase().trim().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, ""); }\n`,
    "utf8"
  );
  await fs.promises.writeFile(
    path.join(dir, "test", "slug.test.js"),
    `import test from "node:test";\nimport assert from "node:assert/strict";\nimport { slugify } from "../src/slug.js";\ntest("slug", () => assert.equal(slugify("Hi There"), "hi-there"));\n`,
    "utf8"
  );

  await runGit(["init", "-b", "main"], { cwd: dir });
  await runGit(["add", "."], { cwd: dir });
  await runGit(["-c", "user.name=Test", "-c", "user.email=test@local", "commit", "-m", "seed"], { cwd: dir });
  return dir;
}

async function readJsonlEvents(stateDir) {
  const files = await fs.promises.readdir(stateDir).catch(() => []);
  const jsonlFiles = files.filter((f) => f.endsWith(".jsonl")).sort();
  const byFile = [];
  for (const file of jsonlFiles) {
    const raw = await fs.promises.readFile(path.join(stateDir, file), "utf8").catch(() => "");
    const events = raw
      .split(/\r?\n/)
      .filter(Boolean)
      .map((line) => {
        try {
          return JSON.parse(line);
        } catch {
          return null;
        }
      })
      .filter(Boolean);
    byFile.push({ file, events });
  }
  return byFile;
}

async function waitForFirstTaskCompletion(stateDir, childExitedPromise, getLogs, timeoutMs = 20_000) {
  const deadline = Date.now() + timeoutMs;
  let exitedInfo = null;
  childExitedPromise.then((info) => {
    exitedInfo = info;
  });

  while (Date.now() < deadline) {
    const traces = await readJsonlEvents(stateDir);
    for (const trace of traces) {
      const finished = trace.events.filter((e) => e.step === "task_finished" && e.outcome === "passed");
      if (finished.length >= 1) {
        return { traceFile: trace.file, firstTaskId: finished[0].taskId };
      }
    }
    if (exitedInfo) {
      const logs = getLogs();
      throw new Error(
        `Child exited prematurely (${JSON.stringify(exitedInfo)}) before task_finished.\nTraces: ${JSON.stringify(traces)}\nStdout: ${logs.stdout}\nStderr: ${logs.stderr}`
      );
    }
    await new Promise((r) => setTimeout(r, 40));
  }
  const traces = await readJsonlEvents(stateDir);
  const logs = getLogs();
  throw new Error(
    `Timed out waiting for first task_finished event in ${stateDir}.\nTraces: ${JSON.stringify(traces)}\nStdout: ${logs.stdout}\nStderr: ${logs.stderr}`
  );
}

test("orchestrator recovers from mid-run kill with --resume without re-running task 1", async () => {
  const repoDir = await seedTempSandboxRepo();
  const stateDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), "ns-crash-state-"));

  let child1 = null;
  try {
    // Run 1: spawn orchestrator with mock worker and delay on each task so we can deterministically kill mid-run after task 1.
    child1 = spawn(
      process.execPath,
      [
        ENTRY_FILE,
        "--target",
        repoDir,
        "--worker",
        "mock",
        "--worker-delay-ms",
        "800",
        "--state-dir",
        stateDir
      ],
      { cwd: REPO_ROOT, shell: false, windowsHide: true, stdio: ["ignore", "pipe", "pipe"] }
    );

    let stdout1 = "";
    let stderr1 = "";
    child1.stdout.on("data", (d) => (stdout1 += d.toString("utf8")));
    child1.stderr.on("data", (d) => (stderr1 += d.toString("utf8")));

    const exitPromise1 = new Promise((resolve) => {
      child1.on("close", (code, signal) => resolve({ code, signal }));
    });

    const { traceFile: firstTraceFile, firstTaskId } = await waitForFirstTaskCompletion(
      stateDir,
      exitPromise1,
      () => ({ stdout: stdout1, stderr: stderr1 })
    );
    child1.kill("SIGKILL");
    await exitPromise1;

    // Verify only 1 or 2 tasks finished before kill (task 1 definitely finished)
    const tracesAfterKill = await readJsonlEvents(stateDir);
    const firstRunEvents = tracesAfterKill.find((t) => t.file === firstTraceFile)?.events || [];
    const finishedBeforeKill = firstRunEvents.filter((e) => e.step === "task_finished");
    assert.ok(finishedBeforeKill.length >= 1 && finishedBeforeKill.length < 3, `Expected < 3 finished tasks before kill, got ${finishedBeforeKill.length}`);

    // Run 2: resume cleanly
    const child2 = spawn(
      process.execPath,
      [ENTRY_FILE, "--target", repoDir, "--worker", "mock", "--resume", "--state-dir", stateDir],
      { cwd: REPO_ROOT, shell: false, windowsHide: true, stdio: ["ignore", "pipe", "pipe"] }
    );

    let stdout2 = "";
    let stderr2 = "";
    child2.stdout.on("data", (d) => (stdout2 += d.toString("utf8")));
    child2.stderr.on("data", (d) => (stderr2 += d.toString("utf8")));

    const exit2 = await new Promise((resolve) => {
      child2.on("close", (code) => resolve(code));
    });
    assert.equal(exit2, 0, `Resume run failed (exit ${exit2}): ${stderr2}`);

    const summary2 = JSON.parse(stdout2);
    assert.equal(summary2.counts.skipped, finishedBeforeKill.length);
    assert.equal(summary2.counts.passed, 3 - finishedBeforeKill.length);

    // Check resumed JSONL trace: task 1 was skipped and NEVER re-isolated or re-executed
    const tracesAfterResume = await readJsonlEvents(stateDir);
    assert.equal(tracesAfterResume.length, 2);
    const resumeTrace = tracesAfterResume.find((t) => t.file !== firstTraceFile);
    assert.ok(resumeTrace, "Expected second JSONL trace file from resumed run");

    const task1Skipped = resumeTrace.events.some(
      (e) => e.taskId === firstTaskId && e.step === "task_skipped" && e.outcome === "skipped"
    );
    const task1ReExecuted = resumeTrace.events.some(
      (e) =>
        e.taskId === firstTaskId &&
        (e.step === "task_isolated" || e.step === "worker_executed" || e.step === "task_verified")
    );
    assert.equal(task1Skipped, true, "Expected task 1 to be logged as skipped on --resume");
    assert.equal(task1ReExecuted, false, "Expected task 1 NOT to be re-executed on --resume");

    // Verify target repo main stays completely clean and branches exist
    const mainStatus = await runGit(["status", "--short"], { cwd: repoDir });
    assert.equal(mainStatus.stdout.trim(), "");

    const branchesRes = await runGit(["branch", "--list", "nightshift/*"], { cwd: repoDir });
    const branches = branchesRes.stdout
      .split(/\r?\n/)
      .map((b) => b.trim())
      .filter(Boolean);
    assert.equal(branches.length, 3, `Expected 3 nightshift branches, got ${branches.length}`);

    // Verify morning report and omega memory were written inside temp stateDir
    assert.equal(fs.existsSync(path.join(stateDir, "morning-report.md")), true);
    assert.equal(fs.existsSync(path.join(stateDir, "omega-memory.json")), true);
  } finally {
    if (child1 && child1.exitCode === null && child1.signalCode === null) {
      child1.kill("SIGKILL");
    }
    await fs.promises.rm(repoDir, { recursive: true, force: true });
    await fs.promises.rm(stateDir, { recursive: true, force: true });
  }
});
