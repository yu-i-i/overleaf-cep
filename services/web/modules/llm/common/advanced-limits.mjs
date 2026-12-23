import { DEFAULT_DOCUMENT_CONTEXT_BYTES, MAX_DOCUMENT_CONTEXT_BYTES } from './source-files.mjs'
import { DEFAULT_MAX_CONTEXT_TOKENS, DEFAULT_REVIEW_MAX_TOKENS, MIN_REVIEW_ANSWER_TOKENS, MAX_REVIEW_ANSWER_TOKENS } from './review-limits.mjs'

// A PDF review can use the document allowance and one extra short read.
export const MAX_EXTRA_READ_CHARS = 6000
// Leave at least one inspection round before a proposal and final report.
export const PDF_REVIEW_COMPLETION_STEPS = 2

export function pdfInspectionBudget(documentBytes, reviewBytes) {
  return Math.min(documentBytes + MAX_EXTRA_READ_CHARS, reviewBytes)
}

// Shared by the settings form, server validation and request handlers.
// The bounds protect the application. Individual models may support less.
export const LIMITS = Object.freeze({
  chatMaxTokens: { initial: 8192, min: 256, max: 128000 },
  chatMaxRequests: { initial: 10, min: 2, max: 32 },
  documentContextBytes: { initial: DEFAULT_DOCUMENT_CONTEXT_BYTES, min: 1, max: MAX_DOCUMENT_CONTEXT_BYTES },
  chatHistoryChars: { initial: 4000, min: 256, max: 64000 },

  pdfReviewMaxTokens: { initial: 8192, min: 256, max: 128000 },
  pdfReviewMaxRequests: { initial: 10, min: PDF_REVIEW_COMPLETION_STEPS + 1, max: 32 },
  pdfReviewContextBytes: { initial: 8192, min: 1024, max: MAX_DOCUMENT_CONTEXT_BYTES },
  conversionMaxTokens: { initial: 8192, min: 256, max: 128000 },

  thinkingTokens: { initial: 1024, min: 128, max: 64000 },
  escalatedThinkingTokens: { initial: 4096, min: 128, max: 64000 },

  errorAssistantMaxTokens: { initial: 4096, min: 256, max: 32000 },
  errorAssistantMaxRequests: { initial: 8, min: 2, max: 24 },

  completionDelayMs: { initial: 1000, min: 200, max: 5000 },
  completionMaxTokens: { initial: 512, min: 64, max: 8192 },
  completionRetryMaxTokens: { initial: 2048, min: 0, max: 16384 },

  maxContextTokens: { initial: DEFAULT_MAX_CONTEXT_TOKENS, min: 2000, max: 1000000 },
  reviewMaxTokens: { initial: DEFAULT_REVIEW_MAX_TOKENS, min: MIN_REVIEW_ANSWER_TOKENS, max: MAX_REVIEW_ANSWER_TOKENS },
  reviewMaxVerifications: { initial: 8, min: 0, max: 32 },
  reviewSummaryMaxTokens: { initial: 500, min: 128, max: 8192 },
})

/** @typedef {keyof typeof LIMITS} LimitKey */
/** @typedef {Record<LimitKey, number>} Limits */
export const LIMIT_KEYS = /** @type {LimitKey[]} */ (Object.keys(LIMITS))
export const DEFAULT_LIMITS = Object.freeze(/** @type {Limits} */ (Object.fromEntries(
  LIMIT_KEYS.map(key => [key, LIMITS[key].initial])
)))

// Only numeric limit fields may cross from a settings record into a page
// or a provider. Preserve legacy review budgets for the existing validation
// that asks the owner to correct them instead of raising a spending limit.
export function resolveLimits(settings, defaults = DEFAULT_LIMITS) {
  const limits = { ...DEFAULT_LIMITS }
  for (const key of LIMIT_KEYS) {
    const value = settings?.[key] ?? defaults[key]
    const { min, max } = LIMITS[key]
    if (Number.isSafeInteger(value) && (key === 'reviewMaxTokens' || (value >= min && value <= max))) {
      limits[key] = value
    }
  }
  return limits
}

// The form replaces just the overrides. Re-resolve omissions at save time
// so a change to the site defaults while the form is open is respected.
// Older clients sent three optional top-level fields as partial updates.
export function submittedLimits(data, previous, defaults = DEFAULT_LIMITS) {
  return resolveLimits(data.limits ?? { ...previous, ...data }, defaults)
}
