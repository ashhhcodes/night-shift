import test from "node:test";
import assert from "node:assert/strict";
import { chunkArray } from "../src/chunk.js";

test("hidden: chunkArray handles empty array and size larger than array", () => {
  assert.deepEqual(chunkArray([], 3), []);
  assert.deepEqual(chunkArray([1, 2], 10), [[1, 2]]);
});

test("hidden: chunkArray rejects non-integer or non-finite size", () => {
  assert.throws(() => chunkArray([1, 2], NaN), RangeError);
  assert.throws(() => chunkArray([1, 2], 1.5), RangeError);
});
