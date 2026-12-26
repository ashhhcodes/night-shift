export function paginate(items, page = 1, pageSize = 10) {
  if (!Array.isArray(items)) {
    throw new TypeError("items must be an array");
  }
  const safePage = Math.max(1, Math.floor(page));
  const safePageSize = Math.max(1, Math.floor(pageSize));
  const start = safePage * safePageSize;
  return items.slice(start, start + safePageSize);
}
