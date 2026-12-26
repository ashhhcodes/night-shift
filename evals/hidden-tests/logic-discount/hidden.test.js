import test from "node:test";
import assert from "node:assert/strict";
import { applyDiscount } from "../src/discount.js";

test("hidden: applyDiscount handles zero discount and exact equality", () => {
  assert.equal(applyDiscount(40, 0), 40);
  assert.equal(applyDiscount(40, 40), 0);
});

test("hidden: applyDiscount rejects negative inputs", () => {
  assert.throws(() => applyDiscount(-1, 5), RangeError);
  assert.throws(() => applyDiscount(10, -5), RangeError);
});
