// Activities are independent of provider names, wire formats and token limits.
// A saved value of "default" explicitly asks for the model's own behavior.
export const DEFAULT_REASONING = Object.freeze(/** @type {const} */ ({
  proofread: 'none',
  paraphrase: 'none',
  concise: 'low',
  academic: 'low',
  summarize: 'low',
  pdf_conversion: 'none',
  explain: 'default',
  compile_fix: 'default',
  pdf_review: 'adaptive',
  compliance: 'default',
  compliance_verify: 'default',
  compliance_summary: 'none',
}))

const activities = /** @type {(keyof typeof DEFAULT_REASONING)[]} */ (Object.keys(DEFAULT_REASONING))
const efforts = /** @type {const} */ (['default', 'none', 'low'])
const reviewEfforts = /** @type {const} */ (['adaptive', ...efforts])

/**
 * @param {keyof typeof DEFAULT_REASONING} activity
 * @returns {ReadonlyArray<typeof reviewEfforts[number]>}
 */
export function reasoningChoices(activity) {
  return activity === 'pdf_review' ? reviewEfforts : efforts
}

// The same sparse representation is used by the form and by both stores.
// Clear overrides with an empty object. Unchanged rows follow future defaults.
/**
 * @typedef {Partial<Record<keyof typeof DEFAULT_REASONING, typeof reviewEfforts[number]>>} Preferences
 * @param {Preferences} [values]
 * @param {Preferences} [defaults]
 */
export function reasoningOverrides(values, defaults = DEFAULT_REASONING) {
  return Object.fromEntries(activities.flatMap(activity => {
    const value = values?.[activity]
    return value && value !== defaults[activity] && reasoningChoices(activity).includes(value)
      ? [[activity, value]] : []
  }))
}

/**
 * @param {string[]} supportedModels
 * @param {string[]} allowedModels
 */
export function reasoningActivities(supportedModels, allowedModels) {
  const supported = new Set(supportedModels)
  return allowedModels.some(id => supported.has(id)) ? activities : []
}
