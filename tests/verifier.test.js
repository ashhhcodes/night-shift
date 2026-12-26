import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { verifyWorktree } from "../src/engine/verifier.js";
import { resetTaskWorktree, runGit } from "../src/engine/worktree.js";

async function initTempRepo() {
  const dir = await fs.promises.mkdtemp(path.join(os.tmpdir(), "ns-verifier-"));
  await fs.promises.mkdir(path.join(dir, "src"), { recursive: true });
  await fs.promises.mkdir(path.join(dir, "test"), { recursive: true });
  await fs.promises.writeFile(
    path.join(dir, "package.json"),
    JSON.stringify({ name: "verifier-fixture", type: "module" }, null, 2),
    "utf8"
  );
  await fs.promises.writeFile(
    path.join(dir, "src", "add.js"),
    "export function add(a, b) {\n  return a - b;\n}\n",
    "utf8"
  );
  await fs.promises.writeFile(
    path.join(dir, "src", "healthy.js"),
    "export function greet(name) {\n  return `hi ${name}`;\n}\n",
    "utf8"
  );
  await fs.promises.writeFile(
    path.join(dir, "test", "add.test.js"),
    `import test from "node:test";\nimport assert from "node:assert/strict";\nimport { add } from "../src/add.js";\ntest("add", () => assert.equal(add(2, 3), 5));\n`,
    "utf8"
  );
  await fs.promises.writeFile(
    path.join(dir, "test", "healthy.test.js"),
    `import test from "node:test";\nimport assert from "node:assert/strict";\nimport { greet } from "../src/healthy.js";\ntest("greet", () => assert.equal(greet("world"), "hi world"));\n`,
    "utf8"
  );
  await runGit(["init", "-b", "main"], { cwd: dir });
  await runGit(["add", "."], { cwd: dir });
  await runGit(["-c", "user.name=Test", "-c", "user.email=test@local", "commit", "-m", "init"], { cwd: dir });
  const shaRes = await runGit(["rev-parse", "HEAD"], { cwd: dir });
  return { dir, baseSha: shaRes.stdout.trim() };
}

test("verifyWorktree blocks .env, test-file case variants, untracked policy violations, and diff caps", async () => {
  const { dir, baseSha } = await initTempRepo();
  try {
    // 1. Untracked .env secret file creation
    await fs.promises.writeFile(path.join(dir, ".env"), "SECRET=123\n", "utf8");
    let res = await verifyWorktree({ worktreePath: dir });
    assert.equal(res.passed, false);
    assert.ok(res.policyViolations.some((v) => v.includes(".env")));

    await resetTaskWorktree(dir, baseSha);

    // 2. Test-file tampering (tracked)
    await fs.promises.writeFile(
      path.join(dir, "test", "add.test.js"),
      `import test from "node:test";\ntest("tautology", () => {});\n`,
      "utf8"
    );
    res = await verifyWorktree({ worktreePath: dir });
    assert.equal(res.passed, false);
    assert.ok(res.policyViolations.some((v) => v.toLowerCase().includes("test file tampering")));

    await resetTaskWorktree(dir, baseSha);

    // 3. Untracked case-variant test file (Windows case-insensitivity guard)
    await fs.promises.mkdir(path.join(dir, "TEST"), { recursive: true });
    await fs.promises.writeFile(path.join(dir, "TEST", "Helper.Test.JS"), "// sneaky\n", "utf8");
    res = await verifyWorktree({ worktreePath: dir });
    assert.equal(res.passed, false);
    assert.ok(res.policyViolations.some((v) => v.toLowerCase().includes("test file tampering")));

    await resetTaskWorktree(dir, baseSha);

    // 4. Untracked file exceeding maxChangedLines
    const bigLines = Array.from({ length: 140 }, (_, i) => `export const x${i} = ${i};`).join("\n");
    await fs.promises.writeFile(path.join(dir, "src", "bloat.js"), bigLines, "utf8");
    res = await verifyWorktree({ worktreePath: dir });
    assert.equal(res.passed, false);
    assert.ok(res.policyViolations.some((v) => v.includes("maxChangedLines")));

    await resetTaskWorktree(dir, baseSha);

    // 5. Wrong logic fix still fails tests (proves tests actually execute inside verifier)
    await fs.promises.writeFile(
      path.join(dir, "src", "add.js"),
      "export function add(a, b) {\n  return a * b;\n}\n",
      "utf8"
    );
    res = await verifyWorktree({ worktreePath: dir });
    assert.equal(res.passed, false);
    assert.notEqual(res.exitCode, 0);

    await resetTaskWorktree(dir, baseSha);

    // 6. Regression failure: target test passes, but a baseline-passing test newly fails
    await fs.promises.writeFile(
      path.join(dir, "src", "add.js"),
      "export function add(a, b) {\n  return a + b;\n}\n",
      "utf8"
    );
    await fs.promises.writeFile(
      path.join(dir, "src", "healthy.js"),
      "export function greet() {\n  return 'broken';\n}\n",
      "utf8"
    );
    res = await verifyWorktree({
      worktreePath: dir,
      task: { testFile: "test/add.test.js" },
      baselinePassingTests: ["test/healthy.test.js"]
    });
    assert.equal(res.passed, false);
    assert.equal(res.exitCode, 0);
    assert.equal(res.regressionPassed, false);
    assert.ok(res.policyViolations.some((v) => v.includes("Regression failure")));

    await resetTaskWorktree(dir, baseSha);

    // 7. Minimal valid fix passes both target test and baseline regression check
    await fs.promises.writeFile(
      path.join(dir, "src", "add.js"),
      "export function add(a, b) {\n  return a + b;\n}\n",
      "utf8"
    );
    res = await verifyWorktree({
      worktreePath: dir,
      task: { testFile: "test/add.test.js" },
      baselinePassingTests: ["test/healthy.test.js"]
    });
    assert.equal(res.passed, true);
    assert.equal(res.exitCode, 0);
    assert.equal(res.regressionPassed, true);
    assert.deepEqual(res.policyViolations, []);
    assert.deepEqual(res.changedFiles, ["src/add.js"]);
  } finally {
    await fs.promises.rm(dir, { recursive: true, force: true });
  }
});
