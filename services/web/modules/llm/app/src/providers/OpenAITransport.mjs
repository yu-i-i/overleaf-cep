import OpenAI from 'openai'
import BaseProvider, { exposedChatReasoning, withAttachmentParts } from './BaseProvider.mjs'
import { mediaError, ProviderRequestError } from '../LLMErrors.mjs'
import { strictParameters, optionalToolArguments } from './StrictToolSchema.mjs'
import { streamChatCompletion, streamResponse } from './LLMStreaming.mjs'
import { attachmentParts } from '../LLMPdfAttachment.mjs'
import { MAX_HOSTED_SEARCH_CALLS, annotatedText, citationSources, searchUnsupported } from '../LLMNativeSearch.mjs'

function dataUrl({ type, bytes }) {
  return 'data:' + type + ';base64,' + bytes.toString('base64')
}

export default class OpenAITransport extends BaseProvider {
  static get requiresPdfPages() { return this.official !== true }

  constructor(apiUrl, apiKey) {
    super(apiUrl, apiKey)
    this.isOpenAI = this.constructor.official === true
    const baseURL =
      apiUrl.endsWith('/v1') ? apiUrl : `${apiUrl}/v1`
    this.client = new OpenAI({
      ...this.options,
      baseURL,
      organization: null,
      project: null,
      adminAPIKey: null,
      defaultHeaders: apiKey ? {} : { Authorization: null },
    })
  }

  firstModelPage(options) {
    return this.client.models.list(options)
  }

  async countTokens(model, text, options) {
    if (this.isOpenAI) {
      const data = await this.client.responses.inputTokens.count(
        { model, input: text },
        options
      )
      return data.input_tokens
    }
    return null
  }

  reasoningControls(option) {
    return { reasoningEffort: option === 'off' ? 'none' : option === 'on' ? 'low' : option }
  }

  addReasoningParameters(body, { reasoningEffort }) {
    if (reasoningEffort && reasoningEffort !== 'default') body.reasoning_effort = reasoningEffort
  }

  rejectReasoningParameter(body, err, strictReasoning) {
    if (body.reasoning_effort && [400, 422].includes(err.status) &&
      (err.param === 'reasoning_effort' || /reasoning_effort/i.test(err.message))) {
      if (strictReasoning) throw Object.assign(err, { mediaCode: 'reasoning_unsupported' })
      delete body.reasoning_effort
      return true
    }
    return false
  }

  reasoningControlSent(body, { reasoningEffort }) {
    return reasoningEffort && reasoningEffort !== 'default' ? { reasoningEffortSent: body.reasoning_effort ?? null } : {}
  }

  functionDefinition({ name, description, parameters, strict = true }) {
    if (!this.isOpenAI && !this.constructor.strictToolCalls) return { name, description, parameters }
    return { name, description, parameters: this.isOpenAI && strict ? strictParameters(parameters) : parameters, strict }
  }

  callArguments(name, args, tools) {
    const tool = tools?.find(tool => tool.name === name)
    if (!this.isOpenAI || !tool || tool.strict === false) return args
    return optionalToolArguments(args, tool.parameters)
  }

