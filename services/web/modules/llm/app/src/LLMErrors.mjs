export class ProviderRequestError extends Error {
  constructor(message, status = 502) {
    super(message)
    this.status = status
  }
}

export function mediaError(code, status) {
  return Object.assign(new ProviderRequestError(code, status), { mediaCode: code })
}

export function providerErrorStatus(error) {
  if (
    error.name === 'TimeoutError' ||
    ['APIConnectionTimeoutError', 'APIUserAbortError'].includes(
      error.constructor.name
    )
  ) {
    return 504
  }
  return Number.isInteger(error.status) &&
    error.status >= 400 &&
    error.status <= 599
    ? error.status
    : 502
}

export function providerErrorDetails(error) {
  const detail = error.error?.error || error.error || error
  return {
    message: String((typeof detail === 'string' ? detail : detail.message) || error.message),
    type: detail.type || '',
    code: detail.code || '',
  }
}

// Log only selected diagnostic fields, not SDK request objects, headers or
// arbitrary response bodies. Provider messages may echo credentials.
export function providerErrorLogDetails(error, secrets = []) {
  const detail = providerErrorDetails(error)
  const redact = (value, limit = 2000) => {
    if (typeof value !== 'string') return undefined
    let text = value
    for (const secret of secrets) {
      if (typeof secret === 'string' && secret) text = text.split(secret).join('[redacted]')
    }
    return text
      .replace(/\bBearer\s+[^\s,;"']+/gi, 'Bearer [redacted]')
      .replace(/\b(?:sk|key)-[A-Za-z0-9_-]{8,}/g, '[redacted]')
      .slice(0, limit)
  }
  return {
    name: redact(error.name, 100),
    message: redact(detail.message),
    code: redact(detail.code, 200),
    type: redact(detail.type, 200),
    stack: redact(error.stack, 4000),
  }
}

export function isModelUnavailable(error) {
  const { code, message } = providerErrorDetails(error)
  return (
    code === 'model_not_found' ||
    (error.status === 404 && /\bmodel\b/i.test(message))
  )
}

// Only report an overflow when the provider explicitly indicates one. A
// character budget is not a reliable estimate of a model's context window.
export function isContextLimitExceeded(error) {
  const { code, type, message } = providerErrorDetails(error)
  return [code, type].some(value => ['context_length_exceeded', 'exceed_context_size'].includes(value)) ||
    ([400, 413, 422].includes(error.status) && /\b(?:prompt is too long|maximum context length|context (?:window|length|size) (?:exceeded|limit exceeded)|exceed(?:s|ed)? (?:the )?(?:maximum )?context (?:window|length|size))\b/i.test(message))
}
