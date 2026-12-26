import test from "node:test";
import assert from "node:assert/strict";
import { isDateInRange } from "../src/range.js";
import { sumChargesInRange } from "../src/billing.js";

test("isDateInRange includes both start and end boundaries", () => {
  assert.equal(isDateInRange("2026-01-01", "2026-01-01", "2026-01-31"), true);
  assert.equal(isDateInRange("2026-01-31", "2026-01-01", "2026-01-31"), true);
});

test("sumChargesInRange includes charges on endStr", () => {
  const charges = [
    { date: "2026-01-01", amount: 10 },
    { date: "2026-01-31", amount: 25 },
    { date: "2026-02-01", amount: 100 }
  ];
  assert.equal(sumChargesInRange(charges, "2026-01-01", "2026-01-31"), 35);
});
