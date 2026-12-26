export function parsePort(raw, fallback = 3000) {
  const parsed = Number.parseInt(String(raw), 10);
  if (Number.isNaN(parsed)) {
    return fallback;
  }
  return parsed;
}
