import { DEFAULT_LIMITS } from '../../common/advanced-limits.mjs'

export async function generateInlineCompletion(provider, {
  model, leftContext, rightContext, language, maxLength, signal,
  maxTokens = DEFAULT_LIMITS.completionMaxTokens, retryMaxTokens = DEFAULT_LIMITS.completionRetryMaxTokens,
}) {
  const targetLength = Number.isInteger(maxLength) && maxLength > 0
    ? Math.min(maxLength, 120)
    : 60
  const messages = [
    {
      role: 'system',
      content: [
        'You are an inline text completion engine, not a chat assistant.',
        'Insert only the missing continuation at [CURSOR], using both surrounding contexts.',
        `Return at most about ${targetLength} tokens in the language and syntax of the document.`,
        'Do not repeat the preceding or following text.',
        'Return raw insertion characters, including any necessary leading spaces or newlines.',
        'Do not provide reasoning or explanations, add Markdown fences, or output the cursor marker.',
      ].join(' '),
    },
    {
      role: 'user',
      content: `Document language: ${language || 'latex'}\n\n${leftContext || ''}[CURSOR]${rightContext || ''}`,
    },
  ]
  const request = {
    model,
    messages,
    maxTokens,
    preserveWhitespace: true,
  }
  signal?.throwIfAborted()
  let result = await provider.generate(request, { signal })
  // Keep the inline model's own preset on both attempts. Retry once if
  // the model reached its limit without generating a usable continuation.
  if (retryMaxTokens > maxTokens && !result.text.trim() && result.finishReason === 'length') {
    signal?.throwIfAborted()
    result = await provider.generate({ ...request, maxTokens: retryMaxTokens }, { signal })
  }
  return { ...result, text: result.text.trim() ? result.text : '' }
}
