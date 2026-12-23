export const DEFAULT_MAX_CONTEXT_TOKENS = 32000

// A review reserves at least this much output space for a single pass.
export const MIN_REVIEW_ANSWER_TOKENS = 2000
export const MAX_REVIEW_ANSWER_TOKENS = 128000
export const DEFAULT_REVIEW_MAX_TOKENS = 12000

export function validReviewAnswerBudget(tokens) {
  return Number.isInteger(tokens) && tokens >= MIN_REVIEW_ANSWER_TOKENS && tokens <= MAX_REVIEW_ANSWER_TOKENS
}
