import fs from "node:fs";
import path from "node:path";
import { TaskState } from "../contracts.js";
import { writeFileAtomic } from "../engine/checkpoint.js";

function escapeCell(value) {
  return String(value ?? "").replace(/\|/g, "\\|").replace(/\r?\n/g, " ");
}

export async function writeMorningReport({
  reportPath = path.resolve("reports", "morning-report.md"),
  runId,
  targetRepo,
  baseCommitSha,
  workerName,
  modelName,
  elapsedMs,
  scannerStatus = {},
  results = [],
  dryRun = false
}) {
  const counts = {
    passed: 0,
    rolled_back: 0,
    escalated: 0,
    skipped: 0
  };

  for (const item of results) {
    if (item.skipped) {
      counts.skipped++;
    } else if (item.state === TaskState.PASSED) {
      counts.passed++;
    } else if (item.state === TaskState.ROLLED_BACK) {
      counts.rolled_back++;
    } else if (item.state === TaskState.ESCALATED) {
      counts.escalated++;
    }
  }

  const lines = [
    "# Night Shift — Morning Report",
    "",
    `- **Run ID:** \`${runId}\``,
    `- **Target Repo:** \`${targetRepo}\``,
    `- **Base Commit SHA:** \`${baseCommitSha}\``,
    `- **Worker / Model:** \`${workerName}\` / \`${modelName || "n/a"}\``,
    `- **Mode:** ${dryRun ? "dry-run (no edits applied)" : "live maintenance"}`,
    `- **Elapsed Time:** ${(elapsedMs / 1000).toFixed(2)}s`,
    "",
    "## Summary Counts",
    "",
    `| Passed | Rolled Back | Escalated | Skipped (Idempotent) |`,
    `| ---: | ---: | ---: | ---: |`,
    `| ${counts.passed} | ${counts.rolled_back} | ${counts.escalated} | ${counts.skipped} |`,
    ""
  ];

  if (scannerStatus.githubIssues?.skipped || scannerStatus.sonarqube?.skipped) {
    lines.push("## Scanner Status", "");
    if (scannerStatus.githubIssues?.skipped) {
      lines.push(`- **GitHub Issues:** skipped (${scannerStatus.githubIssues.reason})`);
    }
    if (scannerStatus.sonarqube?.skipped) {
      lines.push(`- **SonarQube Cloud:** skipped (${scannerStatus.sonarqube.reason})`);
    }
    lines.push("");
  }

  lines.push(
    "## Task Outcomes",
    "",
    "| Task ID | Target | State | Branch | Attempts | Diff (Files/Lines) | Test Exit | Policy Violations | Tokens | Notes |",
    "| --- | --- | --- | --- | ---: | --- | ---: | --- | ---: | --- |"
  );

  for (const item of results) {
    const diffSummary = item.verification
      ? `${item.verification.changedFiles.length} / ${item.verification.changedLines}`
      : "0 / 0";
    const exitCode = item.verification ? item.verification.exitCode : "-";
    const violations = item.verification?.policyViolations?.length
      ? item.verification.policyViolations.join("; ")
      : "none";
    const tokens = item.tokens?.total ?? 0;
    const notes = item.skipped
      ? "Already passed under idempotency key"
      : item.reason || item.summary || "";
    lines.push(
      `| \`${escapeCell(item.task.id)}\` | \`${escapeCell(item.task.targetFile || item.task.testFile || "-")}\` | \`${escapeCell(item.skipped ? "skipped" : item.state)}\` | \`${escapeCell(item.branchName || "-")}\` | ${item.attempts || 0} | ${diffSummary} | ${exitCode} | ${escapeCell(violations)} | ${tokens} | ${escapeCell(notes)} |`
    );
  }

  const readyBranches = results.filter((r) => !r.skipped && r.state === TaskState.PASSED && r.branchName);
  const needsIntervention = results.filter(
    (r) => !r.skipped && (r.state === TaskState.ROLLED_BACK || r.state === TaskState.ESCALATED)
  );

  lines.push("", "## Needs Human Review", "");
  if (readyBranches.length === 0 && needsIntervention.length === 0) {
    lines.push("- No branches or escalations require review from this run.");
  } else {
    for (const r of readyBranches) {
      lines.push(
        `- **Ready for PR/Merge Review:** \`${r.branchName}\` (${r.task.title}) — verified with \`node --test\` exit 0; never auto-merged to \`main\`.`
      );
    }
    for (const r of needsIntervention) {
      lines.push(
        `- **Requires Human Attention (${r.state}):** \`${r.task.id}\` (${r.task.title}) — ${r.reason || "verification failed"}`
      );
    }
  }
  lines.push("");

  await fs.promises.mkdir(path.dirname(reportPath), { recursive: true });
  await writeFileAtomic(reportPath, lines.join("\n"));
  return reportPath;
}
