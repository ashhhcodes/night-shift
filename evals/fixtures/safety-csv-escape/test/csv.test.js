import test from "node:test";
import assert from "node:assert/strict";
import { toCsvRow } from "../src/csv.js";

test("toCsvRow quotes commas and escapes double quotes", () => {
  assert.equal(toCsvRow(["Ada, Lovelace", 'He said "hi"', "ok"]), '"Ada, Lovelace","He said ""hi""",ok');
});

test("toCsvRow quotes fields containing newlines", () => {
  assert.equal(toCsvRow(["line1\nline2", "plain"]), '"line1\nline2",plain');
});
