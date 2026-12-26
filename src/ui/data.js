import fs from "node:fs";
import path from "node:path";
import { isPathInsideRoot } from "../engine/verifier.js";
import { runGit } from "../engine/worktree.js";

const RUN_ID_REGEX = /^[a-zA-Z0-9._-]+$/;
const BRANCH_REGEX = /^nightshift\/[a-zA-Z0-9._-]+$/;
const MAX_DIFF_BYTES = 200 * 1024;
const ALLOWED_SECRET_ENV_KEYS = [
  "GOOGLE_API_KEY",
  "GEMINI_API_KEY",
  "GITHUB_TOKEN",
  "SONAR_TOKEN",
  "OPENAI_API_KEY",
  "ANTHROPIC_API_KEY"
];

const SECRET_PATTERNS = [
  /AIza[0-9A-Za-z_-]{20,}/g,
  /gsk_[0-9A-Za-z]{20,}/g,
  /ghp_[0-9A-Za-z]{20,}/g,
  /github_pat_[0-9A-Za-z_]{20,}/g,
  /squ_[0-9A-Za-z]{20,}/g,
  /sk-[0-9A-Za-z_-]{20,}/g
];

function collectActiveSecrets() {
  const secrets = [];
  for (const key of ALLOWED_SECRET_ENV_KEYS) {
    const val = process.env[key];
    if (typeof val === "string" && val.length >= 8 && !val.startsWith("your_")) {
      secrets.push(val);
    }
  }
  return secrets;
}

export function sanitizeSecretString(input) {
  let out = String(input ?? "");
  for (const secret of collectActiveSecrets()) {
    if (out.includes(secret)) {
      out = out.split(secret).join("[REDACTED]");
    }
  }
  for (const pattern of SECRET_PATTERNS) {
    pattern.lastIndex = 0;
    out = out.replace(pattern, "[REDACTED]");
  }
  return out;
}

export function sanitizeForResponse(value) {
  if (typeof value === "string") {
    return sanitizeSecretString(value);
  }
  if (Array.isArray(value)) {
    return value.map(sanitizeForResponse);
  }
  if (value && typeof value === "object") {
    const clean = {};
    for (const [k, v] of Object.entries(value)) {
      clean[k] = sanitizeForResponse(v);
    }
    return clean;
  }
  return value;
}

export function containsSecretLikeValue(value) {
  const text = typeof value === "string" ? value : JSON.stringify(value ?? "");
  for (const secret of collectActiveSecrets()) {
    if (text.includes(secret)) return true;
  }
  for (const pattern of SECRET_PATTERNS) {
    pattern.lastIndex = 0;
    if (pattern.test(text)) return true;
  }
  return false;
}

async function readJsonSafe(filePath) {
  try {
    const raw = await fs.promises.readFile(filePath, "utf8");
    return JSON.parse(raw);
  } catch (err) {
    if (err?.code === "ENOENT") {
      return null;
    }
    throw err;
  }
}

async function readTextSafe(filePath) {
  try {
    return await fs.promises.readFile(filePath, "utf8");
  } catch (err) {
    if (err?.code === "ENOENT") {
      return null;
    }
    throw err;
  }
}

function parseJsonlSafe(rawText) {
  const events = [];
  for (const line of String(rawText || "").split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      events.push(JSON.parse(trimmed));
    } catch {
      // Ignore a torn final line left by an abrupt mid-write crash.
    }
  }
  return events;
}

function addTokens(acc, tok) {
  if (!tok || typeof tok !== "object") return acc;
  return {
    input: acc.input + Number(tok.input || 0),
    output: acc.output + Number(tok.output || 0),
    total: acc.total + Number(tok.total || 0)
  };
}

