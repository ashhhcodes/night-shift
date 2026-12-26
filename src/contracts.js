import { createHash, randomUUID } from "node:crypto";

export const TaskState = Object.freeze({
  PENDING: "pending",
  ISOLATED: "isolated",
  PATCHING: "patching",
  VERIFYING: "verifying",
  PASSED: "passed",
  ROLLED_BACK: "rolled_back",
  ESCALATED: "escalated"
});

export const TaskSource = Object.freeze({
  NODE_TEST: "node_test",
  GITHUB_ISSUE: "github_issue",
  SONARQUBE: "sonarqube",
  MANUAL: "manual"
});

export const VALID_TRANSITIONS = Object.freeze({
  [TaskState.PENDING]: Object.freeze([TaskState.ISOLATED, TaskState.ESCALATED]),
  [TaskState.ISOLATED]: Object.freeze([TaskState.PATCHING, TaskState.ROLLED_BACK, TaskState.ESCALATED]),
  [TaskState.PATCHING]: Object.freeze([TaskState.VERIFYING, TaskState.ROLLED_BACK, TaskState.ESCALATED]),
  [TaskState.VERIFYING]: Object.freeze([
    TaskState.PASSED,
    TaskState.PATCHING,
    TaskState.ROLLED_BACK,
    TaskState.ESCALATED
  ]),
  [TaskState.PASSED]: Object.freeze([]),
  [TaskState.ROLLED_BACK]: Object.freeze([]),
  [TaskState.ESCALATED]: Object.freeze([])
});

export function assertTransition(fromState, toState) {
  const allowed = VALID_TRANSITIONS[fromState];
  if (!allowed) {
    throw new Error(`Unknown task state: "${String(fromState)}"`);
  }
  if (!allowed.includes(toState)) {
    throw new Error(`Invalid task state transition: "${fromState}" -> "${toState}"`);
  }
  return toState;
}

export const DEFAULT_POLICY = Object.freeze({
  maxAttempts: 2,
  maxChangedFiles: 3,
  maxChangedLines: 120,
  forbiddenPrefixes: Object.freeze([".env", ".github/", "runs/", "reports/"]),
  forbiddenFiles: Object.freeze(["package-lock.json", "yarn.lock", "pnpm-lock.yaml"]),
  protectTestFiles: true
});

function normalizePart(value) {
  if (value === null || value === undefined) {
    return "";
  }
  return String(value).replace(/\\/g, "/").trim().toLowerCase();
}

export function createFingerprint(input) {
  const payload =
    typeof input === "string"
      ? normalizePart(input)
      : JSON.stringify({
          source: normalizePart(input?.source),
          title: normalizePart(input?.title),
          testFile: normalizePart(input?.testFile),
          targetFile: normalizePart(input?.targetFile),
          testName: normalizePart(input?.testName)
        });
  return createHash("sha256").update(payload, "utf8").digest("hex").slice(0, 16);
}

export function createIdempotencyKey({ repoId, fingerprint, baseCommitSha }) {
  if (!repoId || !fingerprint || !baseCommitSha) {
    throw new Error("createIdempotencyKey requires repoId, fingerprint, and baseCommitSha");
  }
  return `${String(repoId)}::${String(fingerprint)}::${String(baseCommitSha)}`;
}

export function createTask({
  id,
  source = TaskSource.NODE_TEST,
  title,
  description = "",
  testFile = null,
  targetFile = null,
  targetFiles = undefined,
  allowTestEdits = false,
  allowedTestFiles = [],
  failureOutput = "",
  fingerprint = undefined,
  metadata = {}
}) {
  if (!title) {
    throw new Error("createTask requires a title");
  }
  const normalizedTargetFiles = Array.isArray(targetFiles)
    ? [...targetFiles]
    : targetFile
      ? [targetFile]
      : [];
  const computedFingerprint =
    fingerprint ||
    createFingerprint({
      source,
      title,
      testFile,
      targetFile: normalizedTargetFiles[0] || targetFile || ""
    });
  const taskId = id || `task-${computedFingerprint.slice(0, 10)}`;
  return {
    id: taskId,
    source,
    title,
    description,
    testFile,
    targetFile: normalizedTargetFiles[0] || targetFile || null,
    targetFiles: normalizedTargetFiles,
    allowTestEdits: Boolean(allowTestEdits),
    allowedTestFiles: Array.isArray(allowedTestFiles) ? [...allowedTestFiles] : [],
    failureOutput,
    fingerprint: computedFingerprint,
    state: TaskState.PENDING,
    metadata: { ...metadata }
  };
}

export function createWorkerResult({
  ok = false,
  abstained = false,
  reason = "",
  summary = "",
  changedFiles = [],
  tokens = { input: 0, output: 0, total: 0 },
  model = null,
  latencyMs = 0
}) {
  return {
    ok: Boolean(ok),
    abstained: Boolean(abstained),
    reason,
    summary,
    changedFiles: [...changedFiles],
    tokens: {
      input: Number(tokens?.input || 0),
      output: Number(tokens?.output || 0),
      total: Number(tokens?.total ?? (Number(tokens?.input || 0) + Number(tokens?.output || 0)))
    },
    model,
    latencyMs: Number(latencyMs || 0)
  };
}

export function createVerificationResult({
  passed = false,
  exitCode = 1,
  changedFiles = [],
  changedLines = 0,
  policyViolations = [],
  outputTail = "",
  durationMs = 0,
  reason = ""
}) {
  return {
    passed: Boolean(passed),
    exitCode: Number(exitCode),
    changedFiles: [...changedFiles],
    changedLines: Number(changedLines || 0),
    policyViolations: [...policyViolations],
    outputTail: String(outputTail || ""),
    durationMs: Number(durationMs || 0),
    reason: reason || (passed ? "ok" : policyViolations[0] || `tests exited with code ${exitCode}`)
  };
}

export function createRunEvent({
  runId,
  taskId = null,
  step,
  outcome,
  latencyMs = 0,
  tokens = null,
  details = {},
  timestamp = new Date().toISOString()
}) {
  return {
    eventId: randomUUID(),
    timestamp,
    runId,
    taskId,
    step,
    outcome,
    latencyMs: Number(latencyMs || 0),
    tokens: tokens
      ? {
          input: Number(tokens.input || 0),
          output: Number(tokens.output || 0),
          total: Number(tokens.total ?? (Number(tokens.input || 0) + Number(tokens.output || 0)))
        }
      : null,
    details: { ...details }
  };
}
