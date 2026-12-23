import OpenAITransport from './OpenAITransport.mjs'

export default class VLLMProvider extends OpenAITransport {
  static strictToolCalls = true

  // Model discovery cannot enumerate levels. Try these controls and handle
  // explicit rejections below, including for previously saved catalogs.
  static reasoningOptions(capability) {
    return capability?.supported ? ['off', 'low', 'medium'] : []
  }

  reasoningControls(option, _capability, input) {
    const controls = super.reasoningControls(option)
    if (['pdf_conversion', 'attachment_intent'].includes(input.reasoningPurpose)) {
      // A template can override the endpoint's interpretation of "none".
      // Retain at least one requested control on compatible-server retries.
      controls.disableThinking = option === 'off'
      // Only the text classifier may fall back to default effort.
      controls.strictReasoning = input.reasoningPurpose === 'pdf_conversion'
    }
    if (input.reasoningPurpose === 'pdf_review' || input.reasoning === 'exhaustion-recovery') {
      controls.thinkingTokenBudget = this.thinkingBudget(input.reasoning)
    }
    return controls
  }

  // One provider instance per turn. A rejection of "none" for a model
  // says nothing about "low", other models, or future requests.
  rejectedEfforts = new Set()

  addReasoningParameters(body, config) {
    super.addReasoningParameters(body, config)
    if (config.disableThinking && !this.templateUnavailable) {
      body.chat_template_kwargs = { enable_thinking: false }
    }
    const { thinkingTokenBudget, maxTokens } = config
    if (!this.thinkingBudgetUnavailable && Number.isSafeInteger(thinkingTokenBudget) && thinkingTokenBudget > 0 && maxTokens > thinkingTokenBudget) {
      body.thinking_token_budget = thinkingTokenBudget
    }
    if (body.reasoning_effort && (!config.strictReasoning || body.thinking_token_budget || body.chat_template_kwargs) &&
        this.rejectedEfforts.has(JSON.stringify([body.model, body.reasoning_effort]))) {
      delete body.reasoning_effort
    }
  }

  rejectReasoningParameter(body, err, strictReasoning) {
    if (body.chat_template_kwargs && [400, 422].includes(err.status) &&
        /chat_template_kwargs|enable_thinking/i.test([err.param, err.message].join(' '))) {
      if (strictReasoning && !body.reasoning_effort) throw Object.assign(err, { mediaCode: 'reasoning_unsupported' })
      this.templateUnavailable = true
      delete body.chat_template_kwargs
      return true
    }
    if (Object.hasOwn(body, 'thinking_token_budget') && [400, 422].includes(err.status) &&
      (err.param === 'thinking_token_budget' || /thinking_token_budget/i.test(err.message))) {
      this.thinkingBudgetUnavailable = true
      delete body.thinking_token_budget
      // A recovery request must not silently lose its last thinking control.
      if (strictReasoning && !body.reasoning_effort) throw Object.assign(err, { mediaCode: 'reasoning_unsupported' })
      return true
    }
    const effort = body.reasoning_effort
    // The independent cap still protects output space if effort is rejected.
    const rejected = super.rejectReasoningParameter(body, err, strictReasoning && !body.thinking_token_budget && !body.chat_template_kwargs)
    if (rejected) this.rejectedEfforts.add(JSON.stringify([body.model, effort]))
    return rejected
  }

  reasoningControlSent(body, config) {
    if (!config.thinkingTokenBudget && !config.disableThinking) return super.reasoningControlSent(body, config)
    const controls = [
      body.reasoning_effort,
      body.chat_template_kwargs?.enable_thinking === false && 'enable_thinking=false',
      ...(body.thinking_token_budget === undefined ? [] : [`thinking_token_budget=${body.thinking_token_budget}`]),
    ].filter(Boolean)
    return { reasoningEffortSent: controls.join(', ') || null }
  }

  static modelCapability() { return { mode: 'budget', options: [], supported: true } }

  async modelReasoning(entries) {
    return Object.fromEntries(entries.map(({ id }) => [id, this.constructor.modelCapability(id)]))
  }

  async countTokens(model, text, options) {
    const url = new URL(this.url)
    url.pathname = url.pathname.replace(/\/+$/, '').replace(/\/v1$/, '') + '/tokenize'
    const result = await fetch(url.href, {
      method: 'POST', redirect: 'error', signal: AbortSignal.any([options?.signal, AbortSignal.timeout(options?.timeout || 10_000)].filter(Boolean)),
      headers: { 'Content-Type': 'application/json', ...(this.apiKey && { Authorization: `Bearer ${this.apiKey}` }) },
      body: JSON.stringify({ model, prompt: text }),
    })
    if (!result.ok) return null
    const data = await result.json()
    return Number.isSafeInteger(data.count) ? data.count : null
  }
}
