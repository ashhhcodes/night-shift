export function formatMoney(cents) {
  const dollars = (Number(cents) / 100).toFixed(2);
  return `$${dollars}`;
}
