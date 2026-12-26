import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { runGit } from "./worktree.js";

export function normalizeErrorSignature(input) {
  const raw =
    typeof input === "string"
      ? input
      : [
          ...(input?.policyViolations || []),
          input?.reason || "",
          input?.outputTail || ""
        ]
          .filter(Boolean)
          .join("\n");

  const normalized = String(raw || "")
    .replace(/\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z/g, "<TS>")
    .replace(/\b0x[0-9a-f]+\b/gi, "<HEX>")
    .replace(/[A-Za-z]:\\[^\s:'"]+/g, "<WIN_PATH>")
    .replace(/file:\/\/\/[^\s)]+/g, "<FILE_URL>")
    .replace(/:\d+:\d+/g, ":<LINE>:<COL>")
    .replace(/\(\d+(?:\.\d+)?ms\)/g, "(<MS>)")
    .replace(/\s+/g, " ")
    .trim()
    .toLowerCase();

  if (!normalized) {
    return "";
  }
  return createHash("sha256").update(normalized, "utf8").digest("hex").slice(0, 16);
}

export function hashDiffText(text) {
  return createHash("sha256").update(String(text || ""), "utf8").digest("hex").slice(0, 16);
}

export async function computeWorktreeDiffHash(worktreePath) {
  const statusRes = await runGit(["-c", "core.quotepath=false", "status", "--porcelain", "-uall"], {
    cwd: worktreePath
  });
  const diffRes = await runGit(["-c", "core.quotepath=false", "diff", "HEAD"], {
    cwd: worktreePath
  });

  const untrackedParts = [];
  for (const line of statusRes.stdout.split(/\r?\n/)) {
    if (!line.startsWith("?? ")) continue;
    const rel = line.slice(3).trim();
    const full = path.resolve(worktreePath, rel);
    try {
      const content = await fs.promises.readFile(full, "utf8");
      untrackedParts.push(`?? ${rel}\n${content}`);
    } catch {
      untrackedParts.push(`?? ${rel}`);
    }
  }

  return hashDiffText(
    `${statusRes.stdout}\n---\n${diffRes.stdout}\n---\n${untrackedParts.join("\n")}`
  );
}

export class CycleDetector {
  constructor({ maxRepeats = 2, maxTokens = 50_000, maxAttempts = 3 } = {}) {
    this.maxRepeats = Math.max(2, Number(maxRepeats) || 2);
    this.maxTokens = Math.max(1, Number(maxTokens) || 50_000);
    this.maxAttempts = Math.max(1, Number(maxAttempts) || 3);
    this.tasks = new Map();
  }

  _getState(taskId) {
    if (!this.tasks.has(taskId)) {
      this.tasks.set(taskId, {
        attempts: 0,
        totalTokens: 0,
        errorCounts: new Map(),
        lastDiffHash: null
      });
    }
    return this.tasks.get(taskId);
  }

  recordAttempt({ taskId, errorSignature = "", diffHash = "", tokens = 0 }) {
    const state = this._getState(taskId);
    state.attempts += 1;
    state.totalTokens += Number(tokens || 0);

    if (errorSignature) {
      const prevCount = state.errorCounts.get(errorSignature) || 0;
      const nextCount = prevCount + 1;
      state.errorCounts.set(errorSignature, nextCount);
      if (nextCount >= this.maxRepeats) {
        return {
          stop: true,
          code: "repeated_error",
          reason: `Cycle detected: error signature ${errorSignature} repeated ${nextCount} times`
        };
      }
    }

    if (state.attempts >= 2 && diffHash && state.lastDiffHash === diffHash) {
      return {
        stop: true,
        code: "identical_diff",
        reason: `Cycle detected: worker produced identical/no-op diff (${diffHash}) after feedback`
      };
    }
    state.lastDiffHash = diffHash || state.lastDiffHash;

    if (state.totalTokens > this.maxTokens) {
      return {
        stop: true,
        code: "token_budget_exceeded",
        reason: `Budget exceeded: task consumed ${state.totalTokens} tokens (max ${this.maxTokens})`
      };
    }

    if (state.attempts > this.maxAttempts) {
      return {
        stop: true,
        code: "attempt_limit_exceeded",
        reason: `Attempt limit exceeded (${state.attempts} > ${this.maxAttempts})`
      };
    }

    return { stop: false, code: null, reason: "" };
  }
}
