export const providers: Readonly<{
  openai: 'OpenAI'
  anthropic: 'Anthropic'
  ollama: 'Ollama'
  vllm: 'vLLM'
}>
export const providerIds: (keyof typeof providers)[]
export function configuredProvider(value: unknown): keyof typeof providers | ''
export function supportsProviderWebSearch(provider: string, apiUrl: string): boolean
