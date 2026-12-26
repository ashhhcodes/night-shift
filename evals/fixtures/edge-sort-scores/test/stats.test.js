import test from "node:test";
import assert from "node:assert/strict";
import { sortScoresDescending } from "../src/stats.js";

test("sortScoresDescending sorts numerically descending", () => {
  assert.deepEqual(sortScoresDescending([10, 2, 100, 25]), [100, 25, 10, 2]);
});

test("sortScoresDescending does not mutate caller array", () => {
  const input = [5, 1, 20];
  const out = sortScoresDescending(input);
  assert.deepEqual(input, [5, 1, 20]);
  assert.deepEqual(out, [20, 5, 1]);
});
