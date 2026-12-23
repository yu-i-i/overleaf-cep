export const providers = Object.freeze({
  openai: 'OpenAI',
  anthropic: 'Anthropic',
  ollama: 'Ollama',
  vllm: 'vLLM',
})
export const providerIds = Object.keys(providers)
export function configuredProvider(value) {
  return typeof value === 'string' && Object.hasOwn(providers, value) ? value : ''
}

// Hosted search is supported only on the official APIs. The provider
// validates individual models because scans do not advertise search.
export function supportsProviderWebSearch(provider, apiUrl) {
  try {
    const url = new URL(apiUrl)
    if (url.protocol !== 'https:' || url.port || url.username || url.password) return false
    return (provider === 'openai' && url.hostname === 'api.openai.com') ||
      (provider === 'anthropic' && url.hostname === 'api.anthropic.com')
  } catch {
    return false
  }
}
