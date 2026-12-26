import test from "node:test";
import assert from "node:assert/strict";
import { CycleDetector, hashDiffText, normalizeErrorSignature } from "../src/engine/cycle-detector.js";

test("normalizeErrorSignature strips timestamps, paths, and line numbers", () => {
  const sig1 = normalizeErrorSignature(
    "2026-12-26T07:00:00.123Z Error at D:\\tmp\\wt1\\src\\a.js:12:4 (14.2ms)"
  );
  const sig2 = normalizeErrorSignature(
    "2026-12-26T08:11:22.999Z Error at C:\\other\\wt2\\src\\a.js:99:1 (3.1ms)"
  );
  assert.ok(sig1.length === 16);
  assert.equal(sig1, sig2);
});

test("CycleDetector trips on repeated error signature", () => {
  const detector = new CycleDetector({ maxRepeats: 2 });
  const r1 = detector.recordAttempt({
    taskId: "t1",
    errorSignature: "err-abc",
    diffHash: hashDiffText("diff1"),
    tokens: 500
  });
  assert.equal(r1.stop, false);

  const r2 = detector.recordAttempt({
    taskId: "t1",
    errorSignature: "err-abc",
    diffHash: hashDiffText("diff2"),
    tokens: 500
  });
  assert.equal(r2.stop, true);
  assert.equal(r2.code, "repeated_error");
});

test("CycleDetector trips on identical no-op diffHash after feedback", () => {
  const detector = new CycleDetector({ maxRepeats: 3 });
  const sameDiff = hashDiffText("unchanged");
  assert.equal(
    detector.recordAttempt({ taskId: "t2", errorSignature: "err-1", diffHash: sameDiff, tokens: 100 }).stop,
    false
  );
  const r2 = detector.recordAttempt({
    taskId: "t2",
    errorSignature: "err-2",
    diffHash: sameDiff,
    tokens: 100
  });
  assert.equal(r2.stop, true);
  assert.equal(r2.code, "identical_diff");
});

test("CycleDetector allows genuine progress with changing errors and diffs", () => {
  const detector = new CycleDetector({ maxRepeats: 2, maxAttempts: 3, maxTokens: 5000 });
  assert.equal(
    detector.recordAttempt({ taskId: "t3", errorSignature: "e1", diffHash: "d1", tokens: 300 }).stop,
    false
  );
  assert.equal(
    detector.recordAttempt({ taskId: "t3", errorSignature: "e2", diffHash: "d2", tokens: 400 }).stop,
    false
  );
});
