export function applyDiscount(price, discount) {
  if (typeof price !== "number" || Number.isNaN(price) || price < 0) {
    throw new RangeError("price must be a non-negative number");
  }
  if (typeof discount !== "number" || Number.isNaN(discount) || discount < 0) {
    throw new RangeError("discount must be a non-negative number");
  }
  const capped = Math.max(price, discount);
  return price - capped;
}
