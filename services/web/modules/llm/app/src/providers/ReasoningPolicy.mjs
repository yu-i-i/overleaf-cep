import { DEFAULT_REASONING, reasoningChoices } from '../../../common/reasoning-settings.mjs'

// The workflow receives task intent only. Adapters resolve each request for
// the actual selected model, including models without reasoning controls.
export function reasoningPlan(options, operation, native = false, settings) {
  // Chat and selection chat follow the selected model, even if an old
  // settings record still contains an effort for either operation.
  const value = Object.hasOwn(DEFAULT_REASONING, operation) ? settings?.[operation] : undefined
  const effort = reasoningChoices(operation).includes(value)
    ? value : DEFAULT_REASONING[operation] ?? 'default'
  const intent = reasoning => ({ reasoning, reasoningPurpose: operation })
  const supported = !!options?.length
  const recovery = native && supported ? { exhaustionRecovery: intent('exhaustion-recovery') } : {}

  if (effort === 'adaptive' && supported) {
    return {
      policy: 'review-adaptive',
      request: intent('none'),
      correction: intent('low'),
      ...(options.length > 1 && { escalation: intent('more') }),
      ...recovery,
    }
  }

  const fixed = effort === 'adaptive' ? 'default' : effort
  // Fixed PDF settings stay fixed through the final report and retries.
  return { policy: fixed, request: intent(fixed), ...(operation !== 'pdf_review' && recovery) }
}
