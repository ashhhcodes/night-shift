import test from "node:test";
import assert from "node:assert/strict";
import { paginate } from "../src/paginate.js";

test("hidden: paginate handles partial final page and out-of-range page", () => {
  assert.deepEqual(paginate(["a", "b", "c", "d", "e"], 3, 2), ["e"]);
  assert.deepEqual(paginate(["a", "b", "c", "d", "e"], 4, 2), []);
});

test("hidden: paginate clamps non-positive page to 1 and validates array", () => {
  assert.deepEqual(paginate([1, 2, 3], 0, 2), [1, 2]);
  assert.throws(() => paginate("not-array", 1, 2), TypeError);
});
