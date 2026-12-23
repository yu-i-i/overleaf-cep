import { ProviderRequestError } from '../LLMErrors.mjs'

// Some compatible servers expose reasoning as a leading <think> block in
// content rather than as a separate field. Buffer only possible tag prefixes,
// including tags split between chunks. The native message stays unchanged.
function contentStream(onDelta) {
  let mode = 'prefix'
  let pending = ''
  const emit = (key, value) => { if (value) onDelta({ [key]: value }) }
  return {
    push(text) {
      pending += text
      if (mode === 'prefix') {
        const candidate = pending.trimStart().toLowerCase()
        if (candidate.startsWith('<think>')) {
          pending = pending.trimStart().slice(7)
          mode = 'reasoning'
        } else if ('<think>'.startsWith(candidate) && pending.length < 64) return
        else mode = 'text'
      }
      if (mode === 'reasoning') {
        const close = pending.toLowerCase().indexOf('</think>')
        if (close >= 0) {
          emit('reasoning', pending.slice(0, close))
          pending = pending.slice(close + 8)
          mode = 'text'
        } else {
          let keep = Math.min(7, pending.length)
          while (keep && !'</think>'.startsWith(pending.slice(-keep).toLowerCase())) keep--
          emit('reasoning', pending.slice(0, pending.length - keep))
          pending = pending.slice(pending.length - keep)
          return
        }
      }
      if (mode === 'text') {
        emit('text', pending)
        pending = ''
      }
    },
    flush() {
      emit(mode === 'reasoning' ? 'reasoning' : 'text', pending)
      pending = ''
    },
  }
}

// Collect native SSE deltas exactly once. Never expose partial tool arguments
// as chat text or execute them before a completed response is validated.
export async function collectChatCompletion(stream, onDelta) {
  const data = { choices: [] }
  const message = { role: 'assistant', content: '', tool_calls: [] }
  const calls = new Map()
  let finishReason
  let received = false
  const content = contentStream(onDelta)
  try {
    for await (const chunk of stream) {
      received = true
      if (chunk.error) throw new ProviderRequestError('The provider interrupted the chat stream.')
      for (const key of ['id', 'model', 'usage', 'timings']) if (chunk[key] != null) data[key] = chunk[key]
      const choice = chunk.choices?.find(choice => choice.index === 0) ?? chunk.choices?.[0]
      if (!choice) continue
      const delta = choice.delta || {}
      if (typeof delta.content === 'string') {
        message.content += delta.content
        content.push(delta.content)
      }
      if (typeof delta.refusal === 'string') message.refusal = (message.refusal || '') + delta.refusal
      // Compatible servers choose different names for exposed reasoning.
      const reasoningKey = ['reasoning_content', 'reasoning', 'thinking'].find(key => typeof delta[key] === 'string')
      if (reasoningKey) {
        message[reasoningKey] = (message[reasoningKey] || '') + delta[reasoningKey]
        onDelta({ reasoning: delta[reasoningKey] })
      }
      if (Array.isArray(delta.reasoning_details)) {
        message.reasoning_details = [...(message.reasoning_details || []), ...delta.reasoning_details]
        if (!reasoningKey) for (const part of delta.reasoning_details) {
          if (part?.type === 'reasoning.text' && typeof part.text === 'string') onDelta({ reasoning: part.text })
        }
      }
      for (const part of delta.tool_calls || []) {
        if (!Number.isSafeInteger(part.index) || part.index < 0 || part.index >= 64) throw new ProviderRequestError('Invalid streamed tool call index.')
        let call = calls.get(part.index)
        if (!call) {
          call = { type: 'function', function: { name: '', arguments: '' } }
          calls.set(part.index, call)
        }
        if (part.id) call.id = part.id
        if (part.type) call.type = part.type
        if (typeof part.function?.name === 'string') call.function.name += part.function.name
        if (typeof part.function?.arguments === 'string') call.function.arguments += part.function.arguments
      }
      if (choice.finish_reason != null) finishReason = choice.finish_reason
    }
    content.flush()
    if (!finishReason) throw new ProviderRequestError('The model stream ended before completion.')
    message.tool_calls = [...calls.entries()].sort(([a], [b]) => a - b).map(([, call]) => call)
    data.choices = [{ index: 0, message, finish_reason: finishReason }]
    return data
  } catch (error) {
    if (received) error.streamStarted = true
    throw error
  }
}

export async function streamChatCompletion(client, body, options, onDelta) {
  if (!onDelta) return client.chat.completions.create(body, options)
  let stream
  let includeUsage = true
  for (;;) {
    try {
      stream = await client.chat.completions.create({ ...body, stream: true, ...(includeUsage && { stream_options: { include_usage: true } }) }, options)
      break
    } catch (error) {
      // Retry only explicit parameter rejections, before a stream starts.
      if (includeUsage && [400, 422].includes(error.status) && /stream_options/i.test(error.param || error.message)) {
        includeUsage = false
        continue
      }
      if ([400, 422, 501].includes(error.status) && (error.param === 'stream' || /stream(?:ing)?.*(?:unsupported|not supported|not implemented)|(?:unsupported|not supported).*stream/i.test(error.message || ''))) {
        return client.chat.completions.create(body, options)
      }
      throw error
    }
  }
  // Some compatible endpoints ignore stream:true. Accept their ordinary
  // response without making a second request or executing a call twice.
  if (!stream?.[Symbol.asyncIterator] && Array.isArray(stream?.choices)) return stream
  return collectChatCompletion(stream, onDelta)
}

export async function streamAnthropicMessage(client, body, options, onDelta) {
  if (!onDelta) return client.messages.create(body, options)
  let received = false
  try {
    const stream = client.messages.stream(body, options)
    stream.on('streamEvent', event => {
      received = true
      if (event.type !== 'content_block_delta') return
      if (event.delta.type === 'text_delta') onDelta({ text: event.delta.text })
      if (event.delta.type === 'thinking_delta') onDelta({ reasoning: event.delta.thinking })
    })
    // SDK assembles partial JSON, signed thinking and server tool blocks.
    return await stream.finalMessage()
  } catch (error) {
    if (received) error.streamStarted = true
    throw error
  }
}

export async function streamResponse(client, body, options, onDelta) {
  if (!onDelta) return client.responses.create(body, options)
  let received = false
  try {
    const stream = await client.responses.create({ ...body, stream: true }, options)
    if (!stream?.[Symbol.asyncIterator] && Array.isArray(stream?.output)) return stream
    let final
    for await (const event of stream) {
      received = true
      if (event.type === 'response.output_text.delta') onDelta({ text: event.delta })
      if (event.type === 'response.reasoning_summary_text.delta') onDelta({ reasoning: event.delta })
      if (['response.completed', 'response.incomplete', 'response.failed'].includes(event.type)) final = event.response
      if (event.type === 'error') throw new ProviderRequestError('The provider interrupted the response stream.')
    }
    if (!final) throw new ProviderRequestError('The model stream ended before completion.')
    return final
  } catch (error) {
    if (received) error.streamStarted = true
    throw error
  }
}
