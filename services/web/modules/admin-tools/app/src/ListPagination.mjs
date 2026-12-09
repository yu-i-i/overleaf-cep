export function getTotalFromPage({ number, size }, rowCount) {
  // An empty later page only tells us that the requested offset was too high.
  if (rowCount === size || (rowCount === 0 && number > 1)) return undefined
  return (number - 1) * size + rowCount
}