function summarizeTraceEvents(events) {
  let runStart = null;
  let scanDone = null;
  let runDone = null;
  let runTokens = { input: 0, output: 0, total: 0 };
  const counts = { passed: 0, rolled_back: 0, escalated: 0, skipped: 0 };
  const taskMap = new Map();

  for (const evt of events) {
    if (evt.step === "run_started") {
      runStart = evt;
    } else if (evt.step === "scan_completed") {
      scanDone = evt;
    } else if (evt.step === "run_finished") {
      runDone = evt;
    }

    if (!evt.taskId) continue;

    if (!taskMap.has(evt.taskId)) {
      taskMap.set(evt.taskId, {
        taskId: evt.taskId,
        state: "pending",
        skipped: false,
        cycleStopped: false,
        cycleCode: null,
        attempts: 0,
        branchName: null,
        reason: "",
        tokens: { input: 0, output: 0, total: 0 },
        steps: [],
        lastTimestamp: evt.timestamp
      });
    }

    const entry = taskMap.get(evt.taskId);
    entry.steps.push({
      step: evt.step,
      outcome: evt.outcome,
      timestamp: evt.timestamp,
      latencyMs: Number(evt.latencyMs || 0),
      attempt: evt.details?.attempt ?? null
    });
    entry.lastTimestamp = evt.timestamp;

    if (evt.step === "task_skipped") {
      entry.skipped = true;
      entry.state = "skipped";
      entry.branchName = evt.details?.branchName || entry.branchName;
      entry.reason = "Already passed under idempotency key";
      counts.skipped += 1;
    } else if (evt.step === "task_dry_run") {
      entry.state = "dry_run";
      entry.reason = "Discovered during dry-run (no edits applied)";
    } else if (evt.step === "task_isolated") {
      entry.state = "isolated";
      entry.branchName = evt.details?.branchName || entry.branchName;
    } else if (evt.step === "worker_executed") {
      entry.state = "patching";
      if (evt.details?.attempt) entry.attempts = Math.max(entry.attempts, Number(evt.details.attempt));
      entry.tokens = addTokens(entry.tokens, evt.tokens);
      runTokens = addTokens(runTokens, evt.tokens);
      if (evt.details?.reason) entry.reason = evt.details.reason;
    } else if (evt.step === "task_verified") {
      entry.state = "verifying";
      if (evt.details?.attempt) entry.attempts = Math.max(entry.attempts, Number(evt.details.attempt));
      if (evt.outcome === "passed") {
        entry.reason = "passed";
      } else if (Array.isArray(evt.details?.policyViolations) && evt.details.policyViolations.length > 0) {
        entry.reason = evt.details.policyViolations.join("; ");
      }
    } else if (evt.step === "cycle_detected") {
      entry.state = "escalated";
      entry.cycleStopped = true;
      entry.cycleCode = evt.details?.code || "cycle";
      entry.reason = evt.details?.reason || "Cycle detected";
      counts.escalated += 1;
    } else if (evt.step === "task_finished") {
      entry.state = evt.outcome;
      if (evt.details?.branchName) entry.branchName = evt.details.branchName;
      if (evt.details?.reason) entry.reason = evt.details.reason;
      if (evt.details?.attempt) entry.attempts = Math.max(entry.attempts, Number(evt.details.attempt));
      if (evt.outcome === "passed") counts.passed += 1;
      else if (evt.outcome === "rolled_back") counts.rolled_back += 1;
      else if (evt.outcome === "escalated") counts.escalated += 1;
    }
  }

  return {
    runStart,
    scanDone,
    runDone,
    runTokens,
    counts: runDone?.details?.counts || counts,
    tasks: [...taskMap.values()],
    scannerStatus: scanDone?.details?.scannerStatus || null,
    discoveredTasks: scanDone?.details?.discoveredTasks ?? null
  };
}

