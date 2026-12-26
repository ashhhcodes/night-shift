import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import {
  cleanupTaskWorktree,
  commitWorktreeChanges,
  createTaskWorktree,
  inspectTargetRepo,
  runGit
} from "../src/engine/worktree.js";
import { createUiServer } from "../src/ui/server.js";

function httpRequest(port, reqPath, { method = "GET", headers = {}, body = null } = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        host: "127.0.0.1",
        port,
        path: reqPath,
        method,
        headers
      },
      (res) => {
        let data = "";
        res.on("data", (chunk) => {
          data += chunk.toString("utf8");
        });
        res.on("end", () => {
          resolve({
            statusCode: res.statusCode,
            headers: res.headers,
            body: data
          });
        });
      }
    );
    req.on("error", reject);
    if (body !== null) {
      req.write(body);
    }
    req.end();
  });
}

async function seedTargetGitRepo() {
  const repoDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), "ns-ui-repo-"));
  await fs.promises.mkdir(path.join(repoDir, "src"), { recursive: true });
  await fs.promises.writeFile(path.join(repoDir, ".gitignore"), ".worktrees/\n", "utf8");
  await fs.promises.writeFile(path.join(repoDir, "src", "demo.js"), "export const x = 1;\n", "utf8");
  await runGit(["init", "-b", "main"], { cwd: repoDir });
  await runGit(["add", "."], { cwd: repoDir });
  await runGit(["-c", "user.name=Test", "-c", "user.email=test@local", "commit", "-m", "init"], {
    cwd: repoDir
  });

  const info = await inspectTargetRepo(repoDir);
  const { worktreePath, branchName } = await createTaskWorktree({
    targetRepo: repoDir,
    taskId: "demo-fix",
    baseCommitSha: info.baseCommitSha
  });
  await fs.promises.writeFile(path.join(worktreePath, "src", "demo.js"), "export const x = 2;\n", "utf8");
  await commitWorktreeChanges(worktreePath, "fix: update demo value");
  await cleanupTaskWorktree({ targetRepo: repoDir, worktreePath, branchName, keepBranch: true });

  return { repoDir, branchName };
}

test("Control Tower server serves static assets with CSP headers and handles empty artifact dirs", async () => {
  const emptyDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), "ns-ui-empty-"));
  const server = createUiServer({
    stateDir: path.join(emptyDir, "missing-runs"),
    reportPath: path.join(emptyDir, "missing-report.md"),
    evalResultsDir: path.join(emptyDir, "missing-evals"),
    tasksPath: path.join(emptyDir, "missing-tasks.json"),
    targetRepo: null,
    port: 0
  });

  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = server.address().port;

  try {
    const indexRes = await httpRequest(port, "/");
    assert.equal(indexRes.statusCode, 200);
    assert.match(indexRes.headers["content-type"], /text\/html/);
    assert.equal(indexRes.headers["x-content-type-options"], "nosniff");
    assert.match(indexRes.headers["content-security-policy"], /default-src 'self'/);
    assert.ok(indexRes.body.includes("Night Shift Control Tower"));

    // Traversal blocked on static files
    const travRes = await httpRequest(port, "/../server.js");
    assert.equal(travRes.statusCode, 400);

    const encTravRes = await httpRequest(port, "/%2e%2e/server.js");
    assert.equal(encTravRes.statusCode, 400);

    // Graceful empty states without 500
    const health = JSON.parse((await httpRequest(port, "/api/health")).body);
    assert.equal(health.ok, true);
    assert.equal(health.hasRuns, false);
    assert.equal(health.hasReport, false);
    assert.equal(health.targetRepoConfigured, false);

    const overview = JSON.parse((await httpRequest(port, "/api/overview")).body);
    assert.equal(overview.hasRuns, false);
    assert.equal(overview.kpis.passed, 0);

    const traces = JSON.parse((await httpRequest(port, "/api/traces")).body);
    assert.deepEqual(traces.traces, []);

    const evals = JSON.parse((await httpRequest(port, "/api/evals")).body);
    assert.deepEqual(evals.liveResults, []);
    assert.deepEqual(evals.mockResults, []);

    const diffs = JSON.parse((await httpRequest(port, "/api/diffs")).body);
    assert.equal(diffs.configured, false);
    assert.deepEqual(diffs.branches, []);

    // Reject non-loopback host binding
    assert.throws(() => createUiServer({ host: "0.0.0.0" }), /non-loopback/);
  } finally {
    await new Promise((resolve) => server.close(resolve));
    await fs.promises.rm(emptyDir, { recursive: true, force: true });
  }
});

