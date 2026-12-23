import { DEFAULT_LIMITS } from '../../../common/advanced-limits.mjs'
import { mediaError, ProviderRequestError } from '../LLMErrors.mjs'

const levels = ['off', 'on', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max']

export function descriptor(mode, options, defaultValue) {
  const supported = levels.filter(value => options.includes(value))
  return { mode, options: supported, ...(supported.includes(defaultValue) && { default: defaultValue }),
    supported: supported.some(value => value !== 'off') }
}

// Pick from the model's advertised choices. Disabling may be unavailable,
// and a binary model can only switch between its two states.
function closestOption(options, intent) {
  if (!options.length) return undefined
  if (intent === 'none' || intent === 'exhaustion-recovery') return options[0]
  const enabled = options.filter(option => option !== 'off')
  const low = enabled.includes('low') ? 'low' : enabled[0]
  if (intent === 'low') return low
  if (intent === 'more') {
    const higher = enabled.slice(enabled.indexOf(low) + 1)
    return higher.includes('medium') ? 'medium' : higher[0] ?? low
  }
}

export function withAttachmentParts(messages, parts) {
  if (!parts.length) return messages
  // Native tool continuations end with tool results. Attach media to the
  // original author message, not to an assistant call or a tool result.
  const index = messages.findLastIndex(message => message.role === 'user' && !message.toolMedia)
  const original = messages[index]
  if (typeof original?.content !== 'string') throw mediaError('media_invalid', 400)
  return messages.map((message, i) => i === index
    ? { ...message, content: [...parts, { type: 'text', text: original.content }] }
    : message)
}

// Only capture reasoning explicitly returned by the configured endpoint.
// This is opt-in debugging data, never part of the ordinary chat answer.
export function exposedChatReasoning(message) {
  const direct = [message.reasoning_content, message.reasoning, message.thinking]
    .find(value => typeof value === 'string' && value.trim())
  if (direct) return direct
  const details = Array.isArray(message.reasoning_details)
    ? message.reasoning_details
        .filter(part => part?.type === 'reasoning.text' && typeof part.text === 'string')
        .map(part => part.text).join('\n\n')
    : ''
  if (details) return details
  const content = typeof message.content === 'string' ? message.content : ''
  return [...content.matchAll(/<think>([\s\S]*?)(?:<\/think>|$)/gi)]
    .map(match => match[1]).join('\n\n')
}

export const MODEL_LIST_TIMEOUT = 30_000

export function endpointUrl(value) {
  let url
  try {
    url = new URL(value)
  } catch {
    throw new ProviderRequestError('Invalid LLM API URL', 400)
  }
  if (
    !['http:', 'https:'].includes(url.protocol) ||
    url.username ||
    url.password ||
    url.search ||
    url.hash
  ) {
    throw new ProviderRequestError(
      'Expected an HTTP or HTTPS API base URL',
      400
    )
  }
  return url.href.replace(/\/+$/, '')
}

export function sameEndpoint(left, right) {
  try {
    return Boolean(left && right && endpointUrl(left) === endpointUrl(right))
  } catch {
    return false
  }
}

export default class BaseProvider {
  constructor(apiUrl, apiKey) {
    this.url = new URL(apiUrl)
    this.apiKey = apiKey
    this.options = {
      // The SDKs require a credential at construction. Each adapter removes its
      // auth header on keyless requests, including those to local model servers.
      apiKey: apiKey || 'unused',
      timeout: 300_000,
      maxRetries: 0,
      fetchOptions: { redirect: 'error' },
    }
  }

  async listModelEntries(options) {
    const first = await this.firstModelPage(options)
    const entries = new Map()
    for await (const page of first.iterPages()) {
      if (!Array.isArray(page.body?.data)) {
        throw new ProviderRequestError(
          'Invalid model list returned by the endpoint'
        )
      }
      for (const model of page.data) {
        if (typeof model?.id !== 'string' || !model.id.trim()) {
          throw new ProviderRequestError(
            'The endpoint returned an invalid model ID'
          )
        }
        entries.set(model.id, model)
      }
    }
    return [...entries.values()]
  }

  static modelCapability() { return undefined }

  static reasoningOptions(capability) {
    if (!capability?.supported || !Array.isArray(capability.options)) return []
    return levels.filter(value => capability.options.includes(value))
  }

  // Only adapters that accept a numeric budget use this setting.
  thinkingBudget(reasoning) {
    const limits = this.limits ?? DEFAULT_LIMITS
    return reasoning === 'more' ? limits.escalatedThinkingTokens : limits.thinkingTokens
  }

  reasoningParameters(input) {
    if (!input.reasoning || input.reasoning === 'default') return {}
    const capability = this.capabilityForModel?.(input.model) ?? this.constructor.modelCapability(input.model)
    const option = closestOption(this.constructor.reasoningOptions(capability), input.reasoning)
    if (!option) return {}
    return {
      ...this.reasoningControls(option, capability, input),
      ...(input.reasoning === 'exhaustion-recovery' && { strictReasoning: true }),
    }
  }

  cleanText(text, preserveWhitespace = false) {
    if (preserveWhitespace) {
      return text
        // Remove a leading reasoning wrapper, not literal tags in generated
        // source (for example inside a verbatim environment).
        .replace(/^\s*<think>[\s\S]*?<\/think>/i, '')
        .replace(/^\s*<think>[\s\S]*/i, '')
    }
    return text
      .replace(/<think>[\s\S]*?<\/think>\s*/gi, '')
      .replace(/<think>[\s\S]*/gi, '')
      .trim()
  }
}
