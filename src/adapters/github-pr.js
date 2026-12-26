import { TaskState } from "../contracts.js";
import { runGit } from "../engine/worktree.js";

function parseOwnerRepo(repo) {
  const parts = String(repo || "").trim().split("/");
  if (parts.length !== 2 || !parts[0] || !parts[1]) {
    return null;
  }
  return { owner: parts[0], name: parts[1] };
}

export function buildDraftPrPayload({ taskResult, baseBranch = "main" }) {
  const { task, branchName, attempts = 1, verification = null, cumulativeTokens = null, tokens = null } = taskResult;
  const tok = cumulativeTokens || tokens || { input: 0, output: 0, total: 0 };
  const diffStats = verification
    ? `${verification.changedFiles.length} file(s), ${verification.changedLines} line(s): ${(verification.changedFiles || []).join(", ")}`
    : "unknown";
  const regressionText =
    verification?.regressionPassed === true
      ? "passed (no regressions in baseline passing tests)"
      : verification?.regressionPassed === false
        ? "failed"
        : "not applicable / included in suite";

  const title = `[Night Shift] ${task.title}`;
  const body = [
    "## Night Shift Autonomous Maintenance Draft PR",
    "",
    `- **Task ID:** \`${task.id}\``,
    `- **Source:** \`${task.source}\``,
    `- **Fingerprint:** \`${task.fingerprint}\``,
    `- **Target:** \`${task.targetFile || task.testFile || "-"}\``,
    `- **Summary:** ${taskResult.summary || task.description || task.title}`,
    "",
    "### Verification Evidence",
    `- **Diff Stats:** ${diffStats}`,
    `- **Target Verification Exit Code:** \`${verification ? verification.exitCode : "-"}\``,
    `- **Baseline Regression Check:** ${regressionText}`,
    `- **Attempts / Tokens:** ${attempts} attempt(s), ${tok.total || 0} total token(s)`,
    "",
    "### Human Review Checklist",
    "- [ ] Inspect the diff on this branch (`main` was never modified or auto-merged)",
    "- [ ] Confirm edge cases and domain semantics match expectations",
    "- [ ] Mark PR Ready for Review and merge only after approval",
    ""
  ].join("\n");

  return {
    title,
    head: branchName,
    base: baseBranch,
    body,
    draft: true
  };
}

export async function publishDraftPr({
  targetRepo,
  repo = process.env.GITHUB_REPO,
  token = process.env.GITHUB_TOKEN,
  baseBranch = "main",
  taskResult,
  dryRunPr = false,
  fetchImpl = fetch,
  pushBranchImpl = null,
  timeoutMs = 15_000
}) {
  if (!taskResult || taskResult.state !== TaskState.PASSED || !taskResult.branchName) {
    return {
      published: false,
      skipped: true,
      reason: "Only passed tasks with a verified branch can be published"
    };
  }

  const payload = buildDraftPrPayload({ taskResult, baseBranch });

  if (dryRunPr) {
    return {
      published: false,
      dryRun: true,
      branchName: taskResult.branchName,
      title: payload.title,
      body: payload.body,
      url: null
    };
  }

  const parsedRepo = parseOwnerRepo(repo);
  if (!token || !parsedRepo) {
    return {
      published: false,
      skipped: true,
      reason: "GITHUB_TOKEN or valid GITHUB_REPO (owner/repo) unset"
    };
  }

  const headers = {
    Accept: "application/vnd.github+json",
    Authorization: `Bearer ${token}`,
    "Content-Type": "application/json",
    "User-Agent": "night-shift-maintainer"
  };

  // 1. Idempotency check: reuse existing open PR for this branch if present.
  const listUrl = `https://api.github.com/repos/${encodeURIComponent(parsedRepo.owner)}/${encodeURIComponent(parsedRepo.name)}/pulls?state=open&head=${encodeURIComponent(`${parsedRepo.owner}:${taskResult.branchName}`)}`;
  const listController = new AbortController();
  const listTimer = setTimeout(() => listController.abort(), timeoutMs);
  try {
    const existingRes = await fetchImpl(listUrl, {
      method: "GET",
      headers,
      signal: listController.signal
    });
    clearTimeout(listTimer);
    if (existingRes.ok) {
      const existing = await existingRes.json();
      if (Array.isArray(existing) && existing.length > 0) {
        return {
          published: true,
          reused: true,
          branchName: taskResult.branchName,
          url: existing[0].html_url,
          number: existing[0].number,
          title: existing[0].title || payload.title
        };
      }
    }
  } catch {
    clearTimeout(listTimer);
    // Proceed to push + create PR if listing failed transiently, or let POST report clearly.
  }

  // 2. Push ONLY the verified task branch (never push main, never merge).
  const pushFn =
    pushBranchImpl ||
    ((cwd, branch) => runGit(["push", "-u", "origin", branch], { cwd, timeoutMs: 30_000 }));
  const pushRes = await pushFn(targetRepo, taskResult.branchName);
  if (pushRes.code !== 0) {
    return {
      published: false,
      skipped: false,
      error: `git push failed for ${taskResult.branchName}: ${pushRes.stderr.trim()}`
    };
  }

  // 3. Create Draft PR (always draft: true).
  const createUrl = `https://api.github.com/repos/${encodeURIComponent(parsedRepo.owner)}/${encodeURIComponent(parsedRepo.name)}/pulls`;
  const postController = new AbortController();
  const postTimer = setTimeout(() => postController.abort(), timeoutMs);
  try {
    const createRes = await fetchImpl(createUrl, {
      method: "POST",
      headers,
      body: JSON.stringify(payload),
      signal: postController.signal
    });
    clearTimeout(postTimer);
    if (!createRes.ok) {
      const errText = await createRes.text().catch(() => "");
      return {
        published: false,
        skipped: false,
        error: `GitHub Draft PR creation failed (HTTP ${createRes.status}): ${errText.slice(0, 200)}`
      };
    }
    const created = await createRes.json();
    return {
      published: true,
      reused: false,
      branchName: taskResult.branchName,
      url: created.html_url,
      number: created.number,
      title: created.title || payload.title
    };
  } catch (err) {
    clearTimeout(postTimer);
    return {
      published: false,
      skipped: false,
      error: `GitHub Draft PR request failed: ${err.message}`
    };
  }
}