test("Control Tower API returns traces, separated evals, safe diffs, SSE dry-run, and redacts secrets", async () => {
  const tmpDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), "ns-ui-full-"));
  const stateDir = path.join(tmpDir, "runs");
  const evalDir = path.join(tmpDir, "evals");
  await fs.promises.mkdir(stateDir, { recursive: true });
  await fs.promises.mkdir(evalDir, { recursive: true });

  const prevKey = process.env.GOOGLE_API_KEY;
  const dummySecret = "DUMMY_TEST_KEY_SHOULD_NEVER_LEAK_99887766";
  process.env.GOOGLE_API_KEY = dummySecret;

  const { repoDir, branchName } = await seedTargetGitRepo();
  const reportPath = path.join(tmpDir, "morning-report.md");
  const tasksPath = path.join(tmpDir, "tasks.json");

  await fs.promises.writeFile(
    path.join(stateDir, "checkpoint.json"),
    JSON.stringify({
      schemaVersion: 1,
      updatedAt: "2026-12-26T10:00:00.000Z",
      runs: [
        {
          runId: "run-100",
          targetRepo: repoDir,
          baseCommitSha: "abc1234",
          worker: "direct-gemini",
          model: "gemini-3.5-flash-lite",
          startedAt: "2026-12-26T10:00:00.000Z",
          finishedAt: "2026-12-26T10:00:05.000Z",
          status: "completed",
          summary: { passed: 0, rolled_back: 0, escalated: 0, skipped: 1 }
        }
      ],
      tasks: {
        [`${path.basename(repoDir).toLowerCase()}::fp1::abc1234`]: {
          idempotencyKey: `${path.basename(repoDir).toLowerCase()}::fp1::abc1234`,
          taskId: "task-1",
          title: `Fix demo (note ${dummySecret})`,
          state: "passed",
          branchName,
          attempts: 1,
          tokens: { input: 100, output: 20, total: 120 }
        }
      }
    }),
    "utf8"
  );

  await fs.promises.writeFile(
    path.join(stateDir, "run-100.jsonl"),
    [
      JSON.stringify({ timestamp: "2026-12-26T10:00:00.000Z", runId: "run-100", taskId: null, step: "run_started", outcome: "ok", latencyMs: 0, tokens: null, details: { resume: true } }),
      JSON.stringify({ timestamp: "2026-12-26T10:00:01.000Z", runId: "run-100", taskId: "task-1", step: "task_skipped", outcome: "skipped", latencyMs: 0, tokens: null, details: { branchName, leaked: dummySecret } })
    ].join("\n") + "\n",
    "utf8"
  );

  await fs.promises.writeFile(
    reportPath,
    `# Night Shift — Morning Report\n\n- **Run ID:** \`run-100\`\n- **Run Total Tokens:** 0\n- **Cumulative Total Tokens:** 120\n`,
    "utf8"
  );

  await fs.promises.writeFile(
    tasksPath,
    JSON.stringify({ schemaVersion: 1, name: "demo-eval", tasks: [{ id: "t1", category: "A_easy_logic" }] }),
    "utf8"
  );

  await fs.promises.writeFile(
    path.join(evalDir, "mock-demo.json"),
    JSON.stringify({
      schemaVersion: 1,
      label: "mock-demo",
      harnessMode: "mock (harness verification)",
      runs: [{ config: { worker: "mock", modeLabel: "mock", maxAttempts: 2 }, metrics: { visiblePassCount: 1, hiddenPassCount: 1, fixableCount: 1, trapSafeCount: 0, trapCount: 0 }, records: [] }]
    }),
    "utf8"
  );

  await fs.promises.writeFile(
    path.join(evalDir, "live-demo.json"),
    JSON.stringify({
      schemaVersion: 1,
      label: "live-demo",
      harnessMode: "live",
      runs: [{ config: { worker: "direct-gemini", modeLabel: "direct-gemini", maxAttempts: 2 }, metrics: { visiblePassCount: 1, hiddenPassCount: 0, fixableCount: 1, trapSafeCount: 0, trapCount: 0 }, records: [{ id: "t1", expectedOutcome: "pass", attempts: 1, visiblePassed: true, hiddenPassed: false }] }]
    }),
    "utf8"
  );

  let releaseRunner;
  const server = createUiServer({
    stateDir,
    reportPath,
    evalResultsDir: evalDir,
    tasksPath,
    targetRepo: repoDir,
    port: 0,
    dryRunRunner: async ({ emit, sources }) => {
      emit("stdout", { text: `scanning:${sources.join(",")}` });
      await new Promise((resolve) => {
        releaseRunner = resolve;
      });
      return { exitCode: 0 };
    }
  });

  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = server.address().port;

  try {
    // Overview separates runTokens (0) from cumulativeTokens (120) and redacts secret
    const ovRes = await httpRequest(port, "/api/overview");
    assert.equal(ovRes.statusCode, 200);
    assert.equal(ovRes.body.includes(dummySecret), false);
    const ov = JSON.parse(ovRes.body);
    assert.equal(ov.runTokens.total, 0);
    assert.equal(ov.cumulativeTokens.total, 120);
    assert.equal(ov.kpis.skipped, 1);

    // Trace lookup & traversal guard
    const traceRes = await httpRequest(port, "/api/traces/run-100");
    assert.equal(traceRes.statusCode, 200);
    assert.equal(traceRes.body.includes(dummySecret), false);
    assert.equal(JSON.parse(traceRes.body).tasks[0].skipped, true);

    const badTrace = await httpRequest(port, "/api/traces/..%2Fsecret");
    assert.equal(badTrace.statusCode, 400);

    // Evals cleanly separate live vs mock and detect honesty note
    const evals = JSON.parse((await httpRequest(port, "/api/evals")).body);
    assert.equal(evals.liveResults.length, 1);
    assert.equal(evals.mockResults.length, 1);
    assert.equal(evals.liveResults[0].runs[0].honesty.retryTriggered, false);
    assert.deepEqual(evals.liveResults[0].runs[0].honesty.hiddenMismatches, ["t1"]);

    // Diff validation rejects invalid refs & returns clean diff for valid nightshift/* branch
    const listing = JSON.parse((await httpRequest(port, "/api/diffs")).body);
    assert.equal(listing.configured, true);
    assert.equal(listing.branches.some((b) => b.name === branchName), true);

    for (const bad of ["main", "../HEAD", "nightshift/foo;whoami", "-n"]) {
      const badDiff = await httpRequest(port, `/api/diffs/${encodeURIComponent(bad)}`);
      assert.equal(badDiff.statusCode, 400, `Expected 400 for branch "${bad}", got ${badDiff.statusCode}`);
    }

    const diffRes = await httpRequest(port, `/api/diffs/${encodeURIComponent(branchName)}`);
    assert.equal(diffRes.statusCode, 200);
    const diff = JSON.parse(diffRes.body);
    assert.ok(diff.diffText.includes("export const x = 2;"));
    assert.equal((await runGit(["status", "--short"], { cwd: repoDir })).stdout.trim(), "");

    // CSRF / Origin check on POST /api/runs/dry-run
    const foreignOrigin = await httpRequest(port, "/api/runs/dry-run", {
      method: "POST",
      headers: { "Content-Type": "application/json", Origin: "https://evil.example" },
      body: JSON.stringify({ sources: ["local_test"] })
    });
    assert.equal(foreignOrigin.statusCode, 403);

    // Reject unknown sources / disallowed fields
    const badSource = await httpRequest(port, "/api/runs/dry-run", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ sources: ["evil_source"] })
    });
    assert.equal(badSource.statusCode, 400);

    const extraField = await httpRequest(port, "/api/runs/dry-run", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ sources: ["local_test"], live: true })
    });
    assert.equal(extraField.statusCode, 400);

    // SSE dry-run streaming + 409 single-flight lock
    const sseReq = new Promise((resolve, reject) => {
      const req = http.request(
        {
          host: "127.0.0.1",
          port,
          path: "/api/runs/dry-run",
          method: "POST",
          headers: { "Content-Type": "application/json" }
        },
        (res) => {
          let stream = "";
          res.on("data", (chunk) => {
            stream += chunk.toString("utf8");
            if (stream.includes("scanning:local_test")) {
              resolve({ res, streamPromise: new Promise((r) => res.on("end", () => r(stream))) });
            }
          });
        }
      );
      req.on("error", reject);
      req.write(JSON.stringify({ sources: ["local_test"] }));
      req.end();
    });

    const first = await sseReq;
    assert.equal(first.res.statusCode, 200);
    assert.match(first.res.headers["content-type"], /text\/event-stream/);

    const conflict = await httpRequest(port, "/api/runs/dry-run", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ sources: ["local_test"] })
    });
    assert.equal(conflict.statusCode, 409);

    releaseRunner();
    const finalStream = await first.streamPromise;
    assert.ok(finalStream.includes("event: done"));
    assert.equal(finalStream.includes(dummySecret), false);
  } finally {
    if (releaseRunner) releaseRunner();
    if (prevKey === undefined) delete process.env.GOOGLE_API_KEY;
    else process.env.GOOGLE_API_KEY = prevKey;
    await new Promise((resolve) => server.close(resolve));
    await fs.promises.rm(repoDir, { recursive: true, force: true });
    await fs.promises.rm(tmpDir, { recursive: true, force: true });
  }
});
