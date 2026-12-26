import { spawn } from "node:child_process";
import { createWorkerResult } from "../contracts.js";
import { sanitizeUntrustedText } from "../engine/prompt-guard.js";
import { WorkerAdapter } from "./worker-adapter.js";

/**
 * Built-in headless CLI presets.
 * NOTE: Verify the installed CLI's `--help` flags on your machine before running a live preset,
 * or override flags via CLI_WORKER_BIN and CLI_WORKER_ARGS.
 */
export const CLI_PRESETS = Object.freeze({
  codex: {
    bin: "codex",
    buildArgs: (prompt) => ["exec", prompt]
  },
  claude: {
    bin: "claude",
    buildArgs: (prompt) => ["-p", prompt, "--output-format", "json"]
  },
  opencode: {
    bin: "opencode",
    buildArgs: (prompt) => ["run", prompt]
  },
  copilot: {
    bin: "copilot",
    buildArgs: (prompt) => ["-p", prompt]
  },
  custom: {
    bin: null,
    buildArgs: (prompt, extraArgs = []) => {
      let replaced = false;
      const built = extraArgs.map((arg) => {
        if (arg.includes("{{prompt}}")) {
          replaced = true;
          return arg.replaceAll("{{prompt}}", prompt);
        }
        return arg;
      });
      if (!replaced) {
        built.push(prompt);
      }
      return built;
    }
  }
});

export function splitArgsString(raw) {
  if (!raw || !String(raw).trim()) return [];
  const tokens = [];
  let current = "";
  let quote = null;
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i];
    if (quote) {
      if (ch === quote) {
        quote = null;
      } else {
        current += ch;
      }
    } else if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (/\s/.test(ch)) {
      if (current) {
        tokens.push(current);
        current = "";
      }
    } else {
      current += ch;
    }
  }
  if (current) tokens.push(current);
  return tokens;
}

function buildCliPrompt({ task, attempt, feedback }) {
  const safeDesc = task.description
    ? sanitizeUntrustedText(task.description, { maxChars: 2000 })
    : "N/A";
  const parts = [
    `Fix the root cause for task: ${task.title}`,
    `Target file(s): ${(task.targetFiles || []).join(", ") || task.targetFile || "infer from test"}`,
    `Test file: ${task.testFile || "N/A"}`,
    `Description:\n${safeDesc}`,
    "RULES: Never modify test files, .env*, lockfiles, .github/, runs/, or reports/. Make minimal changes."
  ];
  if (task.failureOutput) {
    parts.push(`Failure trace:\n${task.failureOutput.slice(0, 3000)}`);
  }
  if (attempt > 1 && feedback) {
    parts.push(
      `Previous attempt #${attempt - 1} failed.`,
      `Policy violations: ${(feedback.policyViolations || []).join("; ") || "none"}`,
      `Verification output:\n${feedback.outputTail || feedback.reason || ""}`
    );
  }
  return parts.join("\n\n");
}

function tryParseJsonOutput(stdout) {
  const trimmed = String(stdout || "").trim();
  if (!trimmed) return null;
  try {
    return JSON.parse(trimmed);
  } catch {
    // Try last JSON line for NDJSON / mixed logs
    const lines = trimmed.split(/\r?\n/).reverse();
    for (const line of lines) {
      const candidate = line.trim();
      if (candidate.startsWith("{") && candidate.endsWith("}")) {
        try {
          return JSON.parse(candidate);
        } catch {
          // keep scanning
        }
      }
    }
    return null;
  }
}

export class CliWorker extends WorkerAdapter {
  constructor({
    preset = process.env.CLI_WORKER_PRESET || "custom",
    bin = process.env.CLI_WORKER_BIN || "",
    args = process.env.CLI_WORKER_ARGS || "",
    timeoutMs = 120_000
  } = {}) {
    super();
    this.presetName = String(preset || "custom").toLowerCase();
    this.bin = bin;
    this.extraArgs = Array.isArray(args) ? args : splitArgsString(args);
    this.timeoutMs = timeoutMs;
  }

