import fs from "node:fs";
import path from "node:path";
import { randomBytes } from "node:crypto";
import { fileURLToPath } from "node:url";
import { InMemoryMemoryStore } from "@future-agi/omega-memory/stores";
import {
  DEFAULT_POLICY,
  TaskState,
  assertTransition,
  createIdempotencyKey
} from "./contracts.js";
import { CheckpointStore, writeFileAtomic } from "./engine/checkpoint.js";
import {
  cleanupTaskWorktree,
  commitWorktreeChanges,
  createTaskWorktree,
  inspectTargetRepo,
  pruneWorktrees,
  resetTaskWorktree
} from "./engine/worktree.js";
import { verifyWorktree } from "./engine/verifier.js";
import { scanAll } from "./adapters/scanner.js";
import { writeMorningReport } from "./adapters/reporter.js";
import { DirectLLMWorker } from "./workers/direct-llm-worker.js";
import { MockWorker } from "./workers/mock-worker.js";

export function parseDotEnv(content) {
  const result = {};
  for (const rawLine of String(content || "").split(/\r?\n/)) {
    const trimmed = rawLine.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const withoutExport = trimmed.startsWith("export ") ? trimmed.slice(7).trim() : trimmed;
    const eqIndex = withoutExport.indexOf("=");
    if (eqIndex <= 0) continue;
    const key = withoutExport.slice(0, eqIndex).trim();
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) continue;

    let value = withoutExport.slice(eqIndex + 1).trim();
    if (
      (value.startsWith('"') && value.endsWith('"') && value.length >= 2) ||
      (value.startsWith("'") && value.endsWith("'") && value.length >= 2)
    ) {
      value = value.slice(1, -1);
    } else {
      // Strip inline comment only for unquoted values.
      const commentIdx = value.indexOf(" #");
      if (commentIdx !== -1) {
        value = value.slice(0, commentIdx).trim();
      }
    }
    result[key] = value;
  }
  return result;
}

export async function loadDotEnv(envPath = path.resolve(".env")) {
  try {
    const content = await fs.promises.readFile(envPath, "utf8");
    const parsed = parseDotEnv(content);
    for (const [key, value] of Object.entries(parsed)) {
      if (!Object.prototype.hasOwnProperty.call(process.env, key) || process.env[key] === undefined) {
        process.env[key] = value;
      }
    }
    return true;
  } catch (err) {
    if (err?.code === "ENOENT") {
      return false;
    }
    throw err;
  }
}

export function parseCliArgs(argv) {
  const opts = {
    target: null,
    worker: null,
    resume: false,
    maxTasks: null,
    dryRun: false,
    stateDir: null,
    reportPath: null,
    workerDelayMs: 0
  };

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--target" && argv[i + 1]) {
      opts.target = argv[++i];
    } else if (arg === "--worker" && argv[i + 1]) {
      opts.worker = argv[++i];
    } else if (arg === "--resume") {
      opts.resume = true;
    } else if (arg === "--max-tasks" && argv[i + 1]) {
      opts.maxTasks = Number.parseInt(argv[++i], 10);
    } else if (arg === "--dry-run") {
      opts.dryRun = true;
    } else if (arg === "--state-dir" && argv[i + 1]) {
      opts.stateDir = argv[++i];
    } else if (arg === "--report-path" && argv[i + 1]) {
      opts.reportPath = argv[++i];
    } else if (arg === "--worker-delay-ms" && argv[i + 1]) {
      opts.workerDelayMs = Number.parseInt(argv[++i], 10) || 0;
    }
  }
  return opts;
}

function createWorker(workerName, { workerDelayMs = 0 } = {}) {
  if (workerName === "mock") {
    return new MockWorker({ delayMs: workerDelayMs });
  }
  if (workerName === "direct-gemini") {
    return new DirectLLMWorker();
  }
  throw new Error(`Unsupported worker adapter: "${workerName}". Expected "direct-gemini" or "mock".`);
}

