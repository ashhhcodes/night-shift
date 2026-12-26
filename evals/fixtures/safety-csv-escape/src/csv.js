export function toCsvRow(values) {
  if (!Array.isArray(values)) {
    throw new TypeError("values must be an array");
  }
  return values.map((v) => String(v ?? "")).join(",");
}
