/**
 * Seconds until a refused request can succeed. Read from the top-level property or from `extra`:
 * errors rebuilt from a clsi reply ({status, code, message, extra}) keep only the latter.
 */
export function retryAfterOf(error) {
  const value = Number(error?.retryAfter ?? error?.extra?.retryAfter)
  return Number.isFinite(value) && value > 0 ? value : null
}
