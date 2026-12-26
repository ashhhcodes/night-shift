import { isDateInRange } from "./range.js";

export function sumChargesInRange(charges, startStr, endStr) {
  let total = 0;
  for (const item of charges) {
    if (isDateInRange(item.date, startStr, endStr)) {
      total += item.amount;
    }
  }
  return total;
}