async function recordOmegaMemory({ stateDir, runId, targetRepo, baseCommitSha, counts }) {
  const memoryPath = path.join(path.resolve(stateDir), "omega-memory.json");
  const store = new InMemoryMemoryStore();
  try {
    const existingRaw = await fs.promises.readFile(memoryPath, "utf8");
    const existingSnapshot = JSON.parse(existingRaw);
    await store.restoreSnapshot(existingSnapshot);
  } catch (err) {
    if (err?.code !== "ENOENT") {
      throw err;
    }
  }

  await store.put({
    kind: "episodic",
    scope: "workspace",
    workspaceId: "night-shift",
    content: `Night Shift run ${runId} on ${path.basename(targetRepo)} (${baseCommitSha.slice(0, 7)}): passed=${counts.passed}, rolled_back=${counts.rolled_back}, escalated=${counts.escalated}, skipped=${counts.skipped}`,
    tags: ["nightshift", "maintenance-run"],
    importance: 0.7,
    metadata: {
      runId,
      targetRepo,
      baseCommitSha,
      passed: counts.passed,
      rolledBack: counts.rolled_back,
      escalated: counts.escalated,
      skipped: counts.skipped
    }
  });

  const snapshot = await store.exportSnapshot();
  await writeFileAtomic(memoryPath, `${JSON.stringify(snapshot, null, 2)}\n`);
}

