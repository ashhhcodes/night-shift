import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  cleanupTaskWorktree,
  commitWorktreeChanges,
  createTaskWorktree,
  inspectTargetRepo,
  runGit
} from "../src/engine/worktree.js";

async function createCleanGitRepo() {
  const dir = await fs.promises.mkdtemp(path.join(os.tmpdir(), "ns-worktree-"));
  await fs.promises.writeFile(path.join(dir, "README.md"), "# fixture\n", "utf8");
  await fs.promises.writeFile(path.join(dir, ".gitignore"), ".worktrees/\n", "utf8");
  await runGit(["init", "-b", "main"], { cwd: dir });
  await runGit(["add", "."], { cwd: dir });
  await runGit(["-c", "user.name=Test", "-c", "user.email=test@local", "commit", "-m", "init"], { cwd: dir });
  return dir;
}

test("worktree isolates edits from main, keeps passed branch, and cleans up directory", async () => {
  const repoDir = await createCleanGitRepo();
  try {
    const info = await inspectTargetRepo(repoDir);
    assert.equal(info.branch, "main");

    const { worktreePath, branchName } = await createTaskWorktree({
      targetRepo: repoDir,
      taskId: "task-alpha",
      baseCommitSha: info.baseCommitSha
    });

    await fs.promises.writeFile(path.join(worktreePath, "README.md"), "# updated in worktree\n", "utf8");
    await commitWorktreeChanges(worktreePath, "fix: update readme");

    // Main working tree stays completely clean
    const mainStatus = await runGit(["status", "--short"], { cwd: repoDir });
    assert.equal(mainStatus.stdout.trim(), "");

    await cleanupTaskWorktree({
      targetRepo: repoDir,
      worktreePath,
      branchName,
      keepBranch: true
    });

    assert.equal(fs.existsSync(worktreePath), false);
    const branchCheck = await runGit(["show-ref", "--verify", `refs/heads/${branchName}`], { cwd: repoDir });
    assert.equal(branchCheck.code, 0);

    // Failed task cleanup removes branch as well
    const wt2 = await createTaskWorktree({
      targetRepo: repoDir,
      taskId: "task-beta",
      baseCommitSha: info.baseCommitSha
    });
    await cleanupTaskWorktree({
      targetRepo: repoDir,
      worktreePath: wt2.worktreePath,
      branchName: wt2.branchName,
      keepBranch: false
    });
    const branch2Check = await runGit(["show-ref", "--verify", `refs/heads/${wt2.branchName}`], { cwd: repoDir });
    assert.notEqual(branch2Check.code, 0);

    // Lock detection fails safely without deleting the lock
    const lockPath = path.join(repoDir, ".git", "index.lock");
    await fs.promises.writeFile(lockPath, "", "utf8");
    await assert.rejects(() => inspectTargetRepo(repoDir), /index\.lock/);
    assert.equal(fs.existsSync(lockPath), true);
    await fs.promises.rm(lockPath, { force: true });
  } finally {
    await fs.promises.rm(repoDir, { recursive: true, force: true });
  }
});
