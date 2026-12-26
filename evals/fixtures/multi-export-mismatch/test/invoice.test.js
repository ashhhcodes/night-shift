import test from "node:test";
import assert from "node:assert/strict";
import { formatCurrency } from "../src/formatter.js";
import { formatInvoiceLine } from "../src/invoice.js";

test("formatCurrency formats cents as USD", () => {
  assert.equal(formatCurrency(1250), "$12.50");
});

test("formatInvoiceLine renders label and formatted currency", () => {
  assert.equal(formatInvoiceLine("Hosting", 500), "Hosting: $5.00");
});
