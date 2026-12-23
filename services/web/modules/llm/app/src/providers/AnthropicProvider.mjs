import Anthropic from '@anthropic-ai/sdk'
import BaseProvider, { descriptor, withAttachmentParts } from './BaseProvider.mjs'
import { mediaError, ProviderRequestError, providerErrorDetails } from '../LLMErrors.mjs'
import { streamAnthropicMessage } from './LLMStreaming.mjs'
import { attachmentParts } from '../LLMPdfAttachment.mjs'
import { MAX_HOSTED_SEARCH_CALLS, annotatedText, citationSources, searchUnsupported } from '../LLMNativeSearch.mjs'

const levels = ['minimal', 'low', 'medium', 'high', 'xhigh', 'max']
export function anthropicReasoning(model) {
  const thinking = model?.capabilities?.thinking
  if (thinking?.supported === false) return descriptor('adaptive', [])
  if (thinking?.supported !== true || !thinking.types) return undefined
  const enabled = type => thinking.types[type]?.supported === true
  const options = enabled('disabled') ? ['off'] : []
  if (enabled('adaptive')) {
    const effort = model.capabilities.effort
    const supported = levels.filter(level => effort?.[level]?.supported === true)
    return descriptor('adaptive', [...options, ...(supported.length ? supported : ['on'])])
  }
  if (enabled('enabled')) return descriptor('manual', [...options, 'on'])
  return undefined
}



// The workflow uses a provider-independent tool-result message. Claude
// requires these results as content blocks in a user message, in the same
// order as the tool calls. Assistant blocks are replayed unchanged.
function anthropicMessages(messages) {
  const result = []
  for (const message of messages) {
    if (message.role !== 'tool') {
      if (message.toolMedia) {
        const parts = [{ type: 'text', text: message.content }, { type: 'image', source: { type: 'base64', media_type: message.toolMedia.type, data: message.toolMedia.base64 } }]
        const last = result.at(-1)
        if (last?.role === 'user' && Array.isArray(last.content)) last.content.push(...parts)
        else result.push({ role: 'user', content: parts })
      } else result.push(message)
      continue
    }
    const block = { type: 'tool_result', tool_use_id: message.tool_call_id,
      content: message.content, ...(message.isError && { is_error: true }) }
    const last = result.at(-1)
    if (last?.role === 'user' && Array.isArray(last.content) && last.content.every(part => part.type === 'tool_result')) {
      last.content.push(block)
    } else result.push({ role: 'user', content: [block] })
  }
  return result
}

export default class AnthropicProvider extends BaseProvider {
  constructor(apiUrl, apiKey) {
    super(apiUrl, apiKey)
    this.client = new Anthropic({
      ...this.options,
      // The SDK adds /v1 to the configured API root.
      baseURL: apiUrl.replace(/\/v1$/, ''),
      authToken: null,
      defaultHeaders: apiKey ? {} : { 'x-api-key': null },
    })
  }

  reasoningControls(option, capability, { reasoning }) {
    const controls = { reasoningEffort: option === 'off' ? 'none' : option, reasoningMode: capability.mode }
    if (capability.mode === 'manual' && option === 'on') {
      controls.thinkingTokenBudget = this.thinkingBudget(reasoning)
    }
    return controls
  }

  firstModelPage(options) {
    return this.client.models.list({}, options)
  }

  async modelReasoning(entries) {
    return Object.fromEntries(entries.flatMap(model => {
      const capability = anthropicReasoning(model)
      return capability ? [[model.id, capability]] : []
    }))
  }

  async countTokens(model, text, options) {
    const data = await this.client.messages.countTokens(
      {
        model,
        messages: [{ role: 'user', content: text }],
      },
      options
    )
    return data.input_tokens
  }

