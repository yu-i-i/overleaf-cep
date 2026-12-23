import { resolveLimits } from '../../common/advanced-limits.mjs'
import { DEFAULT_REASONING, reasoningOverrides } from '../../common/reasoning-settings.mjs'
import { configuredProvider, supportsProviderWebSearch } from '../../common/providers.mjs'
import { sameEndpoint } from './providers/BaseProvider.mjs'
import { matchingReasoningCatalog } from './LLMReasoning.mjs'

// The inline choice is independent of the chat checklist. Resolve old
// placeholders to a concrete model and preserve an explicit opt-out.
export function storedCompletionModel({ completionModel, availableModels, allowedModels }) {
  if (completionModel && completionModel !== '__disabled__') return completionModel
  return availableModels?.[0] || allowedModels?.[0] || ''
}

export function completionPreference(settings, fallback = true) {
  return settings.completionModel !== '__disabled__' && (settings.completionEnabled ?? fallback)
}

export function siteSearchEnabled(settings) {
  return !!settings.allowedModels?.length && settings.providerWebSearchEnabled === true &&
    supportsProviderWebSearch(settings.provider, settings.llmApiUrl)
}

// A missing setting inherits the site value. Connection-bound fields are
// never inherited from a different provider. Explicit false and empty arrays
// or model selections are preserved.
export function resolvePersonalSettings(admin, own) {
  const hasOwnConnection = !!own.llmApiUrl
  const llmApiUrl = own.llmApiUrl || admin.llmApiUrl || ''
  const provider = configuredProvider(hasOwnConnection ? own.provider : admin.provider)
  const allowedModels = own.allowedModels ?? (hasOwnConnection ? [] : admin.allowedModels ?? [])
  const availableModels = own.availableModels ?? (hasOwnConnection ? [] : admin.availableModels ?? [])
  const completionModel = hasOwnConnection || own.completionModel !== undefined
    ? own.completionModel : admin.completionModel
  return {
    isPersonal: true, llmApiUrl, provider,
    allowedModels, availableModels,
    reasoningSettings: {
      ...DEFAULT_REASONING, ...reasoningOverrides(admin.reasoningSettings),
      ...reasoningOverrides(own.reasoningSettings, admin.reasoningSettings),
    },
    reasoningCatalog: hasOwnConnection || own.reasoningCatalog !== undefined
      ? matchingReasoningCatalog(own.reasoningCatalog, llmApiUrl, provider) : admin.reasoningCatalog,
    providerWebSearchEnabled: supportsProviderWebSearch(provider, llmApiUrl) &&
      (own.providerWebSearchEnabled ?? siteSearchEnabled(admin)),
    ...resolveLimits(own, admin),
    complianceRubrics: own.complianceRubrics ?? admin.complianceRubrics ?? [],
    completionModel: storedCompletionModel({ completionModel, availableModels, allowedModels }),
    completionEnabled: completionPreference(own, completionPreference(admin)),
    reviewEnabled: own.reviewEnabled ?? (admin.reviewEnabled !== false),
    authorPreferences: own.authorPreferences ?? admin.authorPreferences ?? '',
  }
}

// The system key may only be used with the same provider and its configured
// models. Selecting an alternative provider or models requires personal
// credentials (or an endpoint that does not require authentication).
export function canUseSharedKey(admin, personal) {
  const inline = storedCompletionModel(personal)
  return !!admin.provider && sameEndpoint(admin.llmApiUrl, personal.llmApiUrl) &&
    admin.provider === personal.provider &&
    personal.allowedModels.every(model => admin.allowedModels.includes(model)) &&
    (!inline || inline === admin.completionModel || admin.allowedModels.includes(inline))
}

export function featureFlags(settings) {
  // Chat is available whenever the connection has a selected model.
  // Keep the API flag for editor clients, never read it as a preference.
  const ready = !!(settings.provider && settings.llmApiUrl && settings.allowedModels?.length)
  return {
    chatEnabled: ready,
    completionEnabled: ready && completionPreference(settings),
    reviewEnabled: ready && settings.reviewEnabled !== false,
  }
}

export function modelIdForClient(settings, model) {
  return settings.isPersonal ? `personal-${model}` : model
}

export function selectChatModel(settings, requested) {
  requested ||= settings.selectedModel
  if (!requested) return settings.allowedModels[0]
  // Editors open in another tab may still send a model from the previous
  // configuration. Use the new default rather than contacting the old backend.
  const model = settings.allowedModels.find(id => modelIdForClient(settings, id) === requested)
  return model ?? settings.allowedModels[0]
}

export function selectCompletionModel(settings) {
  if (!featureFlags(settings).completionEnabled) return undefined
  return storedCompletionModel(settings) || undefined
}
