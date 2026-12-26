import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { TaskState, createTask } from "../src/contracts.js";
import { writeMorningReport } from "../src/adapters/reporter.js";

test("writeMorningReport separates runTokens (0 for skipped) from cumulativeTokens", async () => {
  const tmpDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), "ns-report-"));
  const reportPath = path.join(tmpDir, "morning-report.md");

  try {
    const t1 = createTask({ title: "Fix math", targetFile: "src/math.js" });
    const t2 = createTask({ title: "Fix stats", targetFile: "src/stats.js" });

    await writeMorningReport({
      reportPath,
      runId: "run-report-1",
      targetRepo: "D:\\repo",
      baseCommitSha: "abc1234",
      workerName: "direct-gemini",
      modelName: "gemini-3.5-flash-lite",
      elapsedMs: 1500,
      results: [
        {
          task: t1,
          skipped: true,
          state: TaskState.PASSED,
          branchName: "nightshift/t1",
          attempts: 1,
          runTokens: { input: 0, output: 0, total: 0 },
          cumulativeTokens: { input: 900, output: 100, total: 1000 },
          verification: null
        },
        {
          task: t2,
          skipped: false,
          state: TaskState.PASSED,
          branchName: "nightshift/t2",
          attempts: 1,
          runTokens: { input: 400, output: 100, total: 500 },
          cumulativeTokens: { input: 400, output: 100, total: 500 },
          verification: { exitCode: 0, changedFiles: ["src/stats.js"], changedLines: 2, policyViolations: [] }
        }
      ]
    });

    const md = await fs.promises.readFile(reportPath, "utf8");
    assert.ok(md.includes("**Run Total Tokens:** 500"));
    assert.ok(md.includes("**Cumulative Total Tokens:** 1500"));
    assert.ok(md.includes("| 0 | 1000 | Already passed under idempotency key |"));
  } finally {
    await fs.promises.rm(tmpDir, { recursive: true, force: true });
  }
});
