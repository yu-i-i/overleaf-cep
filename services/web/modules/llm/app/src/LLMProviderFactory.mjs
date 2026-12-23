import OpenAIProvider from './providers/OpenAIProvider.mjs'
import AnthropicProvider from './providers/AnthropicProvider.mjs'
import OllamaProvider from './providers/OllamaProvider.mjs'
import VLLMProvider from './providers/VLLMProvider.mjs'
import { endpointUrl, MODEL_LIST_TIMEOUT } from './providers/BaseProvider.mjs'
import { ProviderRequestError } from './LLMErrors.mjs'
import { reasoningPlan } from './providers/ReasoningPolicy.mjs'
import { capabilityForModel, matchingReasoningCatalog } from './LLMReasoning.mjs'
import { resolveLimits } from '../../common/advanced-limits.mjs'
import { configuredProvider } from '../../common/providers.mjs'

const adapters = { openai: OpenAIProvider, anthropic: AnthropicProvider, ollama: OllamaProvider, vllm: VLLMProvider }

function adapter(settings) {
  const type = configuredProvider(settings.provider)
  if (!type) throw new ProviderRequestError('Select an AI provider in AI Settings', 400)
  return adapters[type]
}

// The current adapters either accept native PDF input or require page images.
// This is an adapter capability, not a model-name heuristic or a new setting.
export function providerRequiresPdfPages(settings) {
  return adapters[configuredProvider(settings.provider)]?.requiresPdfPages === true
}

export async function createLLMProvider(settings) {
  const Provider = adapter(settings)
  const provider = new Provider(endpointUrl(settings.llmApiUrl), settings.llmApiKey)
  provider.limits = resolveLimits(settings)
  provider.capabilityForModel = model => capabilityForModel(settings, model)
  return provider
}

export async function listProviderModels(settings, signal) {
  const provider = await createLLMProvider(settings)
  const deadline = AbortSignal.timeout(MODEL_LIST_TIMEOUT)
  const options = { signal: signal ? AbortSignal.any([signal, deadline]) : deadline, timeout: MODEL_LIST_TIMEOUT }
  const entries = await provider.listModelEntries(options)
  const reasoning = await provider.modelReasoning(entries, options)
  return { models: entries.map(model => model.id), provider: settings.provider, ...(Object.keys(reasoning).length && { reasoning }) }
}

export function modelReasoningPolicy(settings, model, operation, native = false) {
  const Provider = adapter(settings)
  const options = Provider.reasoningOptions(capabilityForModel(settings, model) ?? Provider.modelCapability(model))
  return reasoningPlan(options, operation, native, settings.reasoningSettings)
}

// Resolve fallback capabilities for saved connections without changing the
// stored scan or making a request when a settings page opens.
export function reasoningModels(settings) {
  if (!settings.provider || !settings.llmApiUrl) return []
  const Provider = adapter(settings)
  const catalog = matchingReasoningCatalog(settings.reasoningCatalog, settings.llmApiUrl, settings.provider)
  const scanned = new Map(catalog?.models.map(({ id, capability }) => [id, capability]))
  const candidates = new Set([
    ...(settings.availableModels ?? []), ...(settings.allowedModels ?? []),
  ])
  return [...candidates].filter(id => id &&
    Provider.reasoningOptions(scanned.get(id) ?? Provider.modelCapability(id)).length > 0)
}
