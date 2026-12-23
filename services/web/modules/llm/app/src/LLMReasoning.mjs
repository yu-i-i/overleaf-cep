import { sameEndpoint } from './providers/BaseProvider.mjs'

// Metadata belongs to the scanned connection, not to the model ID alone.
// Arrays also allow model IDs containing dots or dollar signs in MongoDB.
export function matchingReasoningCatalog(catalog, url, type) {
  return type && catalog && sameEndpoint(catalog.apiUrl, url) &&
    catalog.provider === type && Array.isArray(catalog.models)
    ? catalog : null
}

export function capabilityForModel(settings, model) {
  return matchingReasoningCatalog(settings.reasoningCatalog, settings.llmApiUrl, settings.provider)
    ?.models.find(entry => entry.id === model)?.capability
}

export function savedReasoningCatalog(submitted, previous, url, type, availableModels, keyChanged = false) {
  const candidate = submitted === undefined ? (keyChanged ? null : previous) : submitted
  const catalog = matchingReasoningCatalog(candidate, url, type)
  if (!catalog) return null
  const ids = new Set(availableModels || [])
  return { ...catalog, models: catalog.models.filter(entry => ids.has(entry.id)) }
}
