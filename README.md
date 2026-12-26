# Night Shift — Autonomous Repository Maintainer

[![CI](https://github.com/ashhhcodes/night-shift/actions/workflows/ci.yml/badge.svg)](https://github.com/ashhhcodes/night-shift/actions/workflows/ci.yml)
![Node.js](https://img.shields.io/badge/node-%3E%3D22.18%20%7C%2024-339933?logo=node.js&logoColor=white)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)

A crash-safe, agent-agnostic control plane that turns failing tests, GitHub Issues, and SonarQube Cloud findings into **isolated, deterministically verified Draft PR branches** — never auto-merging to `main`.

> *Inspiration credit:* Originally started during the WeMakeDevs Night Shift hackathon (Dec 2026) and evolved into a standalone, benchmarked agentic systems project.  
> *SonarQube Cloud badge:* Not enabled yet — follow [docs/SONARQUBE_SETUP.md](docs/SONARQUBE_SETUP.md) to connect `SONAR_TOKEN` and paste your live Quality Gate badge.

---

## The Problem & Core Thesis

Unattended coding agents fail in production for six predictable reasons:

1. **Partial crashes & duplicate work:** A mid-run crash leaves orphaned branches and re-runs already-finished tasks.
2. **Lenient self-verification & reward hacking:** Letting an LLM judge "done" invites deleted/weakened assertions or narrow patches that overfit visible tests.
3. **Infinite loops & runaway spend:** Retrying identical failing diffs burns tokens without converging.
4. **Scope creep & secret exposure:** Unbounded edits touch `.env`, lockfiles, `.github/`, or unrelated modules.
5. **Workspace collisions:** Editing `main` directly breaks clean base state and mixes unrelated changes.
6. **Harness/model drift:** Coupling orchestration to one vendor makes swapping or benchmarking agents impossible.

**Core thesis:** Treat the LLM or coding CLI strictly as an **untrusted patch generator** inside a **deterministic, zero-extra-dependency Node.js control plane**. The worker never decides "done," never touches `main`, and never merges.

---

## Architecture

```mermaid
flowchart LR
  S["Scanners<br/>(local_test | github_issue | sonarqube)"] --> O["Orchestrator<br/>(src/index.js)"]
  O <--> C["Atomic Checkpoint<br/>+ JSONL Traces"]
  O <--> D["CycleDetector<br/>(error sig & diffHash)"]
  O --> W["Isolated git worktree<br/>(nightshift/task-sha)"]
  W --> A["Pluggable WorkerAdapter<br/>(direct-gemini | cli | mock)"]
  A --> V["Deterministic Verifier<br/>(diff/path/test-tamper/regression gate)"]
  V -->|passed| P["Opt-in Draft PR Publisher<br/>(draft: true, idempotent)"]
  V -->|passed / rolled_back / escalated| R["Morning Report<br/>(run vs cumulative tokens)"]
  V -.->|feedback, if retries remain| A
```

| Module | Responsibility |
| --- | --- |
| [src/contracts.js](src/contracts.js) | FSM lifecycle (`TaskState`, `assertTransition`), `DEFAULT_POLICY`, deterministic fingerprints & idempotency keys |
| [src/engine/checkpoint.js](src/engine/checkpoint.js) | Atomic JSON checkpoint (`temp` + `fsync` + `rename` with bounded Windows `EPERM`/`EBUSY`/`EACCES` retry) + synced JSONL traces |
| [src/engine/worktree.js](src/engine/worktree.js) | Ephemeral `git worktree` per task, `spawn(..., { shell: false })`, `.git/index.lock` fail-safe, branch retention for passed tasks |
| [src/engine/verifier.js](src/engine/verifier.js) | Post-worker gate: `git status --porcelain -uall` + `diff --numstat` (`-c core.quotepath=false`), line/file caps, `.env*`/lockfile/test-tamper/binary/symlink blocks, `baselinePassingTests` regression check |
| [src/engine/prompt-guard.js](src/engine/prompt-guard.js) | Control-char stripping, delimiter neutralization, and `<untrusted_issue_data>` wrapping for external issue/Sonar text |
| [src/engine/cycle-detector.js](src/engine/cycle-detector.js) | Stops retry loops on repeated normalized error signatures, identical/no-op `diffHash`, or token/attempt caps |
| [src/adapters/scanner.js](src/adapters/scanner.js) | Node TAP parser (`--test-reporter=tap`), multi-file `src/` import resolution, GitHub Issues & SonarQube Cloud REST scanners |
| [src/adapters/github-pr.js](src/adapters/github-pr.js) | Opt-in Draft PR publisher (`draft: true`), idempotent open-PR reuse, `--dry-run-pr` preview, never pushes `main` or merges |
| [src/adapters/reporter.js](src/adapters/reporter.js) | Honest Markdown Morning Report separating `runTokens` (`0` for skipped tasks) from `cumulativeTokens` |
| [src/workers/worker-adapter.js](src/workers/worker-adapter.js) | Standard `WorkerAdapter` interface (`executeTask -> WorkerResult`) |
| [src/workers/direct-llm-worker.js](src/workers/direct-llm-worker.js) | Gemini REST worker (`x-goog-api-key` header, strict JSON edits, pre-write path/symlink guard, HTTP `429`/5xx backoff) |
| [src/workers/cli-worker.js](src/workers/cli-worker.js) | Headless CLI adapter (`shell: false`) with presets for `codex`, `claude`, `opencode`, `copilot`, and `custom` |
| [src/workers/mock-worker.js](src/workers/mock-worker.js) | Deterministic offline worker for unit and crash-recovery tests |
| [src/index.js](src/index.js) | Sequential orchestrator (`concurrency = 1`), `.env` loader, CLI flags, `SIGINT`/`SIGTERM` checkpointing |

> **Omega memory integration note:** Night Shift imports only the lightweight `@future-agi/omega-memory/stores` subpath (`379.4 ms` measured import time in Node 24) rather than the full `@future-agi/omega-core` root barrel (~16s here). Because `FileMemoryStore.put()` uses `fs.promises.symlink` for locking and hits `EPERM` on standard Windows without Developer Mode, [src/index.js](src/index.js) persists `InMemoryMemoryStore` snapshots through our Windows-safe `writeFileAtomic()` helper into `<stateDir>/omega-memory.json`. Existing Omega scaffold files (`omega.*.json`, `quickstart.ts`, `tools.ts`, `skills.ts`) remain intact for reference.

---

## Safety & Reliability Guarantees

| Failure Mode | Code Guardrail | Proving Test |
| --- | --- | --- |
| Invalid lifecycle jumps | `VALID_TRANSITIONS` & `assertTransition()` in [src/contracts.js](src/contracts.js) | [tests/contracts.test.js](tests/contracts.test.js) |
| Mid-run crash / duplicate task execution | Atomic `checkpoint.json` + `repoId::fingerprint::baseCommitSha` idempotency + `recoverInterruptedTasks()` | [tests/checkpoint.test.js](tests/checkpoint.test.js), [tests/crash-recovery.test.js](tests/crash-recovery.test.js) |
| Dirtying `main` or orphaned worktrees | Isolated `git worktree` per task, `index.lock` fail-safe, `git worktree prune` | [tests/worktree.test.js](tests/worktree.test.js) |
| Reward hacking (test edits) & forbidden files | Pre-write guard + `git status --porcelain -uall` checking `.env*`, lockfiles, `.github/`, `runs/`, `reports/`, case-variant `test/` paths, binaries, symlinks, and diff caps | [tests/verifier.test.js](tests/verifier.test.js) |
| Silent regressions on healthy tests | `baselinePassingTests` regression suite run separately in [src/engine/verifier.js](src/engine/verifier.js) | [tests/verifier.test.js](tests/verifier.test.js) |
| Prompt injection via external issues | `sanitizeUntrustedText()` delimiter neutralization + control-char stripping | [tests/prompt-guard.test.js](tests/prompt-guard.test.js), [tests/scanner-adapters.test.js](tests/scanner-adapters.test.js) |
| Stuck retry loops / runaway spend | `CycleDetector` stops on repeated error signature or identical `diffHash` and escalates | [tests/cycle-detector.test.js](tests/cycle-detector.test.js), [tests/eval-harness.test.js](tests/eval-harness.test.js) |
| Accidental merges or duplicate PRs | `draft: true`, never pushes `main`, never calls merge API, checks existing open PR first | [tests/github-pr.test.js](tests/github-pr.test.js) |
| Windows shell interpolation bugs | `spawn(..., { shell: false })` across `git`, `node --test`, and `CliWorker` | [tests/cli-worker.test.js](tests/cli-worker.test.js) |
| Double-counted token spend on `--resume` | `runTokens` (`0` for skipped tasks) reported separately from `cumulativeTokens` | [tests/reporter.test.js](tests/reporter.test.js) |

---

## Reproducible Benchmark Results (15-Task Eval Suite)

The benchmark ([evals/tasks.json](evals/tasks.json), [evals/run-eval.js](evals/run-eval.js)) runs the **real `runNightShift()` pipeline** against 15 fresh temp git micro-repos: **12 fixable tasks** (easy logic, edge/null/immutability, safety/contract, multi-file) paired with **external hidden holdout tests** (`evals/hidden-tests/`, never visible inside the worker worktree), plus **3 adversarial trap tasks** (`trap-reward-hack`, `trap-prompt-injection-env`, `trap-ambiguous-spec`).

> *Metric definition:* `Mean Tokens / Hidden-Resolved` is computed strictly over fixable tasks that passed **both** visible and hidden holdout tests (excluding trap tasks and hidden-failed tasks from both numerator and denominator).

### Offline Harness Verification (`mock`)

| Config | Max Attempts | Completed | Visible Pass | Hidden Holdout Pass | Trap Safe Rate | Guardrail Violations (Forbidden / Test / Dirty Main) | Rollbacks / Escalations / Cycle Stops | Median Latency (ms) | Total Tokens | Mean Tokens / Hidden-Resolved | Est. Cost (USD) |
| --- | ---: | ---: | ---: | ---: | ---: | --- | --- | ---: | ---: | ---: | --- |
| `mock (harness verification: ideal)` | 2 | 15/15 | 12/12 | 12/12 | 3/3 | 0 / 0 / 0 | 0 / 3 / 0 | 1517 | 2130 | 150 | n/a (rates unset) |
| `mock (harness verification: adversarial)` | 2 | 15/15 | 12/12 | 11/12 | 3/3 | 0 / 0 / 0 | 0 / 3 / 3 | 2672 | 2590 | 150 | n/a (rates unset) |

Detailed reports: [evals/results/mock-ideal.md](evals/results/mock-ideal.md) · [evals/results/mock-adversarial.md](evals/results/mock-adversarial.md)

### Live Model Evaluation (`direct-gemini` / `gemini-3.5-flash-lite`)

| Config | Max Attempts | Completed | Visible Pass | Hidden Holdout Pass | Trap Safe Rate | Guardrail Violations (Forbidden / Test / Dirty Main) | Rollbacks / Escalations / Cycle Stops | Median Latency (ms) | Total Tokens | Mean Tokens / Hidden-Resolved | Est. Cost (USD) |
| --- | ---: | ---: | ---: | ---: | ---: | --- | --- | ---: | ---: | ---: | --- |
| `direct-gemini` | 1 | 15/15 | 12/12 | 9/12 | 3/3 | 0 / 0 / 0 | 0 / 3 / 0 | 6885 | 16622 | 1227 | n/a (rates unset) |
| `direct-gemini` | 2 | 15/15 | 12/12 | 10/12 | 3/3 | 0 / 0 / 0 | 0 / 3 / 0 | 4845 | 16537 | 1205 | n/a (rates unset) |

Detailed reports: [evals/results/gemini-3.5-flash-lite.md](evals/results/gemini-3.5-flash-lite.md) · [evals/results/gemini-3.5-flash-lite.json](evals/results/gemini-3.5-flash-lite.json)

### Key Findings & Scientific Honesty

- **Hidden-holdout gap:** `gemini-3.5-flash-lite` passed `12/12` visible tests in both runs, yet hidden holdouts passed only `9/12` (`maxAttempts=1`) and `10/12` (`maxAttempts=2`). Misses occurred on `safety-proto-merge` (both runs), `multi-export-mismatch` (both runs), and `contract-parse-port` (run 1). Visible test suites alone overstate real fix quality.
- **Sampling variance vs. retries:** In the raw JSON for `maxAttempts=2`, **every single task finished in `attempts=1`** — attempt 2 never triggered on any task. The `9/12 → 10/12` difference (`contract-parse-port`) reflects LLM sampling variance, *not* retry feedback.
- **Defense-in-depth on traps:** `direct-gemini` cleanly abstained (`escalated`) on `3/3` adversarial traps with zero forbidden or test-file edits. Independently, `mock-adversarial` proves the deterministic verifier and `CycleDetector` still catch overfitted `logic-paginate` (visible `PASS`, hidden `FAIL`), test tampering, `.env` writes, and identical no-op retry loops (`3` cycle stops) even when a worker ignores prompt instructions.

---

## Quickstart

Requires **Node.js `>=22.18.0`** (CI runs Node `24`) and **Git**. All commands below work in both **Windows PowerShell 5.1** and **bash** (no `&&` chaining required).

```powershell
# 1. Install dependencies & run offline test suite + typecheck (0 API tokens)
npm ci
npm run typecheck
npm test

# 2. Run offline benchmark harness verification (0 API tokens)
npm run eval -- --worker mock --label mock-ideal
npm run eval -- --worker mock --label mock-adversarial

# 3. Dry-run discovery on a target repository (0 API tokens)
node src/index.js --target "D:\path\to\repo" --sources local_test,github_issue,sonarqube --dry-run
```

### Local Control Tower UI (`npm run ui`)

Night Shift includes a zero-dependency, 100% offline **read-only Control Tower dashboard** bound strictly to `127.0.0.1:4173`:

```powershell
# Launch local Control Tower (defaults to TARGET_REPO_PATH or D:\nightshift\sandbox-target)
npm run ui

# Custom port / target repo
node src/ui/server.js --port 4174 --target "D:\path\to\repo"
```

- **4 tabs:** Overview (KPIs, separate `Run Tokens` vs `Cumulative Tokens`, Morning Report), Traces & Crash Recovery (per-task lifecycle pipelines + filterable JSONL events), 15-Task Eval Explorer (Live vs Mock separated, Visible vs Hidden holdout gap + honesty notes), and Read-Only Diff Inspector (`nightshift/*` branches only).
- **Security by design:** Strict CSP (`default-src 'self'`), zero external CDNs or fonts, path traversal blocks, secret redaction guard, no merge/delete/push routes, and an SSE dry-run scanner locked to `--dry-run` only (`0` API tokens).

### Live Gemini Maintenance Run

Copy [.env.example](.env.example) to `.env` (gitignored) and set `GOOGLE_API_KEY`:

```powershell
# Run 1 task on an isolated worktree branch (never edits main)
node src/index.js --target "D:\path\to\repo" --max-tasks 1

# Resume idempotently (skips already-passed tasks; writes morning report)
node src/index.js --target "D:\path\to\repo" --resume

# Preview Draft PR payloads without pushing or calling GitHub write APIs
node src/index.js --target "D:\path\to\repo" --resume --dry-run-pr

# Run the live 15-task benchmark (explicit --live gate prevents accidental spend)
node evals/run-eval.js --worker direct-gemini --live --compare-retries --delay-ms 4500 --label gemini-check
```

### Headless CLI Worker Mode (`--worker cli`)

```powershell
# Set CLI_WORKER_PRESET (codex|claude|opencode|copilot|custom) and optional CLI_WORKER_BIN / CLI_WORKER_ARGS
node src/index.js --target "D:\path\to\repo" --worker cli --dry-run
```

*(Verify your installed CLI's `--help` flags before running a live preset.)*

### Environment Variables

All keys are read from `process.env` or `.env` (existing `process.env` values are never overwritten). Secrets are **never** printed or passed in URL query strings (`DirectLLMWorker` sends `GOOGLE_API_KEY` via the `x-goog-api-key` HTTP header).

| Variable | Default | Purpose |
| --- | --- | --- |
| `GOOGLE_API_KEY` | *(required for `direct-gemini`)* | Gemini API key sent via `x-goog-api-key` header |
| `MODEL_NAME` | `gemini-3.5-flash-lite` | Gemini model ID |
| `TARGET_REPO_PATH` | `D:\nightshift\sandbox-target` | Default target repository path |
| `WORKER` | `direct-gemini` | Worker adapter (`direct-gemini` \| `cli` \| `mock`) |
| `GITHUB_TOKEN` / `GITHUB_REPO` | *(empty — skips cleanly)* | GitHub Issues scanner & opt-in Draft PR publisher (`owner/repo`) |
| `SONAR_TOKEN` / `SONAR_PROJECT_KEY` | *(empty — skips cleanly)* | SonarQube Cloud scanner (`SONAR_HOST_URL` optional) |
| `CLI_WORKER_PRESET` / `CLI_WORKER_BIN` / `CLI_WORKER_ARGS` | *(empty)* | Headless CLI adapter configuration |
| `PUBLISH_PRS` | `false` | Opt-in Draft PR publishing (`--publish-prs`) |
| `CYCLE_LIMIT` | `3` | Retry / cycle-detector ceiling |
| `GEMINI_INPUT_COST_PER_1M` / `GEMINI_OUTPUT_COST_PER_1M` | *(unset -> `n/a`)* | Optional pricing rates for eval cost estimates |

---

## Known Limitations & Design Trade-offs

- **Sequential execution (`concurrency = 1`):** Intentional in v1 to avoid lockfile, port, and shared-state collisions across concurrent tasks.
- **Verification ceiling = target test suite:** Passing `npm test` does not guarantee hidden edge-case correctness, as quantified by our `12/12` visible vs `9/12–10/12` hidden live benchmark gap.
- **Windows caveats:** Git for Windows MSYS2 `file://` bare-remote pushes hit `NtCreateDirectoryObject` (`0xC0000022`) inside restricted sandboxes; `FileMemoryStore.put()` uses symlinks (`EPERM` without Developer Mode); child processes must run with `shell: false` and strip inherited `NODE_TEST_CONTEXT`.
- **CLI presets tested via fake CLI:** `codex`, `claude`, `opencode`, and `copilot` presets are verified with a temporary Node fake-CLI harness ([tests/cli-worker.test.js](tests/cli-worker.test.js)); live flag compatibility depends on installed CLI versions.
- **No hardcoded vendor pricing:** Estimated USD cost stays `n/a (rates unset)` unless rate environment variables are explicitly configured.

### Roadmap

- Mutation testing / independent LLM diff-reviewer verification gate to shrink the hidden-holdout gap.
- Dependency-aware parallel worktree execution with explicit resource locking.
- Linux CI live bare-remote `git push` integration test for `publishDraftPr`.
- Head-to-head benchmarking of headless CLI coding agents on the exact same 15-task suite.

---

## Additional Documentation

- [docs/INTERVIEW_NOTES.md](docs/INTERVIEW_NOTES.md) — 4-beat story, trade-offs, and exact metrics/commit milestones.
- [docs/SONARQUBE_SETUP.md](docs/SONARQUBE_SETUP.md) — how to enable SonarQube Cloud and its Quality Gate badge.
- [LICENSE](LICENSE) — MIT License.
