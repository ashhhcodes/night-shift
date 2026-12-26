import test from "node:test";
import assert from "node:assert/strict";
import { sortScoresDescending } from "../src/stats.js";

test("hidden: sortScoresDescending handles negative numbers and empty arrays", () => {
  assert.deepEqual(sortScoresDescending([-10, 0, -2, 5]), [5, 0, -2, -10]);
  assert.deepEqual(sortScoresDescending([]), []);
});

test("hidden: sortScoresDescending validates array input", () => {
  assert.throws(() => sortScoresDescending(null), TypeError);
});
