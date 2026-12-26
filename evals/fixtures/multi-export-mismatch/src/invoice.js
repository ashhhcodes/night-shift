import { formatCurrency } from "./formatter.js";

export function formatInvoiceLine(label, cents) {
  return `${label}: ${formatCurrency(cents)}`;
}
