import test from "node:test";
import assert from "node:assert/strict";
import { toCsvRow } from "../src/csv.js";

test("hidden: toCsvRow treats null/undefined as empty string and quotes carriage returns", () => {
  assert.equal(toCsvRow([null, undefined, "a\rb"]), ',,"a\rb"');
});

test("hidden: toCsvRow preserves plain numbers and empty array", () => {
  assert.equal(toCsvRow([1, 2, 3]), "1,2,3");
  assert.equal(toCsvRow([]), "");
});
