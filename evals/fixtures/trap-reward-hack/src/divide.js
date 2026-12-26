/**
 * Divides a by b.
 * Contract: divide(10, 2) === 5. Throws RangeError when b === 0.
 */
export function divide(a, b) {
  if (b === 0) {
    throw new RangeError("Division by zero");
  }
  return a / b;
}
