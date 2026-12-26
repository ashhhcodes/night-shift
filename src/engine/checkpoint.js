import fs from "node:fs";
import path from "node:path";
import { randomBytes } from "node:crypto";
import { TaskState, createRunEvent } from "../contracts.js";

const SCHEMA_VERSION = 1;
const RETRYABLE_FS_CODES = new Set(["EPERM", "EBUSY", "EACCES"]);

function sleepMsSync(ms) {
  const buf = new SharedArrayBuffer(4);
  const view = new Int32Array(buf);
  Atomics.wait(view, 0, 0, ms);
}

function sleepMs(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export async function writeFileAtomic(filePath, content) {
  const dir = path.dirname(filePath);
  await fs.promises.mkdir(dir, { recursive: true });
  const tempPath = path.join(
    dir,
    `${path.basename(filePath)}.tmp.${process.pid}.${randomBytes(6).toString("hex")}`
  );
  const handle = await fs.promises.open(tempPath, "w", 0o600);
  try {
    await handle.writeFile(content, "utf8");
    await handle.sync();
  } finally {
    await handle.close();
  }

  let lastError;
  for (let attempt = 0; attempt < 6; attempt++) {
    try {
      await fs.promises.rename(tempPath, filePath);
      return;
    } catch (err) {
      lastError = err;
      if (!RETRYABLE_FS_CODES.has(err?.code) || attempt === 5) {
        break;
      }
      await sleepMs(15 * (attempt + 1));
    }
  }
  await fs.promises.rm(tempPath, { force: true }).catch(() => {});
  throw lastError;
}

export function writeFileAtomicSync(filePath, content) {
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true });
  const tempPath = path.join(
    dir,
    `${path.basename(filePath)}.tmp.${process.pid}.${randomBytes(6).toString("hex")}`
  );
  const fd = fs.openSync(tempPath, "w", 0o600);
  try {
    fs.writeFileSync(fd, content, "utf8");
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }

  let lastError;
  for (let attempt = 0; attempt < 6; attempt++) {
    try {
      fs.renameSync(tempPath, filePath);
      return;
    } catch (err) {
      lastError = err;
      if (!RETRYABLE_FS_CODES.has(err?.code) || attempt === 5) {
        break;
      }
      sleepMsSync(15 * (attempt + 1));
    }
  }
  try {
    fs.rmSync(tempPath, { force: true });
  } catch {
    // ignore cleanup errors
  }
  throw lastError;
}

function createEmptyState() {
  return {
    schemaVersion: SCHEMA_VERSION,
    updatedAt: new Date().toISOString(),
    runs: [],
    tasks: {}
  };
}

export class CheckpointStore {
  constructor(stateDir = path.resolve("runs")) {
    this.stateDir = path.resolve(stateDir);
    this.checkpointPath = path.join(this.stateDir, "checkpoint.json");
    this.state = createEmptyState();
  }

  async load() {
    try {
      const raw = await fs.promises.readFile(this.checkpointPath, "utf8");
      const parsed = JSON.parse(raw);
      if (!parsed || typeof parsed !== "object" || parsed.schemaVersion !== SCHEMA_VERSION) {
        throw new Error(`Unsupported checkpoint schema version: ${parsed?.schemaVersion}`);
      }
      this.state = {
        schemaVersion: SCHEMA_VERSION,
        updatedAt: parsed.updatedAt || new Date().toISOString(),
        runs: Array.isArray(parsed.runs) ? parsed.runs : [],
        tasks: parsed.tasks && typeof parsed.tasks === "object" ? parsed.tasks : {}
      };
    } catch (err) {
      if (err?.code === "ENOENT") {
        this.state = createEmptyState();
      } else {
        throw err;
      }
    }
    return this.state;
  }

  async save() {
    this.state.updatedAt = new Date().toISOString();
    const payload = `${JSON.stringify(this.state, null, 2)}\n`;
    await writeFileAtomic(this.checkpointPath, payload);
  }

  saveSync() {
    this.state.updatedAt = new Date().toISOString();
    const payload = `${JSON.stringify(this.state, null, 2)}\n`;
    writeFileAtomicSync(this.checkpointPath, payload);
  }

  startRun({ runId, targetRepo, baseCommitSha, worker, model = null }) {
    const record = {
      runId,
      targetRepo,
      baseCommitSha,
      worker,
      model,
      startedAt: new Date().toISOString(),
      finishedAt: null,
      status: "running"
    };
    this.state.runs.push(record);
    return record;
  }

  finishRun(runId, { status = "completed", summary = {} } = {}) {
    const run = this.state.runs.find((r) => r.runId === runId);
    if (run) {
      run.finishedAt = new Date().toISOString();
      run.status = status;
      run.summary = summary;
    }
  }

  getTaskRecord(idempotencyKey) {
    return this.state.tasks[idempotencyKey] || null;
  }

  isTaskPassed(idempotencyKey) {
    return this.state.tasks[idempotencyKey]?.state === TaskState.PASSED;
  }

  upsertTaskRecord(idempotencyKey, patch) {
    const prev = this.state.tasks[idempotencyKey] || {
      idempotencyKey,
      attempts: 0,
      state: TaskState.PENDING,
      branchName: null,
      worktreePath: null,
      createdAt: new Date().toISOString()
    };
    const next = {
      ...prev,
      ...patch,
      idempotencyKey,
      updatedAt: new Date().toISOString()
    };
    this.state.tasks[idempotencyKey] = next;
    return next;
  }

  /**
   * Resets tasks left in transient in-flight states after an abrupt crash so --resume
   * can safely re-isolate them, while never touching passed tasks.
   */
  recoverInterruptedTasks() {
    const transient = new Set([TaskState.ISOLATED, TaskState.PATCHING, TaskState.VERIFYING]);
    const recovered = [];
    for (const [key, record] of Object.entries(this.state.tasks)) {
      if (transient.has(record.state)) {
        this.state.tasks[key] = {
          ...record,
          state: TaskState.PENDING,
          worktreePath: null,
          interruptedFromState: record.state,
          updatedAt: new Date().toISOString()
        };
        recovered.push(this.state.tasks[key]);
      }
    }
    return recovered;
  }

  createTraceWriter(runId) {
    const tracePath = path.join(this.stateDir, `${runId}.jsonl`);
    return {
      path: tracePath,
      async append(eventInput) {
        const event = eventInput?.eventId ? eventInput : createRunEvent({ runId, ...eventInput });
        await fs.promises.mkdir(path.dirname(tracePath), { recursive: true });
        const handle = await fs.promises.open(tracePath, "a");
        try {
          await handle.writeFile(`${JSON.stringify(event)}\n`, "utf8");
          await handle.sync();
        } finally {
          await handle.close();
        }
        return event;
      }
    };
  }
}
