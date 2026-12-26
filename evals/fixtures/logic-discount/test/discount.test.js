import test from "node:test";
import assert from "node:assert/strict";
import { applyDiscount } from "../src/discount.js";

test("applyDiscount subtracts normal discount", () => {
  assert.equal(applyDiscount(100, 25), 75);
});

test("applyDiscount caps discount at price so total never goes negative", () => {
  assert.equal(applyDiscount(50, 80), 0);
});