  resolveCommand(prompt) {
    const presetSpec = CLI_PRESETS[this.presetName] || CLI_PRESETS.custom;
    const resolvedBin = this.bin || presetSpec.bin;
    if (!resolvedBin) {
      throw new Error(
        `CliWorker requires CLI_WORKER_BIN when using preset "${this.presetName}"`
      );
    }
    const resolvedArgs =
      this.presetName === "custom"
        ? CLI_PRESETS.custom.buildArgs(prompt, this.extraArgs)
        : this.extraArgs.length > 0
          ? [...this.extraArgs, prompt]
          : presetSpec.buildArgs(prompt);
    return { bin: resolvedBin, args: resolvedArgs };
  }

  async executeTask({ worktreePath, task, attempt = 1, feedback = null, budget = {} }) {
    const started = Date.now();
    const prompt = buildCliPrompt({ task, attempt, feedback });

    let command;
    try {
      command = this.resolveCommand(prompt);
    } catch (err) {
      return createWorkerResult({
        ok: false,
        abstained: true,
        reason: err.message,
        model: `cli:${this.presetName}`,
        latencyMs: Date.now() - started
      });
    }

    const effectiveTimeout = Number(budget?.timeoutMs || this.timeoutMs || 120_000);

    return new Promise((resolve) => {
      const child = spawn(command.bin, command.args, {
        cwd: worktreePath,
        shell: false,
        windowsHide: true,
        stdio: ["ignore", "pipe", "pipe"]
      });

      let stdout = "";
      let stderr = "";
      let timedOut = false;
      let settled = false;

      const timer =
        effectiveTimeout > 0
          ? setTimeout(() => {
              if (!settled) {
                timedOut = true;
                child.kill("SIGKILL");
              }
            }, effectiveTimeout)
          : null;

      child.stdout.on("data", (chunk) => {
        stdout += chunk.toString("utf8");
        if (stdout.length > 128_000) stdout = stdout.slice(-64_000);
      });
      child.stderr.on("data", (chunk) => {
        stderr += chunk.toString("utf8");
        if (stderr.length > 64_000) stderr = stderr.slice(-32_000);
      });

      child.on("error", (err) => {
        if (!settled) {
          settled = true;
          if (timer) clearTimeout(timer);
          resolve(
            createWorkerResult({
              ok: false,
              abstained: false,
              reason: `CLI spawn error (${command.bin}): ${err.message}`,
              model: `cli:${this.presetName}`,
              latencyMs: Date.now() - started
            })
          );
        }
      });

      child.on("close", (code) => {
        if (!settled) {
          settled = true;
          if (timer) clearTimeout(timer);
          const latencyMs = Date.now() - started;

          if (timedOut) {
            resolve(
              createWorkerResult({
                ok: false,
                abstained: false,
                reason: `CLI worker timed out after ${effectiveTimeout}ms`,
                model: `cli:${this.presetName}`,
                latencyMs
              })
            );
            return;
          }

          const parsed = tryParseJsonOutput(stdout);
          if (code !== 0) {
            resolve(
              createWorkerResult({
                ok: false,
                abstained: Boolean(parsed?.abstain),
                reason:
                  parsed?.reason ||
                  stderr.trim().slice(-500) ||
                  stdout.trim().slice(-500) ||
                  `CLI worker exited with code ${code}`,
                tokens: parsed?.tokens || undefined,
                model: `cli:${this.presetName}`,
                latencyMs
              })
            );
            return;
          }

          if (parsed?.abstain) {
            resolve(
              createWorkerResult({
                ok: false,
                abstained: true,
                reason: parsed.reason || "CLI worker abstained",
                summary: parsed.summary || "",
                tokens: parsed.tokens || undefined,
                model: `cli:${this.presetName}`,
                latencyMs
              })
            );
            return;
          }

          resolve(
            createWorkerResult({
              ok: true,
              abstained: false,
              summary:
                parsed?.summary ||
                parsed?.result ||
                stdout.trim().slice(0, 300) ||
                `CLI worker (${this.presetName}) completed`,
              changedFiles: Array.isArray(parsed?.changedFiles) ? parsed.changedFiles : [],
              tokens: parsed?.tokens || undefined,
              model: `cli:${this.presetName}`,
              latencyMs
            })
          );
        }
      });
    });
  }
}
