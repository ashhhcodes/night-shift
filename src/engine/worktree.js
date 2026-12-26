import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

export function runGit(args, { cwd, timeoutMs = 30_000 } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn("git", args, {
      cwd,
      shell: false,
      windowsHide: true,
      stdio: ["ignore", "pipe", "pipe"]
    });

    let stdout = "";
    let stderr = "";
    let settled = false;

    const timer =
      timeoutMs > 0
        ? setTimeout(() => {
            if (!settled) {
              settled = true;
              child.kill("SIGKILL");
              reject(new Error(`git ${args.join(" ")} timed out after ${timeoutMs}ms`));
            }
          }, timeoutMs)
        : null;

    child.stdout.on("data", (chunk) => {
      stdout += chunk.toString("utf8");
    });
    child.stderr.on("data", (chunk) => {
      stderr += chunk.toString("utf8");
    });

    child.on("error", (err) => {
      if (!settled) {
        settled = true;
        if (timer) clearTimeout(timer);
        reject(err);
      }
    });

    child.on("close", (code) => {
      if (!settled) {
        settled = true;
        if (timer) clearTimeout(timer);
        resolve({
          code: code ?? 1,
          stdout,
          stderr
        });
      }
    });
  });
}

export function sanitizeTaskId(taskId) {
  return String(taskId)
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 48) || "task";
}

export async function assertNoGitIndexLock(repoPath) {
  const lockPath = path.join(repoPath, ".git", "index.lock");
  try {
    await fs.promises.access(lockPath, fs.constants.F_OK);
    throw new Error(
      `Detected existing git lock at ${lockPath}. Another git process may be running or crashed; inspect and remove it manually before continuing.`
    );
  } catch (err) {
    if (err?.code === "ENOENT") {
      return;
    }
    throw err;
  }
}

export async function inspectTargetRepo(targetRepo) {
  const repoPath = path.resolve(targetRepo);
  await assertNoGitIndexLock(repoPath);

  const inside = await runGit(["rev-parse", "--is-inside-work-tree"], { cwd: repoPath });
  if (inside.code !== 0 || inside.stdout.trim() !== "true") {
    throw new Error(`Target path is not a valid git repository: ${repoPath}`);
  }

  const branchRes = await runGit(["rev-parse", "--abbrev-ref", "HEAD"], { cwd: repoPath });
  if (branchRes.code !== 0) {
    throw new Error(`Failed to resolve current branch in ${repoPath}: ${branchRes.stderr.trim()}`);
  }
  const branch = branchRes.stdout.trim();
  if (branch === "HEAD") {
    throw new Error(`Target repo ${repoPath} is in detached HEAD state; check out its default branch first.`);
  }

  const shaRes = await runGit(["rev-parse", "HEAD"], { cwd: repoPath });
  if (shaRes.code !== 0) {
    throw new Error(`Target repo ${repoPath} has no commits on ${branch}: ${shaRes.stderr.trim()}`);
  }
  const baseCommitSha = shaRes.stdout.trim();
  const shortSha = baseCommitSha.slice(0, 7);

  const statusRes = await runGit(["status", "--porcelain"], { cwd: repoPath });
  if (statusRes.code !== 0) {
    throw new Error(`Failed to inspect git status in ${repoPath}: ${statusRes.stderr.trim()}`);
  }
  if (statusRes.stdout.trim().length > 0) {
    throw new Error(
      `Target repo ${repoPath} has uncommitted changes on ${branch}. Refusing to start until working tree is clean.`
    );
  }

  return {
    repoPath,
    branch,
    baseCommitSha,
    shortSha
  };
}

