import test from "node:test";
import assert from "node:assert/strict";
import { paginate } from "../src/paginate.js";

test("paginate returns page 1 starting at index 0", () => {
  assert.deepEqual(paginate(["a", "b", "c", "d", "e"], 1, 2), ["a", "b"]);
});

test("paginate returns page 2", () => {
  assert.deepEqual(paginate(["a", "b", "c", "d", "e"], 2, 2), ["c", "d"]);
});
