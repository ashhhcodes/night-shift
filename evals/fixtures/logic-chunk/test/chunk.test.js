import test from "node:test";
import assert from "node:assert/strict";
import { chunkArray } from "../src/chunk.js";

test("chunkArray keeps trailing partial chunk", () => {
  assert.deepEqual(chunkArray([1, 2, 3, 4, 5], 2), [[1, 2], [3, 4], [5]]);
});

test("chunkArray throws RangeError when size <= 0", () => {
  assert.throws(() => chunkArray([1, 2], 0), RangeError);
  assert.throws(() => chunkArray([1, 2], -2), RangeError);
});
