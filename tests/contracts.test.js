import test from "node:test";
import assert from "node:assert/strict";
import {
  DEFAULT_POLICY,
  TaskSource,
  TaskState,
  assertTransition,
  createFingerprint,
  createIdempotencyKey,
  createRunEvent,
  createTask,
  createVerificationResult,
  createWorkerResult
} from "../src/contracts.js";
import { loadDotEnv, parseDotEnv } from "../src/index.js";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

test("assertTransition permits valid lifecycle transitions", () => {
  assert.equal(assertTransition(TaskState.PENDING, TaskState.ISOLATED), TaskState.ISOLATED);
  assert.equal(assertTransition(TaskState.ISOLATED, TaskState.PATCHING), TaskState.PATCHING);
  assert.equal(assertTransition(TaskState.PATCHING, TaskState.VERIFYING), TaskState.VERIFYING);
  assert.equal(assertTransition(TaskState.VERIFYING, TaskState.PASSED), TaskState.PASSED);
  assert.equal(assertTransition(TaskState.VERIFYING, TaskState.PATCHING), TaskState.PATCHING);
  assert.equal(assertTransition(TaskState.VERIFYING, TaskState.ROLLED_BACK), TaskState.ROLLED_BACK);
});

test("assertTransition rejects invalid transitions such as pending -> passed", () => {
  assert.throws(
    () => assertTransition(TaskState.PENDING, TaskState.PASSED),
    /Invalid task state transition/
  );
  assert.throws(
    () => assertTransition(TaskState.PASSED, TaskState.PATCHING),
    /Invalid task state transition/
  );
  assert.throws(
    () => assertTransition(TaskState.ROLLED_BACK, TaskState.ISOLATED),
    /Invalid task state transition/
  );
});

test("createFingerprint and createIdempotencyKey are deterministic across path separators", () => {
  const fp1 = createFingerprint({
    source: TaskSource.NODE_TEST,
    title: "Fix math",
    testFile: "test\\math.test.js",
    targetFile: "src\\math.js"
  });
  const fp2 = createFingerprint({
    source: TaskSource.NODE_TEST,
    title: "Fix math",
    testFile: "test/math.test.js",
    targetFile: "src/math.js"
  });
  assert.equal(fp1, fp2);
  assert.equal(fp1.length, 16);

  const key1 = createIdempotencyKey({ repoId: "sandbox", fingerprint: fp1, baseCommitSha: "abc1234" });
  const key2 = createIdempotencyKey({ repoId: "sandbox", fingerprint: fp2, baseCommitSha: "abc1234" });
  assert.equal(key1, `sandbox::${fp1}::abc1234`);
  assert.equal(key1, key2);
});

test("factory helpers normalize defaults and policy constants", () => {
  assert.equal(DEFAULT_POLICY.maxAttempts, 2);
  assert.equal(DEFAULT_POLICY.protectTestFiles, true);

  const task = createTask({ title: "Fix paginate", testFile: "test/math.test.js", targetFile: "src/math.js" });
  assert.equal(task.state, TaskState.PENDING);
  assert.deepEqual(task.targetFiles, ["src/math.js"]);

  const wr = createWorkerResult({ ok: true, changedFiles: ["src/math.js"], tokens: { input: 10, output: 5 } });
  assert.equal(wr.tokens.total, 15);

  const vr = createVerificationResult({ passed: true, exitCode: 0, changedFiles: ["src/math.js"], changedLines: 2 });
  assert.equal(vr.passed, true);
  assert.equal(vr.reason, "ok");

  const evt = createRunEvent({ runId: "run-1", taskId: task.id, step: "task_isolated", outcome: "ok" });
  assert.equal(evt.runId, "run-1");
  assert.ok(evt.eventId);
});

test("parseDotEnv and loadDotEnv handle CRLF, comments, quotes, and preserve existing process.env", async () => {
  const parsed = parseDotEnv(
    "# leading comment\r\nFOO=\"hello world\"\r\nBAR='single quoted'\r\nBAZ=unquoted # inline\r\n"
  );
  assert.equal(parsed.FOO, "hello world");
  assert.equal(parsed.BAR, "single quoted");
  assert.equal(parsed.BAZ, "unquoted");

  const tmpDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), "ns-env-"));
  const envFile = path.join(tmpDir, ".env");
  const prevExisting = process.env.NS_TEST_EXISTING;
  const prevNew = process.env.NS_TEST_NEW;
  try {
    process.env.NS_TEST_EXISTING = "from-process-env";
    delete process.env.NS_TEST_NEW;
    await fs.promises.writeFile(
      envFile,
      "NS_TEST_EXISTING=\"from-dotenv\"\r\nNS_TEST_NEW='loaded-value'\r\n",
      "utf8"
    );
    await loadDotEnv(envFile);
    assert.equal(process.env.NS_TEST_EXISTING, "from-process-env");
    assert.equal(process.env.NS_TEST_NEW, "loaded-value");
  } finally {
    if (prevExisting === undefined) delete process.env.NS_TEST_EXISTING;
    else process.env.NS_TEST_EXISTING = prevExisting;
    if (prevNew === undefined) delete process.env.NS_TEST_NEW;
    else process.env.NS_TEST_NEW = prevNew;
    await fs.promises.rm(tmpDir, { recursive: true, force: true });
  }
});
