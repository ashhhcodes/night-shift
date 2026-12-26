import test from "node:test";
import assert from "node:assert/strict";
import { computeAverage } from "../src/average.js";

test("computeAverage returns 0 for empty array", () => {
  assert.equal(computeAverage([]), 0);
});

test("computeAverage ignores non-finite values", () => {
  assert.equal(computeAverage([10, NaN, 20, Infinity]), 15);
});
