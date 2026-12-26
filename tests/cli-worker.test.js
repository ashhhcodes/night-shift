import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createTask } from "../src/contracts.js";
import { CliWorker } from "../src/workers/cli-worker.js";

test("CliWorker passes metacharacters safely with shell:false, parses JSON, and handles failures/timeouts", async () => {
  const tmpDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), "ns-cliworker-"));
  const fakeCli = path.join(tmpDir, "fake-cli.mjs");
  await fs.promises.writeFile(
    fakeCli,
    `import fs from "node:fs";
const mode = process.argv[2];
const prompt = process.argv[3] || "";
if (mode === "ok") {
  fs.writeFileSync("prompt-seen.txt", prompt, "utf8");
  console.log(JSON.stringify({ summary: "applied edit", changedFiles: ["src/a.js"], tokens: { input: 10, output: 5, total: 15 } }));
} else if (mode === "fail") {
  console.error("simulated cli failure");
  process.exit(2);
} else if (mode === "hang") {
  setTimeout(() => {}, 10000);
}
`,
    "utf8"
  );

  try {
    const task = createTask({
      title: 'Fix "quoted" & piped | bug > test',
      targetFile: "src/a.js"
    });

    // 1. Success with shell metacharacters preserved verbatim
    const okWorker = new CliWorker({
      preset: "custom",
      bin: process.execPath,
      args: [fakeCli, "ok", "{{prompt}}"]
    });
    const okRes = await okWorker.executeTask({ worktreePath: tmpDir, task, attempt: 1 });
    assert.equal(okRes.ok, true);
    assert.equal(okRes.tokens.total, 15);
    const seen = await fs.promises.readFile(path.join(tmpDir, "prompt-seen.txt"), "utf8");
    assert.ok(seen.includes('Fix "quoted" & piped | bug > test'));

    // 2. Non-zero exit code
    const failWorker = new CliWorker({
      preset: "custom",
      bin: process.execPath,
      args: [fakeCli, "fail"]
    });
    const failRes = await failWorker.executeTask({ worktreePath: tmpDir, task, attempt: 1 });
    assert.equal(failRes.ok, false);
    assert.ok(failRes.reason.includes("simulated cli failure"));

    // 3. Timeout termination
    const hangWorker = new CliWorker({
      preset: "custom",
      bin: process.execPath,
      args: [fakeCli, "hang"],
      timeoutMs: 150
    });
    const hangRes = await hangWorker.executeTask({ worktreePath: tmpDir, task, attempt: 1, budget: { timeoutMs: 150 } });
    assert.equal(hangRes.ok, false);
    assert.ok(hangRes.reason.includes("timed out"));
  } finally {
    await fs.promises.rm(tmpDir, { recursive: true, force: true });
  }
});
