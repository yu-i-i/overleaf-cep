import OpenAITransport from './OpenAITransport.mjs'
import { descriptor } from './BaseProvider.mjs'

export function ollamaReasoning(data) {
  // Older Ollama versions report thinking support without a value list. That
  // alone does not establish whether the model accepts false or named levels.
  if (!Array.isArray(data?.thinking?.values)) {
    return Array.isArray(data?.capabilities) && !data.capabilities.includes('thinking')
      ? descriptor('effort', []) : undefined
  }
  const convert = value => value === true ? 'on' : value === false || value === 'none' ? 'off' : value
  return descriptor('effort', data.thinking.values.map(convert), convert(data.thinking.default))
}

export default class OllamaProvider extends OpenAITransport {

  async modelReasoning(entries, options = {}) {
    const url = new URL(this.url)
    url.pathname = url.pathname.replace(/\/+$/, '').replace(/\/v1$/, '') + '/api/show'
    const probe = async ({ id }) => {
      try {
        const response = await fetch(url.href, {
          method: 'POST', redirect: 'error', signal: AbortSignal.any([options.signal, AbortSignal.timeout(5000)].filter(Boolean)),
          headers: { 'Content-Type': 'application/json', ...(this.apiKey && { Authorization: `Bearer ${this.apiKey}` }) },
          body: JSON.stringify({ model: id }),
        })
        if (!response.ok) return []
        const capability = ollamaReasoning(await response.json())
        return capability ? [[id, capability]] : []
      } catch { return [] }
    }
    const results = []
    for (let i = 0; i < entries.length && !options.signal?.aborted; i += 4) {
      results.push(...(await Promise.all(entries.slice(i, i + 4).map(probe))).flat())
    }
    return Object.fromEntries(results)
  }
}