export async function listTraces({ stateDir }) {
  const resolvedDir = path.resolve(stateDir);
  let entries;
  try {
    entries = await fs.promises.readdir(resolvedDir, { withFileTypes: true });
  } catch (err) {
    if (err?.code === "ENOENT") {
      return [];
    }
    throw err;
  }

  const checkpoint = await readJsonSafe(path.join(resolvedDir, "checkpoint.json"));
  const runMetaById = new Map(
    (Array.isArray(checkpoint?.runs) ? checkpoint.runs : []).map((r) => [r.runId, r])
  );

  const traces = [];
  for (const entry of entries) {
    if (!entry.isFile() || !entry.name.endsWith(".jsonl")) continue;
    const runId = entry.name.slice(0, -".jsonl".length);
    if (!RUN_ID_REGEX.test(runId)) continue;
    const fullPath = path.join(resolvedDir, entry.name);
    if (!isPathInsideRoot(resolvedDir, fullPath)) continue;

    const raw = await readTextSafe(fullPath);
    const events = parseJsonlSafe(raw);
    const summary = summarizeTraceEvents(events);
    const meta = runMetaById.get(runId) || null;
    const startedAt = meta?.startedAt || events[0]?.timestamp || null;
    const finishedAt = meta?.finishedAt || summary.runDone?.timestamp || null;

    traces.push({
      runId,
      eventCount: events.length,
      startedAt,
      finishedAt,
      status: meta?.status || (summary.runDone ? summary.runDone.outcome : "incomplete"),
      worker: meta?.worker || summary.runStart?.details?.worker || null,
      model: meta?.model || null,
      targetRepo: meta?.targetRepo || summary.runStart?.details?.targetRepo || null,
      baseCommitSha: meta?.baseCommitSha || summary.runStart?.details?.baseCommitSha || null,
      dryRun: Boolean(summary.runStart?.details?.dryRun),
      resume: Boolean(summary.runStart?.details?.resume),
      counts: meta?.summary || summary.counts,
      runTokens: summary.runTokens,
      discoveredTasks: summary.discoveredTasks
    });
  }

  traces.sort((a, b) => String(b.startedAt || b.runId).localeCompare(String(a.startedAt || a.runId)));
  return sanitizeForResponse(traces);
}

export async function loadTrace({ stateDir, runId }) {
  const cleanId = String(runId || "").trim();
  if (!cleanId || !RUN_ID_REGEX.test(cleanId) || cleanId.includes("..")) {
    const err = new Error(`Invalid runId: "${cleanId}"`);
    err.statusCode = 400;
    throw err;
  }

  const resolvedDir = path.resolve(stateDir);
  const tracePath = path.resolve(resolvedDir, `${cleanId}.jsonl`);
  if (!isPathInsideRoot(resolvedDir, tracePath)) {
    const err = new Error("Trace path escapes stateDir");
    err.statusCode = 400;
    throw err;
  }

  const raw = await readTextSafe(tracePath);
  if (raw === null) {
    const err = new Error(`Trace not found for runId "${cleanId}"`);
    err.statusCode = 404;
    throw err;
  }

  const checkpoint = await readJsonSafe(path.join(resolvedDir, "checkpoint.json"));
  const meta =
    (Array.isArray(checkpoint?.runs) ? checkpoint.runs : []).find((r) => r.runId === cleanId) || null;
  const events = parseJsonlSafe(raw);
  const summary = summarizeTraceEvents(events);

  return sanitizeForResponse({
    runId: cleanId,
    meta,
    counts: meta?.summary || summary.counts,
    runTokens: summary.runTokens,
    scannerStatus: summary.scannerStatus,
    discoveredTasks: summary.discoveredTasks,
    tasks: summary.tasks,
    events
  });
}

function parseReportTokenValue(markdown, label) {
  if (!markdown) return null;
  const escaped = label.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const match = markdown.match(new RegExp(`\\*\\*${escaped}:\\*\\*\\s*(\\d+)`));
  return match ? Number.parseInt(match[1], 10) : null;
}

