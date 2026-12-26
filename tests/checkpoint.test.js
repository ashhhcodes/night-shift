import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { TaskState } from "../src/contracts.js";
import { CheckpointStore } from "../src/engine/checkpoint.js";

test("CheckpointStore persists atomically, tracks idempotency, and writes JSONL traces", async () => {
  const tempDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), "ns-checkpoint-"));
  try {
    const store = new CheckpointStore(tempDir);
    await store.load();
    store.startRun({ runId: "run-abc", targetRepo: "D:\\repo", baseCommitSha: "deadbeef", worker: "mock" });

    store.upsertTaskRecord("repo::fp1::deadbeef", {
      taskId: "task-1",
      state: TaskState.PASSED,
      branchName: "nightshift/task-1-deadbee",
      attempts: 1
    });
    store.upsertTaskRecord("repo::fp2::deadbeef", {
      taskId: "task-2",
      state: TaskState.PATCHING,
      branchName: "nightshift/task-2-deadbee",
      worktreePath: path.join(tempDir, "wt"),
      attempts: 1
    });
    await store.save();

    const files = await fs.promises.readdir(tempDir);
    assert.equal(files.some((f) => f.includes(".tmp.")), false);

    const reloaded = new CheckpointStore(tempDir);
    await reloaded.load();
    assert.equal(reloaded.isTaskPassed("repo::fp1::deadbeef"), true);
    assert.equal(reloaded.isTaskPassed("repo::fp2::deadbeef"), false);

    const recovered = reloaded.recoverInterruptedTasks();
    assert.equal(recovered.length, 1);
    assert.equal(reloaded.getTaskRecord("repo::fp2::deadbeef").state, TaskState.PENDING);
    assert.equal(reloaded.isTaskPassed("repo::fp1::deadbeef"), true);

    const trace = reloaded.createTraceWriter("run-abc");
    await trace.append({ taskId: "task-1", step: "task_finished", outcome: "passed", latencyMs: 12 });
    const rawTrace = await fs.promises.readFile(trace.path, "utf8");
    const parsedLine = JSON.parse(rawTrace.trim());
    assert.equal(parsedLine.runId, "run-abc");
    assert.equal(parsedLine.taskId, "task-1");
    assert.equal(parsedLine.outcome, "passed");
  } finally {
    await fs.promises.rm(tempDir, { recursive: true, force: true });
  }
});