export async function listWorktrees(repoPath) {
  const res = await runGit(["worktree", "list", "--porcelain"], { cwd: repoPath });
  if (res.code !== 0) {
    throw new Error(`git worktree list failed: ${res.stderr.trim()}`);
  }
  const entries = [];
  let current = null;
  for (const line of res.stdout.split(/\r?\n/)) {
    if (line.startsWith("worktree ")) {
      if (current) entries.push(current);
      current = { path: path.resolve(line.slice("worktree ".length).trim()), branch: null };
    } else if (line.startsWith("branch ") && current) {
      current.branch = line.slice("branch ".length).trim().replace(/^refs\/heads\//, "");
    }
  }
  if (current) entries.push(current);
  return entries;
}

export async function pruneWorktrees(repoPath) {
  const res = await runGit(["worktree", "prune"], { cwd: repoPath });
  if (res.code !== 0) {
    throw new Error(`git worktree prune failed: ${res.stderr.trim()}`);
  }
}

export async function createTaskWorktree({ targetRepo, taskId, baseCommitSha }) {
  const repoPath = path.resolve(targetRepo);
  await assertNoGitIndexLock(repoPath);
  await pruneWorktrees(repoPath);

  const safeTaskId = sanitizeTaskId(taskId);
  const shortSha = baseCommitSha.slice(0, 7);
  const branchName = `nightshift/${safeTaskId}-${shortSha}`;
  const worktreesRoot = path.join(repoPath, ".worktrees");
  const worktreePath = path.resolve(worktreesRoot, safeTaskId);

  await fs.promises.mkdir(worktreesRoot, { recursive: true });

  // Handle orphaned worktree or branch left behind by an abrupt mid-task crash.
  const existing = await listWorktrees(repoPath);
  const normalizedTarget = worktreePath.toLowerCase();
  for (const entry of existing) {
    if (entry.path.toLowerCase() === normalizedTarget || entry.branch === branchName) {
      await runGit(["worktree", "remove", "--force", entry.path], { cwd: repoPath });
    }
  }
  await pruneWorktrees(repoPath);

  // If a leftover unregistered folder remains inside .worktrees/<safeTaskId>, remove it safely.
  if (worktreePath.toLowerCase().startsWith(worktreesRoot.toLowerCase() + path.sep)) {
    await fs.promises.rm(worktreePath, { recursive: true, force: true });
  }

  // Delete stale partial branch with the same name if present so we branch cleanly from baseCommitSha.
  const branchCheck = await runGit(["show-ref", "--verify", "--quiet", `refs/heads/${branchName}`], {
    cwd: repoPath
  });
  if (branchCheck.code === 0) {
    const delRes = await runGit(["branch", "-D", branchName], { cwd: repoPath });
    if (delRes.code !== 0) {
      throw new Error(`Failed to remove stale branch ${branchName}: ${delRes.stderr.trim()}`);
    }
  }

  const addRes = await runGit(
    ["worktree", "add", "-b", branchName, worktreePath, baseCommitSha],
    { cwd: repoPath }
  );
  if (addRes.code !== 0) {
    throw new Error(`git worktree add failed for ${branchName}: ${addRes.stderr.trim()}`);
  }

  return {
    worktreePath,
    branchName,
    safeTaskId
  };
}

export async function resetTaskWorktree(worktreePath, baseCommitSha) {
  await assertNoGitIndexLock(worktreePath).catch(() => {});
  const resetRes = await runGit(["reset", "--hard", baseCommitSha], { cwd: worktreePath });
  if (resetRes.code !== 0) {
    throw new Error(`git reset --hard failed in ${worktreePath}: ${resetRes.stderr.trim()}`);
  }
  const cleanRes = await runGit(["clean", "-fd"], { cwd: worktreePath });
  if (cleanRes.code !== 0) {
    throw new Error(`git clean -fd failed in ${worktreePath}: ${cleanRes.stderr.trim()}`);
  }
}

export async function commitWorktreeChanges(worktreePath, message) {
  const addRes = await runGit(["add", "-A"], { cwd: worktreePath });
  if (addRes.code !== 0) {
    throw new Error(`git add -A failed in ${worktreePath}: ${addRes.stderr.trim()}`);
  }
  const statusRes = await runGit(["status", "--porcelain"], { cwd: worktreePath });
  if (statusRes.stdout.trim().length === 0) {
    return { committed: false, sha: null };
  }
  const commitRes = await runGit(
    ["-c", "user.name=Night Shift", "-c", "user.email=nightshift@local", "commit", "-m", message],
    { cwd: worktreePath }
  );
  if (commitRes.code !== 0) {
    throw new Error(`git commit failed in ${worktreePath}: ${commitRes.stderr.trim()}`);
  }
  const shaRes = await runGit(["rev-parse", "HEAD"], { cwd: worktreePath });
  return {
    committed: true,
    sha: shaRes.code === 0 ? shaRes.stdout.trim() : null
  };
}

export async function cleanupTaskWorktree({ targetRepo, worktreePath, branchName, keepBranch = false }) {
  const repoPath = path.resolve(targetRepo);
  const resolvedWorktree = path.resolve(worktreePath);

  const removeRes = await runGit(["worktree", "remove", "--force", resolvedWorktree], { cwd: repoPath });
  await pruneWorktrees(repoPath);

  // If git worktree remove couldn't remove a locked/empty dir, ensure only .worktrees/<subdir> is cleaned after prune.
  const worktreesRoot = path.resolve(repoPath, ".worktrees");
  if (
    removeRes.code !== 0 &&
    resolvedWorktree.toLowerCase().startsWith(worktreesRoot.toLowerCase() + path.sep)
  ) {
    await fs.promises.rm(resolvedWorktree, { recursive: true, force: true }).catch(() => {});
    await pruneWorktrees(repoPath).catch(() => {});
  }

  if (!keepBranch && branchName) {
    await runGit(["branch", "-D", branchName], { cwd: repoPath }).catch(() => {});
  }
}