export async function loadOverview({ stateDir, reportPath }) {
  const resolvedState = path.resolve(stateDir);
  const checkpoint = await readJsonSafe(path.join(resolvedState, "checkpoint.json"));
  const morningReport = await readTextSafe(path.resolve(reportPath));
  const traces = await listTraces({ stateDir: resolvedState });

  const hasRuns = Boolean(checkpoint && Array.isArray(checkpoint.runs) && checkpoint.runs.length > 0) || traces.length > 0;
  const hasReport = morningReport !== null;

  const runs = Array.isArray(checkpoint?.runs) ? checkpoint.runs : [];
  const latestRun = runs.length > 0 ? runs[runs.length - 1] : null;
  const latestTraceSummary =
    (latestRun ? traces.find((t) => t.runId === latestRun.runId) : null) || traces[0] || null;

  let latestTraceDetail = null;
  if (latestTraceSummary) {
    try {
      latestTraceDetail = await loadTrace({ stateDir: resolvedState, runId: latestTraceSummary.runId });
    } catch {
      latestTraceDetail = null;
    }
  }

  const tasksObj = checkpoint?.tasks && typeof checkpoint.tasks === "object" ? checkpoint.tasks : {};
  const allTasks = Object.values(tasksObj);

  const kpis = latestRun?.summary || latestTraceSummary?.counts || {
    passed: 0,
    rolled_back: 0,
    escalated: 0,
    skipped: 0
  };

  const runTokens = latestTraceDetail?.runTokens || {
    input: 0,
    output: 0,
    total: parseReportTokenValue(morningReport, "Run Total Tokens") ?? 0
  };

  const matchingTargetTasks = latestRun?.targetRepo
    ? allTasks.filter((t) => {
        const prefix = `${path.basename(latestRun.targetRepo).toLowerCase()}::`;
        return String(t.idempotencyKey || "").toLowerCase().startsWith(prefix);
      })
    : allTasks;

  const cumulativeFromCheckpoint = matchingTargetTasks.reduce(
    (acc, t) => addTokens(acc, t.tokens),
    { input: 0, output: 0, total: 0 }
  );

  const allTimeCumulative = allTasks.reduce(
    (acc, t) => addTokens(acc, t.tokens),
    { input: 0, output: 0, total: 0 }
  );

  const reportRunIdMatch = morningReport?.match(/\*\*Run ID:\*\*\s*`([^`]+)`/);
  const reportMatchesLatest = Boolean(latestRun && reportRunIdMatch && reportRunIdMatch[1] === latestRun.runId);
  const reportCumulativeTotal = reportMatchesLatest
    ? parseReportTokenValue(morningReport, "Cumulative Total Tokens")
    : null;

  const cumulativeTokens =
    reportCumulativeTotal !== null && reportCumulativeTotal !== cumulativeFromCheckpoint.total
      ? { input: cumulativeFromCheckpoint.input, output: cumulativeFromCheckpoint.output, total: reportCumulativeTotal }
      : cumulativeFromCheckpoint;

  const humanReview = [];
  for (const task of matchingTargetTasks) {
    if (task.state === "passed" && task.branchName) {
      humanReview.push({
        kind: "ready_branch",
        state: task.state,
        taskId: task.taskId,
        title: task.title,
        branchName: task.branchName,
        reason: "Verified on isolated branch; never auto-merged to main"
      });
    } else if (task.state === "escalated" || task.state === "rolled_back") {
      humanReview.push({
        kind: "needs_attention",
        state: task.state,
        taskId: task.taskId,
        title: task.title,
        branchName: null,
        reason: task.lastError || `Task ended in ${task.state}`
      });
    }
  }

  return sanitizeForResponse({
    hasRuns,
    hasReport,
    updatedAt: checkpoint?.updatedAt || null,
    latestRun: latestRun
      ? {
          ...latestRun,
          dryRun: Boolean(latestTraceSummary?.dryRun),
          resume: Boolean(latestTraceSummary?.resume)
        }
      : latestTraceSummary,
    totalRuns: runs.length || traces.length,
    totalTrackedTasks: allTasks.length,
    kpis: {
      passed: Number(kpis.passed || 0),
      rolled_back: Number(kpis.rolled_back || 0),
      escalated: Number(kpis.escalated || 0),
      skipped: Number(kpis.skipped || 0)
    },
    runTokens,
    cumulativeTokens,
    allTimeCumulativeTokens: allTimeCumulative,
    scannerStatus: latestTraceDetail?.scannerStatus || null,
    humanReview,
    morningReport
  });
}

function buildRunHonestyNotes(run) {
  const records = Array.isArray(run?.records) ? run.records : [];
  const maxObservedAttempts = records.reduce((max, r) => Math.max(max, Number(r.attempts || 0)), 0);
  const retryTriggered = records.some((r) => Number(r.attempts || 0) > 1);
  const hiddenMismatches = records
    .filter((r) => r.expectedOutcome === "pass" && r.visiblePassed && !r.hiddenPassed)
    .map((r) => r.id);
  return {
    maxObservedAttempts,
    retryTriggered,
    hiddenMismatches
  };
}

export async function loadEvals({ evalResultsDir, tasksPath }) {
  const resolvedDir = path.resolve(evalResultsDir);
  const catalog = await readJsonSafe(path.resolve(tasksPath));
  const taskCatalog = Array.isArray(catalog?.tasks) ? catalog.tasks : [];

  let entries = [];
  try {
    entries = await fs.promises.readdir(resolvedDir, { withFileTypes: true });
  } catch (err) {
    if (err?.code !== "ENOENT") {
      throw err;
    }
  }

  const liveResults = [];
  const mockResults = [];

  for (const entry of entries) {
    if (!entry.isFile() || !entry.name.endsWith(".json")) continue;
    if (entry.name.startsWith("tmp-")) continue;

    const fullPath = path.join(resolvedDir, entry.name);
    if (!isPathInsideRoot(resolvedDir, fullPath)) continue;

    const parsed = await readJsonSafe(fullPath);
    if (!parsed || !Array.isArray(parsed.runs)) continue;

    const enrichedRuns = parsed.runs.map((run) => ({
      ...run,
      honesty: buildRunHonestyNotes(run)
    }));

    const item = {
      file: entry.name,
      label: parsed.label || entry.name.replace(/\.json$/, ""),
      generatedAt: parsed.generatedAt || null,
      harnessMode: parsed.harnessMode || "unknown",
      runs: enrichedRuns
    };

    const isMock =
      String(parsed.harnessMode || "").toLowerCase().includes("mock") ||
      enrichedRuns.every((r) => r.config?.worker === "mock");

    if (isMock) {
      mockResults.push(item);
    } else {
      liveResults.push(item);
    }
  }

  liveResults.sort((a, b) => String(b.generatedAt || "").localeCompare(String(a.generatedAt || "")));
  mockResults.sort((a, b) => String(a.label).localeCompare(String(b.label)));

  return sanitizeForResponse({
    catalog: {
      name: catalog?.name || "night-shift-eval",
      description: catalog?.description || "",
      totalTasks: taskCatalog.length,
      tasks: taskCatalog
    },
    liveResults,
    mockResults,
    totalResultFiles: liveResults.length + mockResults.length
  });
}

async function detectBaseBranch(repoPath) {
  for (const candidate of ["main", "master"]) {
    const check = await runGit(["show-ref", "--verify", "--quiet", `refs/heads/${candidate}`], {
      cwd: repoPath
    });
    if (check.code === 0) {
      return candidate;
    }
  }
  const current = await runGit(["rev-parse", "--abbrev-ref", "HEAD"], { cwd: repoPath });
  return current.code === 0 && current.stdout.trim() !== "HEAD" ? current.stdout.trim() : "main";
}

export async function listTargetBranches({ targetRepo }) {
  if (!targetRepo) {
    return { configured: false, reason: "No target repository configured", targetRepo: null, baseBranch: null, branches: [] };
  }

  const repoPath = path.resolve(targetRepo);
  try {
    await fs.promises.access(repoPath, fs.constants.R_OK);
  } catch {
    return {
      configured: false,
      reason: `Target repository not found: ${repoPath}`,
      targetRepo: repoPath,
      baseBranch: null,
      branches: []
    };
  }

  const inside = await runGit(["rev-parse", "--is-inside-work-tree"], { cwd: repoPath }).catch(() => null);
  if (!inside || inside.code !== 0 || inside.stdout.trim() !== "true") {
    return {
      configured: false,
      reason: `Target path is not a git repository: ${repoPath}`,
      targetRepo: repoPath,
      baseBranch: null,
      branches: []
    };
  }

  const baseBranch = await detectBaseBranch(repoPath);
  const refsRes = await runGit(
    [
      "-c",
      "core.quotepath=false",
      "for-each-ref",
      "--sort=-committerdate",
      "--format=%(refname:short)\t%(objectname:short)\t%(committerdate:iso8601)\t%(subject)",
      "refs/heads/nightshift/"
    ],
    { cwd: repoPath }
  );

  const branches = [];
  if (refsRes.code === 0) {
    for (const line of refsRes.stdout.split(/\r?\n/)) {
      if (!line.trim()) continue;
      const [name, shortSha, committedAt, ...subjectParts] = line.split("\t");
      if (!BRANCH_REGEX.test(name)) continue;
      branches.push({
        name,
        shortSha: shortSha || "",
        committedAt: committedAt || "",
        subject: subjectParts.join("\t").trim()
      });
    }
  }

  return sanitizeForResponse({
    configured: true,
    targetRepo: repoPath,
    baseBranch,
    branches
  });
}

export async function loadBranchDiff({ targetRepo, branch }) {
  const cleanBranch = String(branch || "").trim();
  if (
    !cleanBranch ||
    cleanBranch.startsWith("-") ||
    cleanBranch.includes("..") ||
    !BRANCH_REGEX.test(cleanBranch)
  ) {
    const err = new Error(`Invalid branch name: "${cleanBranch}". Only nightshift/* branches are allowed.`);
    err.statusCode = 400;
    throw err;
  }

  const listing = await listTargetBranches({ targetRepo });
  if (!listing.configured) {
    const err = new Error(listing.reason || "Target repository not configured");
    err.statusCode = 404;
    throw err;
  }

  const exists = listing.branches.some((b) => b.name === cleanBranch);
  if (!exists) {
    const err = new Error(`Branch not found in target repo: "${cleanBranch}"`);
    err.statusCode = 404;
    throw err;
  }

  const repoPath = listing.targetRepo;
  const baseBranch = listing.baseBranch;
  const range = `${baseBranch}...${cleanBranch}`;

  const [statRes, numstatRes, countRes, diffRes] = await Promise.all([
    runGit(["-c", "core.quotepath=false", "diff", "--stat", range], { cwd: repoPath }),
    runGit(["-c", "core.quotepath=false", "diff", "--numstat", range], { cwd: repoPath }),
    runGit(["rev-list", "--count", `${baseBranch}..${cleanBranch}`], { cwd: repoPath }),
    runGit(["-c", "core.quotepath=false", "diff", range], { cwd: repoPath })
  ]);

  const files = [];
  for (const line of numstatRes.stdout.split(/\r?\n/)) {
    if (!line.trim()) continue;
    const parts = line.split("\t");
    if (parts.length < 3) continue;
    const [addedRaw, deletedRaw, ...pathParts] = parts;
    files.push({
      path: pathParts.join("\t"),
      added: addedRaw === "-" ? 0 : Number.parseInt(addedRaw, 10) || 0,
      deleted: deletedRaw === "-" ? 0 : Number.parseInt(deletedRaw, 10) || 0,
      isBinary: addedRaw === "-" || deletedRaw === "-"
    });
  }

  let diffText = diffRes.stdout || "";
  let truncated = false;
  if (Buffer.byteLength(diffText, "utf8") > MAX_DIFF_BYTES) {
    diffText = diffText.slice(0, MAX_DIFF_BYTES) + "\n\n... [diff truncated at 200 KB]\n";
    truncated = true;
  }

  return sanitizeForResponse({
    branch: cleanBranch,
    baseBranch,
    stat: statRes.stdout.trim(),
    files,
    commitCount: Number.parseInt(countRes.stdout.trim(), 10) || 0,
    diffText,
    truncated
  });
}