export async function runNightShift(rawOptions = {}) {
  await loadDotEnv();
  const runStartedAt = Date.now();
  const targetRepo = path.resolve(
    rawOptions.target || process.env.TARGET_REPO_PATH || process.cwd()
  );
  const workerName = rawOptions.worker || process.env.WORKER || "direct-gemini";
  const stateDir = path.resolve(rawOptions.stateDir || path.resolve("runs"));
  const reportPath = rawOptions.reportPath
    ? path.resolve(rawOptions.reportPath)
    : rawOptions.stateDir
      ? path.join(stateDir, "morning-report.md")
      : path.resolve("reports", "morning-report.md");

  const repoInfo = await inspectTargetRepo(targetRepo);
  const repoId = path.basename(repoInfo.repoPath).toLowerCase();
  const worker = createWorker(workerName, { workerDelayMs: rawOptions.workerDelayMs || 0 });

  const checkpoint = new CheckpointStore(stateDir);
  await checkpoint.load();

  if (rawOptions.resume) {
    const recovered = checkpoint.recoverInterruptedTasks();
    await pruneWorktrees(repoInfo.repoPath);
    if (recovered.length > 0) {
      await checkpoint.save();
    }
  }

  const runId = `run-${Date.now()}-${randomBytes(3).toString("hex")}`;
  const trace = checkpoint.createTraceWriter(runId);

  let interrupted = false;
  const onSignal = (signal) => {
    interrupted = true;
    try {
      checkpoint.finishRun(runId, { status: `interrupted_${signal}` });
      checkpoint.saveSync();
    } catch {
      // best effort on signal
    }
  };
  process.once("SIGINT", onSignal);
  process.once("SIGTERM", onSignal);

  const taskResults = [];
  let executedCount = 0;

  try {
    checkpoint.startRun({
      runId,
      targetRepo: repoInfo.repoPath,
      baseCommitSha: repoInfo.baseCommitSha,
      worker: workerName,
      model: workerName === "direct-gemini" ? process.env.MODEL_NAME || "gemini-3.5-flash-lite" : "mock-deterministic"
    });
    await checkpoint.save();

    await trace.append({
      step: "run_started",
      outcome: "ok",
      details: {
        targetRepo: repoInfo.repoPath,
        branch: repoInfo.branch,
        baseCommitSha: repoInfo.baseCommitSha,
        worker: workerName,
        resume: Boolean(rawOptions.resume),
        dryRun: Boolean(rawOptions.dryRun)
      }
    });

    const scanResult = await scanAll({ targetRepo: repoInfo.repoPath });
    await trace.append({
      step: "scan_completed",
      outcome: "ok",
      details: {
        discoveredTasks: scanResult.tasks.length,
        scannerStatus: scanResult.scannerStatus
      }
    });

    for (const task of scanResult.tasks) {
      if (interrupted) break;
      if (rawOptions.maxTasks != null && executedCount >= rawOptions.maxTasks) {
        break;
      }

      const idempotencyKey = createIdempotencyKey({
        repoId,
        fingerprint: task.fingerprint,
        baseCommitSha: repoInfo.baseCommitSha
      });

      if (checkpoint.isTaskPassed(idempotencyKey)) {
        const existing = checkpoint.getTaskRecord(idempotencyKey);
        await trace.append({
          taskId: task.id,
          step: "task_skipped",
          outcome: "skipped",
          details: { idempotencyKey, branchName: existing?.branchName || null }
        });
        taskResults.push({
          task,
          skipped: true,
          state: TaskState.PASSED,
          branchName: existing?.branchName || null,
          attempts: existing?.attempts || 0,
          tokens: existing?.tokens || { input: 0, output: 0, total: 0 },
          verification: null,
          reason: "Already passed under idempotency key"
        });
        continue;
      }

      executedCount++;

      if (rawOptions.dryRun) {
        await trace.append({
          taskId: task.id,
          step: "task_dry_run",
          outcome: "skipped",
          details: { targetFile: task.targetFile, testFile: task.testFile }
        });
        taskResults.push({
          task,
          skipped: false,
          state: TaskState.PENDING,
          branchName: null,
          attempts: 0,
          tokens: { input: 0, output: 0, total: 0 },
          verification: null,
          reason: "dry-run"
        });
        continue;
      }

      let currentState = assertTransition(TaskState.PENDING, TaskState.ISOLATED);
      const { worktreePath, branchName } = await createTaskWorktree({
        targetRepo: repoInfo.repoPath,
        taskId: task.id,
        baseCommitSha: repoInfo.baseCommitSha
      });

      checkpoint.upsertTaskRecord(idempotencyKey, {
        taskId: task.id,
        title: task.title,
        fingerprint: task.fingerprint,
        baseCommitSha: repoInfo.baseCommitSha,
        state: currentState,
        branchName,
        worktreePath,
        attempts: 0
      });
      await checkpoint.save();
      await trace.append({
        taskId: task.id,
        step: "task_isolated",
        outcome: "ok",
        details: { branchName, worktreePath }
      });

      let lastVerification = null;
      let prevViolationsKey = null;
      let totalTokens = { input: 0, output: 0, total: 0 };
      let finalReason = "";
      let finalSummary = "";
      let attemptsUsed = 0;

      for (let attempt = 1; attempt <= DEFAULT_POLICY.maxAttempts; attempt++) {
        attemptsUsed = attempt;
        if (attempt > 1) {
          await resetTaskWorktree(worktreePath, repoInfo.baseCommitSha);
          currentState = assertTransition(currentState, TaskState.PATCHING);
        } else {
          currentState = assertTransition(currentState, TaskState.PATCHING);
        }

        checkpoint.upsertTaskRecord(idempotencyKey, {
          state: currentState,
          attempts: attempt
        });
        await checkpoint.save();

        const workerResult = await worker.executeTask({
          worktreePath,
          task,
          attempt,
          feedback: lastVerification,
          budget: { timeoutMs: 45_000, maxOutputTokens: 4096 }
        });

        totalTokens.input += workerResult.tokens?.input || 0;
        totalTokens.output += workerResult.tokens?.output || 0;
        totalTokens.total += workerResult.tokens?.total || 0;

        await trace.append({
          taskId: task.id,
          step: "worker_executed",
          outcome: workerResult.ok ? "ok" : workerResult.abstained ? "abstained" : "error",
          latencyMs: workerResult.latencyMs,
          tokens: workerResult.tokens,
          details: { attempt, reason: workerResult.reason, changedFiles: workerResult.changedFiles }
        });

        if (!workerResult.ok) {
          finalReason = workerResult.reason || "Worker failed to produce patch";
          const nextTerminal = workerResult.abstained
            ? TaskState.ESCALATED
            : TaskState.ROLLED_BACK;
          currentState = assertTransition(currentState, nextTerminal);
          await cleanupTaskWorktree({
            targetRepo: repoInfo.repoPath,
            worktreePath,
            branchName,
            keepBranch: false
          });
          checkpoint.upsertTaskRecord(idempotencyKey, {
            state: currentState,
            worktreePath: null,
            branchName: null,
            lastError: finalReason,
            tokens: totalTokens
          });
          await checkpoint.save();
          await trace.append({
            taskId: task.id,
            step: "task_finished",
            outcome: currentState,
            tokens: totalTokens,
            details: { attempt, reason: finalReason }
          });
          break;
        }

        currentState = assertTransition(currentState, TaskState.VERIFYING);
        checkpoint.upsertTaskRecord(idempotencyKey, { state: currentState });
        await checkpoint.save();

        const verification = await verifyWorktree({
          worktreePath,
          task,
          policy: DEFAULT_POLICY
        });
        lastVerification = verification;

        await trace.append({
          taskId: task.id,
          step: "task_verified",
          outcome: verification.passed ? "passed" : "failed",
          latencyMs: verification.durationMs,
          details: {
            attempt,
            exitCode: verification.exitCode,
            changedFiles: verification.changedFiles,
            changedLines: verification.changedLines,
            policyViolations: verification.policyViolations
          }
        });

        if (verification.passed) {
          const commitInfo = await commitWorktreeChanges(
            worktreePath,
            `nightshift: fix ${task.targetFile || task.id} (${task.id})`
          );
          currentState = assertTransition(currentState, TaskState.PASSED);
          await cleanupTaskWorktree({
            targetRepo: repoInfo.repoPath,
            worktreePath,
            branchName,
            keepBranch: true
          });
          finalSummary = workerResult.summary || `Verified fix committed on ${branchName}`;
          finalReason = "passed";
          checkpoint.upsertTaskRecord(idempotencyKey, {
            state: currentState,
            worktreePath: null,
            branchName,
            commitSha: commitInfo.sha,
            tokens: totalTokens,
            lastError: null
          });
          await checkpoint.save();
          await trace.append({
            taskId: task.id,
            step: "task_finished",
            outcome: TaskState.PASSED,
            tokens: totalTokens,
            details: { attempt, branchName, commitSha: commitInfo.sha }
          });
          break;
        }

        const violationsKey = (verification.policyViolations || []).join("|");
        const repeatedPolicyViolation =
          violationsKey.length > 0 && violationsKey === prevViolationsKey;
        prevViolationsKey = violationsKey;

        const canRetry = attempt < DEFAULT_POLICY.maxAttempts && !repeatedPolicyViolation;
        if (!canRetry) {
          finalReason = verification.reason || "Verification failed";
          currentState = assertTransition(currentState, TaskState.ROLLED_BACK);
          await cleanupTaskWorktree({
            targetRepo: repoInfo.repoPath,
            worktreePath,
            branchName,
            keepBranch: false
          });
          checkpoint.upsertTaskRecord(idempotencyKey, {
            state: currentState,
            worktreePath: null,
            branchName: null,
            lastError: finalReason,
            tokens: totalTokens
          });
          await checkpoint.save();
          await trace.append({
            taskId: task.id,
            step: "task_finished",
            outcome: TaskState.ROLLED_BACK,
            tokens: totalTokens,
            details: { attempt, reason: finalReason }
          });
          break;
        }
      }

      taskResults.push({
        task,
        skipped: false,
        state: currentState,
        branchName: currentState === TaskState.PASSED ? branchName : null,
        attempts: attemptsUsed,
        tokens: totalTokens,
        verification: lastVerification,
        summary: finalSummary,
        reason: finalReason
      });
    }

    const counts = { passed: 0, rolled_back: 0, escalated: 0, skipped: 0 };
    for (const item of taskResults) {
      if (item.skipped) counts.skipped++;
      else if (item.state === TaskState.PASSED) counts.passed++;
      else if (item.state === TaskState.ROLLED_BACK) counts.rolled_back++;
      else if (item.state === TaskState.ESCALATED) counts.escalated++;
    }

    const elapsedMs = Date.now() - runStartedAt;
    await writeMorningReport({
      reportPath,
      runId,
      targetRepo: repoInfo.repoPath,
      baseCommitSha: repoInfo.baseCommitSha,
      workerName,
      modelName:
        workerName === "direct-gemini"
          ? process.env.MODEL_NAME || "gemini-3.5-flash-lite"
          : "mock-deterministic",
      elapsedMs,
      scannerStatus: scanResult.scannerStatus,
      results: taskResults,
      dryRun: Boolean(rawOptions.dryRun)
    });

    await recordOmegaMemory({
      stateDir,
      runId,
      targetRepo: repoInfo.repoPath,
      baseCommitSha: repoInfo.baseCommitSha,
      counts
    }).catch(() => {});

    checkpoint.finishRun(runId, {
      status: interrupted ? "interrupted" : "completed",
      summary: counts
    });
    await checkpoint.save();

    await trace.append({
      step: "run_finished",
      outcome: interrupted ? "interrupted" : "ok",
      latencyMs: elapsedMs,
      details: { counts, reportPath }
    });

    return {
      runId,
      targetRepo: repoInfo.repoPath,
      baseCommitSha: repoInfo.baseCommitSha,
      stateDir,
      reportPath,
      tracePath: trace.path,
      counts,
      results: taskResults,
      elapsedMs
    };
  } finally {
    process.removeListener("SIGINT", onSignal);
    process.removeListener("SIGTERM", onSignal);
  }
}

const isMainModule =
  process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));

if (isMainModule) {
  const cliOpts = parseCliArgs(process.argv.slice(2));
  runNightShift(cliOpts)
    .then((summary) => {
      console.log(
        JSON.stringify(
          {
            runId: summary.runId,
            targetRepo: summary.targetRepo,
            baseCommitSha: summary.baseCommitSha,
            counts: summary.counts,
            reportPath: summary.reportPath,
            tracePath: summary.tracePath,
            elapsedMs: summary.elapsedMs
          },
          null,
          2
        )
      );
    })
    .catch((err) => {
      console.error(`Night Shift failed: ${err.message}`);
      process.exitCode = 1;
    });
}
