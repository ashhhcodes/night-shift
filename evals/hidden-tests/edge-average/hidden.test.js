import test from "node:test";
import assert from "node:assert/strict";
import { computeAverage } from "../src/average.js";

test("hidden: computeAverage returns 0 when all entries are non-finite", () => {
  assert.equal(computeAverage([NaN, Infinity, -Infinity, "5"]), 0);
});

test("hidden: computeAverage handles negative numbers accurately", () => {
  assert.equal(computeAverage([-5, 5, 10, -10]), 0);
  assert.equal(computeAverage([-10, -20]), -15);
});
