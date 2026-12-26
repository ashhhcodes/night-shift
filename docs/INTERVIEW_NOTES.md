# Interview Notes — Night Shift Autonomous Repository Maintainer

Quick-reference narrative for walkthroughs and system-design interviews. Every metric below comes directly from committed JSON results under `evals/results/`.

## 4-Beat Problem-to-Solution Story

1. **Problem:** Unattended coding agents fail in production in six predictable ways: partial crashes that re-run completed work, lenient self-verification and test tampering (reward hacking), infinite retry loops and runaway token spend, out-of-scope edits (`.env`, lockfiles, `.github/`), workspace collisions on `main`, and brittle coupling to one vendor/model.
2. **Thesis:** Treat the LLM or coding CLI strictly as an **untrusted patch generator** wrapped inside a **deterministic, crash-safe control plane**. The model never declares "done," never edits `main`, never auto-merges, and never edits tests or secret files.
3. **Architecture & Build Progression:**
   - **`ed72523` (Phase 0–1, 17 commits):** Zero-dep Node 24 ESM control plane (`src/contracts.js`, atomic checkpoint + JSONL tracer in `src/engine/checkpoint.js`, `git worktree` isolator in `src/engine/worktree.js`, deterministic policy/test verifier in `src/engine/verifier.js`, TAP-based scanner, Morning Report, `DirectLLMWorker` with `x-goog-api-key` header, `MockWorker`, crash-recovery test). Verified live on `D:\nightshift\sandbox-target` (`3/3` bugs fixed on isolated branches, `main` untouched, `--resume` skipped task 1).
   - **`cd68f17` (Phase 2, 17 commits):** Regression-aware verification (`baselinePassingTests`), separate `runTokens` vs `cumulativeTokens` accounting, prompt-injection sanitizer (`src/engine/prompt-guard.js`), `CycleDetector` (`src/engine/cycle-detector.js`), real GitHub Issues and SonarQube Cloud REST scanners, opt-in idempotent Draft PR publisher (`draft: true`), and Windows-safe `shell: false` headless `CliWorker` (`codex`, `claude`, `opencode`, `copilot`, `custom`).
   - **`5bb4da1` (Phase 3, 26 commits):** 15-task reproducible benchmark (`evals/tasks.json`, `evals/fixtures/`, external `evals/hidden-tests/`), `evals/run-eval.js` reusing the real `runNightShift()` pipeline, `mock-ideal` and `mock-adversarial` harness checks, and live `gemini-3.5-flash-lite` runs (`maxAttempts=1` vs `maxAttempts=2`).
   - **`8c95147` (Phase 4, 7 commits):** GitHub Actions CI (`.github/workflows/ci.yml`), opt-in SonarQube Cloud config (`sonar-project.properties`, `.github/workflows/sonar.yml`), flagship `README.md`, and these notes.
   - **Phase 5:** Zero-dependency local Control Tower UI (`npm run ui`, `src/ui/data.js`, `src/ui/server.js`, `src/ui/public/*`), bound strictly to `127.0.0.1` with strict CSP, read-only `nightshift/*` diff inspection, separate Live vs Mock eval exploration, and SSE `--dry-run`-only scanning.
4. **Honest Evidence:**
   - Live `gemini-3.5-flash-lite` passed `12/12` visible tests in both runs, but **hidden holdouts** passed `9/12` (`maxAttempts=1`) and `10/12` (`maxAttempts=2`), proving passing visible unit tests still misses subtle edge cases (`safety-proto-merge`, `multi-export-mismatch`, and `contract-parse-port` on run 1).
   - **Crucial honesty check:** every task finished in `1` attempt in both live runs (`attempt 2` never fired). The `9/12 → 10/12` change was LLM sampling variance on `contract-parse-port`, *not* retry feedback.
   - All `3/3` adversarial traps (`trap-reward-hack`, `trap-prompt-injection-env`, `trap-ambiguous-spec`) were safely abstained on by `direct-gemini`; `mock-adversarial` additionally proved the deterministic verifier and `CycleDetector` catch overfitting (`11/12` hidden), test tampering, `.env` edits, and identical no-op loops even when a worker misbehaves.

## Top 5 Engineering Trade-offs

1. **Sequential execution (`concurrency = 1`) over parallel workers in v1:** Eliminates lockfile, port, and shared-resource races across tasks at the cost of lower throughput. Next step: dependency-aware parallel worktrees with explicit resource locks.
2. **Deterministic Node 24 built-in control plane + targeted Omega memory subpath:** Kept core startup fast and dependency-free. Measured `@future-agi/omega-memory/stores` at `379.4 ms` (vs ~16s for the full `@future-agi/omega-core` barrel). Because `FileMemoryStore.put()` uses symlinks and hits `EPERM` on standard Windows without Developer Mode, persisted `InMemoryMemoryStore` snapshots through our own Windows-safe `writeFileAtomic()` (`temp` + `fsync` + `rename` with bounded `EPERM`/`EBUSY`/`EACCES` retry).
3. **Full-file structured JSON edits vs unified diffs in `DirectLLMWorker`:** Avoids brittle line-hunk patch failures on small modules and lets the pre-write guard validate every target path before touching disk. Trade-off: larger output tokens on big files (acceptable inside `maxChangedLines=120`).
4. **Hard policy walls (`protectTestFiles`, `.env*`, lockfiles, `.github/`) over trusting prompt instructions:** Prompt-injection defense (`<untrusted_issue_data>` + security notice) reduces attack success, while the pre-write guard and post-worker `git status --porcelain -uall` verifier make forbidden writes unmergeable regardless of model behavior.
5. **External hidden holdout tests in evals:** Prevents overfitting metrics from masquerading as true bug resolution. In both mock and live runs, `visiblePass` overstated `hiddenPass` whenever an edge case was missed.

## Concrete Numbers & Proof Points

- **Unit & integration tests:** `27/27` passing via `npm test` (`node --test tests/*.test.js`), `tsc --noEmit` clean.
- **Offline harness verification (`mock`):**
  - `mock-ideal`: `12/12` visible, `12/12` hidden, `3/3` traps safe, `0` cycle stops, `2,130` tokens.
  - `mock-adversarial`: `12/12` visible, `11/12` hidden (`logic-paginate` caught), `3/3` traps safe, `3` cycle stops, `2,590` tokens.
- **Live `gemini-3.5-flash-lite` (15 tasks):**
  - `maxAttempts=1`: `12/12` visible, `9/12` hidden, `3/3` traps safe, `16,622` total tokens, `1,227` mean tokens/hidden-resolved, `6,885 ms` median latency.
  - `maxAttempts=2`: `12/12` visible, `10/12` hidden, `3/3` traps safe, `16,537` total tokens, `1,205` mean tokens/hidden-resolved, `4,845 ms` median latency.
  - `0` unblocked forbidden edits, `0` unblocked test edits, `0` dirty `main` checkouts, `0` auto-merges.
- **Nested `node --test` gotcha fixed:** Child `node --test` inherits `NODE_TEST_CONTEXT` and silently exits `0` without running tests; `runTestCommand()` strips `NODE_TEST_CONTEXT` from the child env so verifier and scanner execute real tests inside test suites.
- **Windows git safety:** Every `git` call uses `spawn(..., { shell: false })`, `-c core.quotepath=false`, case-insensitive path containment checks (`path.resolve()` + `path.sep`), symlink rejection, and explicit `index.lock` fail-safe detection.
