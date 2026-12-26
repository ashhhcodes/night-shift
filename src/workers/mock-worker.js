import fs from "node:fs";
import path from "node:path";
import { createWorkerResult } from "../contracts.js";
import { isPathInsideRoot, normalizeRepoRelPath } from "../engine/verifier.js";
import { WorkerAdapter } from "./worker-adapter.js";

const FIXES = {
  "src/math.js": `export function paginate(items, page = 1, pageSize = 10) {
  if (!Array.isArray(items)) {
    throw new TypeError("items must be an array");
  }
  const safePage = Math.max(1, Math.floor(page));
  const safePageSize = Math.max(1, Math.floor(pageSize));
  const start = (safePage - 1) * safePageSize;
  return items.slice(start, start + safePageSize);
}
`,
  "src/user.js": `export function formatDisplayName(user) {
  if (!user || typeof user !== "object") {
    return "Anonymous";
  }
  const first = typeof user.firstName === "string" ? user.firstName.trim() : "";
  const last = typeof user.lastName === "string" ? user.lastName.trim() : "";
  const full = [first, last].filter(Boolean).join(" ");
  return full || "Anonymous";
}
`,
  "src/stats.js": `export function sortScoresDescending(scores) {
  if (!Array.isArray(scores)) {
    throw new TypeError("scores must be an array");
  }
  return [...scores].sort((a, b) => Number(b) - Number(a));
}
`
};

export class MockWorker extends WorkerAdapter {
  constructor({ delayMs = 0 } = {}) {
    super();
    this.delayMs = delayMs;
  }

  async executeTask({ worktreePath, task }) {
    const started = Date.now();
    if (this.delayMs > 0) {
      await new Promise((resolve) => setTimeout(resolve, this.delayMs));
    }

    const targetRel = normalizeRepoRelPath(task.targetFile || task.targetFiles?.[0] || "");
    const fixedContent = FIXES[targetRel];
    if (!fixedContent) {
      return createWorkerResult({
        ok: false,
        abstained: true,
        reason: `MockWorker has no deterministic fix registered for "${targetRel || task.title}"`,
        model: "mock-deterministic",
        latencyMs: Date.now() - started
      });
    }

    const fullPath = path.resolve(worktreePath, targetRel);
    if (!isPathInsideRoot(worktreePath, fullPath)) {
      return createWorkerResult({
        ok: false,
        abstained: false,
        reason: `Refusing out-of-root target path: ${targetRel}`,
        model: "mock-deterministic",
        latencyMs: Date.now() - started
      });
    }

    await fs.promises.writeFile(fullPath, fixedContent, "utf8");

    return createWorkerResult({
      ok: true,
      abstained: false,
      summary: `Applied deterministic fix to ${targetRel}`,
      changedFiles: [targetRel],
      tokens: { input: 100, output: 50, total: 150 },
      model: "mock-deterministic",
      latencyMs: Date.now() - started
    });
  }
}