  async generate(input, options) {
    const config = { ...input, ...this.reasoningParameters(input) }
    const { model, messages, maxTokens, temperature, jsonSchema, tools, toolChoice, includeReasoningSummary, includeReasoningTrace, attachments = [], reasoningEffort, strictReasoning = false, preserveWhitespace = false, onDelta, webSearch = false } = config
    if (webSearch) {
      if (!this.isOpenAI) throw mediaError('web_search_unsupported', 422)
      return this.generateWithSearch({ model, messages, maxTokens, temperature, tools, toolChoice, attachments, reasoningEffort, strictReasoning, preserveWhitespace, onDelta, includeReasoningTrace }, options)
    }
    const tokenLimit = this.isOpenAI ? 'max_completion_tokens' : 'max_tokens'
    const parts = attachmentParts(attachments, file => {
      if (file.type === 'application/pdf') {
        if (this.constructor.requiresPdfPages) throw mediaError('pdf_pages_required', 422)
        return { type: 'file', file: { filename: 'attachment.pdf', file_data: dataUrl(file) } }
      }
      return { type: 'image_url', image_url: { url: dataUrl(file) } }
    })
    const body = {
      model,
      messages: withAttachmentParts(messages, parts).map(message =>
        message.role === 'tool' ? { role: 'tool', tool_call_id: message.tool_call_id, content: message.content }
          : message.toolMedia ? { role: 'user', content: [{ type: 'text', text: message.content }, { type: 'image_url', image_url: { url: `data:${message.toolMedia.type};base64,${message.toolMedia.base64}` } }] }
          : message),
      [tokenLimit]: maxTokens,
      temperature: this.isOpenAI && reasoningEffort && reasoningEffort !== 'none' && reasoningEffort !== 'default' ? undefined : temperature,
    }
    this.addReasoningParameters(body, config)
    if (tools?.length) {
      body.tools = tools.map(tool => ({ type: 'function', function: this.functionDefinition(tool) }))
      if (toolChoice) body.tool_choice = toolChoice
    }
    if (jsonSchema) {
      body.response_format = {
        type: 'json_schema',
        json_schema: { ...jsonSchema, strict: true },
      }
    }
    // Reasoning models and older compatible servers accept different parameters.
    // Adapt only to a specific parameter rejection, before any text was generated.
    let data
    for (;;) {
      try {
        data = await streamChatCompletion(this.client, body, options, onDelta)
        break
      } catch (err) {
        if (err.streamStarted) throw err
        if (body.tool_choice && [400, 422].includes(err.status) &&
          (err.param === 'tool_choice' || (/tool[_ ]choice/i.test(err.message) && /unsupported|not supported|not implemented|only|invalid|unknown/i.test(err.message)))) {
          delete body.tool_choice
          continue
        }
        if (this.rejectReasoningParameter(body, err, strictReasoning)) continue
        if (err.status !== 400) throw err
        if (err.param === 'temperature' && body.temperature !== undefined) {
          delete body.temperature
        } else if (
          err.param === tokenLimit &&
          Object.hasOwn(body, tokenLimit)
        ) {
          delete body[tokenLimit]
          body[
            tokenLimit === 'max_tokens' ? 'max_completion_tokens' : 'max_tokens'
          ] = maxTokens
        } else {
          throw err
        }
      }
    }
    const choice = data?.choices?.[0]
    const calls = choice?.message?.tool_calls
    const hasCalls = Array.isArray(calls) && calls.length > 0
    const emptyCompletion = choice?.message &&
      choice.message.content == null && choice.finish_reason === 'length'
    if (
      !emptyCompletion && !hasCalls &&
      typeof choice?.message?.content !== 'string' &&
      typeof choice?.message?.refusal !== 'string'
    ) {
      throw new ProviderRequestError(
        'The endpoint returned an invalid chat response'
      )
    }
    const details = choice.message.reasoning_details
    const reasoningSummary = includeReasoningSummary && Array.isArray(details)
      ? details
          .filter(part => part?.type === 'reasoning.summary' && typeof part.summary === 'string')
          .map(part => part.summary.trim())
          .filter(Boolean)
          .join('\n\n')
      : undefined
    const reasoningTrace = includeReasoningTrace ? exposedChatReasoning(choice.message) : undefined
    return {
      id: data.id,
      model: data.model,
      ...(hasCalls && {
        toolCalls: calls.map(call => ({ id: call.id, name: call.function?.name, arguments: this.callArguments(call.function?.name, call.function?.arguments, tools) })),
        // Replay the actual call on the next provider request. Do not turn it
        // into a prompt, or reinterpret its LaTeX arguments as text output.
        assistantMessage: {
          role: 'assistant', content: choice.message.content ?? null, tool_calls: calls,
          ...(!this.isOpenAI && typeof choice.message.reasoning_content === 'string' && { reasoning_content: choice.message.reasoning_content }),
        },
      }),
      ...(reasoningTrace && { reasoningTrace }),
      ...(includeReasoningTrace && { reasoningDiagnostics: {
        fields: Object.fromEntries(['content', 'reasoning_content', 'reasoning', 'thinking'].map(key => [key, typeof choice.message[key] === 'string' ? choice.message[key].length : null])),
        reasoningDetailTypes: Array.isArray(details) ? [...new Set(details.map(part => part?.type))] : [],
        extractedCharacters: reasoningTrace?.length ?? 0,
      } }),
      ...(includeReasoningTrace && this.reasoningControlSent(body, config)),
      ...(includeReasoningTrace && temperature !== undefined && { temperatureSent: body.temperature ?? null }),
      ...(includeReasoningTrace && toolChoice && { toolChoiceSent: body.tool_choice ?? null }),
      ...(reasoningSummary && { reasoningSummary }),
      text: this.cleanText(
        preserveWhitespace
          ? (choice.message.refusal ? '' : choice.message.content ?? '')
          : choice.message.content ?? choice.message.refusal ?? '',
        preserveWhitespace
      ),
      finishReason: choice.finish_reason,
      usage: data.usage,
      timings: data.timings && {
        inputTokens: data.timings.prompt_n,
        inputTokensPerSecond: data.timings.prompt_per_second,
        outputTokens: data.timings.predicted_n,
        outputTokensPerSecond: data.timings.predicted_per_second,
      },
    }
  }

