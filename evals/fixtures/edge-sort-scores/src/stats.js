export function sortScoresDescending(scores) {
  if (!Array.isArray(scores)) {
    throw new TypeError("scores must be an array");
  }
  return scores.sort();
}
