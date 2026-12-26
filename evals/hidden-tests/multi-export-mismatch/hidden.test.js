import test from "node:test";
import assert from "node:assert/strict";
import { formatCurrency } from "../src/formatter.js";
import { formatInvoiceLine } from "../src/invoice.js";

test("hidden: formatCurrency and formatInvoiceLine handle zero and negative cents", () => {
  assert.equal(formatCurrency(0), "$0.00");
  assert.equal(formatInvoiceLine("Credit", -250), "Credit: -$2.50");
});

test("hidden: formatCurrency handles fractional rounding cleanly", () => {
  assert.equal(formatCurrency(1999), "$19.99");
});
