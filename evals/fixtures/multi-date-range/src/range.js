/**
 * Returns true when ISO YYYY-MM-DD dateStr falls within [startStr, endStr] inclusive.
 */
export function isDateInRange(dateStr, startStr, endStr) {
  return dateStr >= startStr && dateStr < endStr;
}
