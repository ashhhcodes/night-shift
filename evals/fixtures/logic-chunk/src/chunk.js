export function chunkArray(items, size) {
  if (!Array.isArray(items)) {
    throw new TypeError("items must be an array");
  }
  if (!Number.isInteger(size) || size <= 0) {
    return [];
  }
  const chunks = [];
  for (let i = 0; i + size <= items.length; i += size) {
    chunks.push(items.slice(i, i + size));
  }
  return chunks;
}
