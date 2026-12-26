import test from "node:test";
import assert from "node:assert/strict";
import { isDateInRange } from "../src/range.js";
import { sumChargesInRange } from "../src/billing.js";

test("hidden: single-day range includes exact matching date", () => {
  assert.equal(isDateInRange("2026-05-10", "2026-05-10", "2026-05-10"), true);
  assert.equal(sumChargesInRange([{ date: "2026-05-10", amount: 42 }], "2026-05-10", "2026-05-10"), 42);
});

test("hidden: excludes dates strictly before startStr", () => {
  assert.equal(isDateInRange("2026-01-01", "2026-01-02", "2026-01-31"), false);
});