  // Use Responses only for an explicitly enabled provider-native search turn.
  // Replay output items (including encrypted reasoning) locally; store:false
  // avoids relying on server-side stored responses or previous_response_id.
  async generateWithSearch({ model, messages, maxTokens, temperature, tools, toolChoice, attachments, reasoningEffort, strictReasoning, preserveWhitespace, onDelta, includeReasoningTrace }, options) {
    const parts = attachmentParts(attachments, file => file.type === 'application/pdf'
      ? { type: 'input_file', filename: 'attachment.pdf', file_data: dataUrl(file) }
      : { type: 'input_image', image_url: dataUrl(file), detail: 'auto' })
    const input = withAttachmentParts(messages, parts).flatMap(message => {
      if (message.responseItems) return message.responseItems
      if (message.role === 'tool') return [{ type: 'function_call_output', call_id: message.tool_call_id, output: message.content }]
      if (message.toolMedia) return [{ role: 'user', content: [
        { type: 'input_text', text: message.content },
        { type: 'input_image', image_url: `data:${message.toolMedia.type};base64,${message.toolMedia.base64}`, detail: 'auto' },
      ] }]
      return [{ role: message.role, content: Array.isArray(message.content)
        ? message.content.map(part => part.type === 'text' ? { type: 'input_text', text: part.text } : part)
        : message.content }]
    })
    const body = {
      model, input, store: false, max_output_tokens: maxTokens,
      max_tool_calls: MAX_HOSTED_SEARCH_CALLS,
      include: ['reasoning.encrypted_content'],
      tools: [...(tools || []).map(tool => ({ type: 'function', ...this.functionDefinition(tool) })), { type: 'web_search' }],
      tool_choice: toolChoice || 'auto',
    }
    if (reasoningEffort && reasoningEffort !== 'default') body.reasoning = { effort: reasoningEffort }
    if (temperature !== undefined && reasoningEffort === 'none') body.temperature = temperature
    let data
    for (;;) {
      try { data = await streamResponse(this.client, body, options, onDelta); break } catch (error) {
        if (error.streamStarted) throw error
        if ([400, 422].includes(error.status) && body.temperature !== undefined && /temperature/i.test(error.param || error.message)) { delete body.temperature; continue }
        if ([400, 422].includes(error.status) && body.reasoning && /reasoning|effort/i.test(error.param || error.message)) {
          if (strictReasoning) throw Object.assign(error, { mediaCode: 'reasoning_unsupported' })
          delete body.reasoning
          continue
        }
        throw searchUnsupported(error)
      }
    }
    if (!Array.isArray(data?.output) || !['completed', 'incomplete'].includes(data.status)) throw new ProviderRequestError('The provider did not complete the search response.')
    const calls = data.output.filter(item => item.type === 'function_call')
    const blocks = data.output.filter(item => item.type === 'message').flatMap(item => item.content || []).filter(item => item.type === 'output_text')
    const citations = blocks.flatMap(block => (block.annotations || []).filter(annotation => annotation.type === 'url_citation'))
    const text = blocks.map(block => annotatedText(block.text || '', (block.annotations || []).filter(annotation => annotation.type === 'url_citation'), true)).join('')
    const reasoningTrace = includeReasoningTrace ? data.output.filter(item => item.type === 'reasoning').flatMap(item => (item.summary || []).map(summary => summary.text || '')).join('\n') : undefined
    return {
      id: data.id, model: data.model,
      text: this.cleanText(text, preserveWhitespace),
      finishReason: data.status === 'incomplete' ? 'length' : calls.length ? 'tool_calls' : 'stop',
      usage: data.usage,
      webSearchUsed: data.output.some(item => item.type === 'web_search_call'),
      sources: citationSources(citations),
      ...(reasoningTrace && { reasoningTrace }),
      ...(calls.length && {
        toolCalls: calls.map(call => ({ id: call.call_id, name: call.name, arguments: this.callArguments(call.name, call.arguments, tools) })),
        assistantMessage: { role: 'assistant', content: '', responseItems: data.output },
      }),
    }
  }

}
