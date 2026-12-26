import fs from "node:fs";
import path from "node:path";
import { TaskState } from "../contracts.js";
import { writeFileAtomic } from "../engine/checkpoint.js";

function escapeCell(value) {
  return String(value ?? "").replace(/\|/g, "\\|").replace(/\r?\n/g, " ");
}

function resolveRunAndCumulativeTokens(item) {
  if (item.skipped) {
    const cum = Number(item.cumulativeTokens?.total ?? item.tokens?.total ?? 0);
    return { run: 0, cumulative: cum };
  }
  const run = Number(item.runTokens?.total ?? item.tokens?.total ?? 0);
  const cumulative = Number(item.cumulativeTokens?.total ?? item.tokens?.total ?? run);
  return { run, cumulative };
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

  let runTotalTokens = 0;
  let cumulativeTotalTokens = 0;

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
    const { run, cumulative } = resolveRunAndCumulativeTokens(item);
    runTotalTokens += run;
    cumulativeTotalTokens += cumulative;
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
    `- **Run Total Tokens:** ${runTotalTokens}`,
    `- **Cumulative Total Tokens:** ${cumulativeTotalTokens}`,
    "",
    "## Summary Counts",
    "",
    `| Passed | Rolled Back | Escalated | Skipped (Idempotent) | Run Tokens | Cumulative Tokens |`,
    `| ---: | ---: | ---: | ---: | ---: | ---: |`,
    `| ${counts.passed} | ${counts.rolled_back} | ${counts.escalated} | ${counts.skipped} | ${runTotalTokens} | ${cumulativeTotalTokens} |`,
    ""
  ];

  const scannerLines = [];
  if (scannerStatus.localTest) {
    scannerLines.push(
      `- **Local Tests:** exit ${scannerStatus.localTest.exitCode} (${scannerStatus.localTest.taskCount} task(s))`
    );
  }
  if (scannerStatus.githubIssues) {
    const gh = scannerStatus.githubIssues;
    scannerLines.push(
      `- **GitHub Issues:** ${gh.skipped ? `skipped (${gh.reason})` : gh.error ? `error (${gh.error})` : `${gh.taskCount || 0} task(s)`}`
    );
  }
  if (scannerStatus.sonarqube) {
    const sq = scannerStatus.sonarqube;
    scannerLines.push(
      `- **SonarQube Cloud:** ${sq.skipped ? `skipped (${sq.reason})` : sq.error ? `error (${sq.error})` : `${sq.taskCount || 0} task(s)`}`
    );
  }
  if (scannerLines.length > 0) {
    lines.push("## Scanner Status", "", ...scannerLines, "");
  }

  lines.push(
    "## Task Outcomes",
    "",
    "| Task ID | Source | Target | State | Branch | Attempts | Diff (Files/Lines) | Test Exit | Policy Violations | Run Tokens | Cumulative Tokens | Notes |",
    "| --- | --- | --- | --- | --- | ---: | --- | ---: | --- | ---: | ---: | --- |"
  );

  for (const item of results) {
    const diffSummary = item.verification
      ? `${item.verification.changedFiles.length} / ${item.verification.changedLines}`
      : "0 / 0";
    const exitCode = item.verification ? item.verification.exitCode : "-";
    const violations = item.verification?.policyViolations?.length
      ? item.verification.policyViolations.join("; ")
      : "none";
    const { run, cumulative } = resolveRunAndCumulativeTokens(item);
    const prNote = item.pr?.url
      ? `Draft PR: ${item.pr.url}`
      : item.pr?.dryRun
        ? `Draft PR dry-run: ${item.pr.title}`
        : "";
    const baseNote = item.skipped
      ? "Already passed under idempotency key"
      : item.reason || item.summary || "";
    const notes = [baseNote, prNote].filter(Boolean).join(" | ");
    lines.push(
      `| \`${escapeCell(item.task.id)}\` | \`${escapeCell(item.task.source || "node_test")}\` | \`${escapeCell(item.task.targetFile || item.task.testFile || "-")}\` | \`${escapeCell(item.skipped ? "skipped" : item.state)}\` | \`${escapeCell(item.branchName || "-")}\` | ${item.attempts || 0} | ${diffSummary} | ${exitCode} | ${escapeCell(violations)} | ${run} | ${cumulative} | ${escapeCell(notes)} |`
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
      const prSuffix = r.pr?.url
        ? ` (Draft PR: ${r.pr.url})`
        : r.pr?.dryRun
          ? " (Draft PR dry-run previewed)"
          : "";
      lines.push(
        `- **Ready for PR/Merge Review:** \`${r.branchName}\` (${r.task.title})${prSuffix} — verified with \`node --test\` exit 0; never auto-merged to \`main\`.`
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