  async generate(input, options) {
    const { model, messages, maxTokens, temperature, jsonSchema, tools, toolChoice, includeReasoningTrace, reasoningEffort, reasoningMode, thinkingTokenBudget, strictReasoning = false, attachments = [], preserveWhitespace = false, onDelta, webSearch = false } = { ...input, ...this.reasoningParameters(input) }
    const system = messages
      .filter((m) => m.role === 'system')
      .map((m) => m.content)
      .join('\n\n')
    const body = {
      model,
      messages: anthropicMessages(withAttachmentParts(messages.filter(m => m.role !== 'system'), attachmentParts(attachments, ({ type, bytes }) => ({
        type: type === 'application/pdf' ? 'document' : 'image',
        source: { type: 'base64', media_type: type, data: bytes.toString('base64') },
      })))),
      max_tokens: maxTokens,
      system: system || undefined,
    }
    if (tools?.length) {
      body.tools = tools.map(({ name, description, parameters }) => ({
        name, description, input_schema: parameters,
        // Claude accepts optional properties directly. Constrain the edit
        // proposal and keep optional inspection tools outside its aggregate
        // strict-schema complexity limit.
        ...(this.url.hostname === 'api.anthropic.com' && name === 'propose_edit' && { strict: true }),
      }))
      // Forced choice is incompatible with extended thinking.
      if (toolChoice || this.url.hostname === 'api.anthropic.com') body.tool_choice = {
        type: toolChoice === 'required' && reasoningEffort === 'none' ? 'any' : 'auto',
      }
    }
    if (webSearch) {
      if (this.url.hostname !== 'api.anthropic.com') throw mediaError('web_search_unsupported', 422)
      body.tools = [...(body.tools || []), { type: 'web_search_20250305', name: 'web_search', max_uses: MAX_HOSTED_SEARCH_CALLS }]
      body.tool_choice = { type: 'auto' }
    }
    if (jsonSchema) {
      body.output_config = {
        format: { type: 'json_schema', schema: jsonSchema.schema },
      }
    }
    // Translate the workflow's provider-independent reasoning preference.
    // Leave the model's default configuration alone when no effort is requested.
    let reasoningEffortSent
    if (reasoningEffort === 'none') {
      body.thinking = { type: 'disabled' }
      if (temperature !== undefined) body.temperature = temperature
      reasoningEffortSent = 'none (thinking=disabled)'
    } else if (reasoningEffort && reasoningEffort !== 'default') {
      if (reasoningMode === 'manual') {
        if (maxTokens <= 1024) {
          if (strictReasoning) throw mediaError('reasoning_unsupported', 400)
        } else {
          // Legacy extended thinking requires at least 1024 tokens, strictly
          // less than max_tokens. Leave the majority of the budget for output.
          const budget = Math.min(maxTokens - 1, Math.max(1024, thinkingTokenBudget ?? Math.floor(maxTokens / 3)))
          body.thinking = { type: 'enabled', budget_tokens: budget }
          reasoningEffortSent = `on (thinking=enabled, budget_tokens=${budget})`
        }
      } else {
        body.thinking = { type: 'adaptive' }
        if (reasoningEffort !== 'on') body.output_config = { ...body.output_config, effort: reasoningEffort }
        reasoningEffortSent = `${reasoningEffort} (thinking=adaptive)`
      }
    }
    let data
    for (;;) {
      try {
        data = await streamAnthropicMessage(this.client, body, options, onDelta)
        break
      } catch (error) {
        if (error.streamStarted) throw error
        const searchError = webSearch ? searchUnsupported(error) : error
        if (searchError !== error) throw searchError
        // Retry only specific unsupported parameters, before any text exists.
        const { message } = providerErrorDetails(error)
        if (body.tool_choice && [400, 422].includes(error.status) &&
          /tool[_ ]choice/i.test(message) && /unsupported|not supported|not implemented|only|invalid|unknown/i.test(message)) {
          delete body.tool_choice
          continue
        }
        if (error.status !== 400) throw error
        if (body.temperature !== undefined && /temperature/i.test(message) && /not supported|unsupported|cannot|must be/i.test(message)) {
          delete body.temperature
          continue
        }
        if (strictReasoning && /thinking|reasoning|effort|budget_tokens/i.test(message)) throw Object.assign(error, { mediaCode: 'reasoning_unsupported' })
        if (strictReasoning || body.thinking?.type !== 'disabled') throw error
        if (/between_tools/i.test(message) && /thinking/i.test(message) && /disabled/i.test(message)) {
          body.thinking = { type: 'between_tools' }
          reasoningEffortSent = 'none (thinking=between_tools)'
        } else if (/thinking\.type\.disabled|thinking\.type[^\n]*disabled/i.test(message) && /not supported|cannot be disabled|always on/i.test(message)) {
          body.thinking = { type: 'adaptive' }
          body.output_config = { ...body.output_config, effort: 'low' }
          reasoningEffortSent = 'low (thinking=adaptive; disabling unsupported)'
        } else {
          throw error
        }
        delete body.temperature
        if (body.tool_choice?.type === 'any') body.tool_choice.type = 'auto'
      }
    }
    if (!Array.isArray(data?.content)) {
      throw new ProviderRequestError('The endpoint returned an invalid message')
    }
    const calls = data.content.filter(block => block.type === 'tool_use')
    const reasoningTrace = includeReasoningTrace
      ? data.content.filter(block => block.type === 'thinking' && typeof block.thinking === 'string').map(block => block.thinking).join('\n\n')
      : undefined
    return {
      id: data.id,
      model: data.model,
      ...(calls.length && {
        toolCalls: calls.map(call => ({ id: call.id, name: call.name, arguments: call.input })),
        // Includes signed thinking/redacted-thinking blocks when present.
        // Only retained for the current tool turn, never for chat history.
        assistantMessage: { role: 'assistant', content: data.content },
      }),
      ...(data.stop_reason === 'pause_turn' && { assistantMessage: { role: 'assistant', content: data.content } }),
      ...(webSearch && {
        webSearchUsed: data.content.some(block => block.type === 'server_tool_use' && block.name === 'web_search'),
        sources: citationSources(data.content.filter(block => block.type === 'text').flatMap(block => (block.citations || []).filter(citation => citation.type === 'web_search_result_location'))),
      }),
      ...(reasoningTrace && { reasoningTrace }),
      ...(includeReasoningTrace && reasoningEffortSent !== undefined && { reasoningEffortSent }),
      ...(includeReasoningTrace && temperature !== undefined && { temperatureSent: body.temperature ?? null }),
      ...(includeReasoningTrace && toolChoice && { toolChoiceSent: body.tool_choice?.type ?? null }),
      text: this.cleanText(
        data.content
          .filter((b) => b.type === 'text')
          .map((b) => webSearch ? annotatedText(b.text, (b.citations || []).filter(citation => citation.type === 'web_search_result_location')) : b.text)
          .join(''),
        preserveWhitespace
      ),
      finishReason:
        data.stop_reason === 'max_tokens' ? 'length' : data.stop_reason,
      usage: data.usage,
    }
  }
}
