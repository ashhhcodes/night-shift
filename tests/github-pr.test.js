import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { TaskSource, TaskState, createTask } from "../src/contracts.js";
import { publishDraftPr } from "../src/adapters/github-pr.js";
import { createTaskWorktree, commitWorktreeChanges, inspectTargetRepo, runGit, cleanupTaskWorktree } from "../src/engine/worktree.js";

test("publishDraftPr supports dry-run-pr and idempotently reuses existing open PR", async () => {
  const task = createTask({
    source: TaskSource.NODE_TEST,
    title: "Fix paginate",
    testFile: "test/math.test.js",
    targetFile: "src/math.js"
  });
  const taskResult = {
    task,
    state: TaskState.PASSED,
    branchName: "nightshift/task-1-abc1234",
    attempts: 1,
    cumulativeTokens: { input: 100, output: 20, total: 120 },
    summary: "Fixed off-by-one",
    verification: {
      exitCode: 0,
      changedFiles: ["src/math.js"],
      changedLines: 2,
      regressionPassed: true
    }
  };

  const dry = await publishDraftPr({
    targetRepo: ".",
    taskResult,
    dryRunPr: true
  });
  assert.equal(dry.dryRun, true);
  assert.equal(dry.published, false);
  assert.ok(dry.body.includes("Baseline Regression Check:** passed"));

  // Existing open PR should be reused without pushing or calling POST /pulls
  const calls = [];
  const reuseFetch = async (url, init) => {
    calls.push({ url, method: init.method });
    return {
      ok: true,
      status: 200,
      json: async () => [{ html_url: "https://github.com/org/repo/pull/42", number: 42, title: "Existing" }]
    };
  };

  const reused = await publishDraftPr({
    targetRepo: ".",
    repo: "org/repo",
    token: "tok",
    taskResult,
    fetchImpl: reuseFetch
  });
  assert.equal(reused.published, true);
  assert.equal(reused.reused, true);
  assert.equal(reused.url, "https://github.com/org/repo/pull/42");
  assert.equal(calls.length, 1);
  assert.equal(calls[0].method, "GET");
});

test("publishDraftPr pushes only verified task branch and creates draft:true PR without merging", async () => {
  const repoDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), "ns-pr-repo-"));
  try {
    await fs.promises.writeFile(path.join(repoDir, "README.md"), "init\n", "utf8");
    await fs.promises.writeFile(path.join(repoDir, ".gitignore"), ".worktrees/\n", "utf8");
    await runGit(["init", "-b", "main"], { cwd: repoDir });
    await runGit(["add", "."], { cwd: repoDir });
    await runGit(["-c", "user.name=Test", "-c", "user.email=test@local", "commit", "-m", "init"], { cwd: repoDir });

    const info = await inspectTargetRepo(repoDir);
    const { worktreePath, branchName } = await createTaskWorktree({
      targetRepo: repoDir,
      taskId: "task-pr",
      baseCommitSha: info.baseCommitSha
    });
    await fs.promises.writeFile(path.join(worktreePath, "README.md"), "fixed\n", "utf8");
    await commitWorktreeChanges(worktreePath, "fix: readme");
    await cleanupTaskWorktree({ targetRepo: repoDir, worktreePath, branchName, keepBranch: true });

    const pushedBranches = [];
    const pushBranchImpl = async (_cwd, branch) => {
      pushedBranches.push(branch);
      return { code: 0, stdout: "", stderr: "" };
    };

    const requests = [];
    const mockFetch = async (url, init) => {
      requests.push({ url: String(url), method: init.method, body: init.body ? JSON.parse(init.body) : null });
      if (init.method === "GET") {
        return { ok: true, status: 200, json: async () => [] };
      }
      return {
        ok: true,
        status: 201,
        json: async () => ({ html_url: "https://github.com/org/repo/pull/99", number: 99 })
      };
    };

    const taskResult = {
      task: createTask({ title: "Fix readme", targetFile: "README.md" }),
      state: TaskState.PASSED,
      branchName,
      attempts: 1,
      cumulativeTokens: { total: 50 },
      verification: { exitCode: 0, changedFiles: ["README.md"], changedLines: 2, regressionPassed: true }
    };

    const res = await publishDraftPr({
      targetRepo: repoDir,
      repo: "org/repo",
      token: "tok",
      baseBranch: "main",
      taskResult,
      fetchImpl: mockFetch,
      pushBranchImpl
    });

    assert.equal(res.published, true, `Expected published=true, got: ${JSON.stringify(res)}`);
    assert.equal(res.reused, false);
    assert.equal(res.url, "https://github.com/org/repo/pull/99");
    assert.deepEqual(pushedBranches, [branchName]);
    assert.equal(pushedBranches.includes("main"), false);
    assert.equal(requests.length, 2);
    assert.equal(requests[1].method, "POST");
    assert.equal(requests[1].body.draft, true);
    assert.equal(requests[1].body.base, "main");
    assert.equal(requests[1].body.head, branchName);
    assert.equal(requests.some((r) => r.url.includes("/merge")), false);
  } finally {
    await fs.promises.rm(repoDir, { recursive: true, force: true });
  }
});
