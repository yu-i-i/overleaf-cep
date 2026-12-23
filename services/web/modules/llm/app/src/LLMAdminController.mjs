import { DEFAULT_REASONING, reasoningOverrides } from '../../common/reasoning-settings.mjs'
import { storedCompletionModel, completionPreference, siteSearchEnabled } from './LLMSettingsResolution.mjs'
import { reasoningModels } from './LLMProviderFactory.mjs'
import { configuredProvider, supportsProviderWebSearch } from '../../common/providers.mjs'
import logger from '@overleaf/logger'
import { expressify } from '@overleaf/promise-utils'
import { encryptSecret, decryptSecret } from './LLMCrypto.mjs' // overleaf-lab: at-rest encryption of admin API key
import { resolveLimits, submittedLimits } from '../../common/advanced-limits.mjs'
import { llmSettingsSchema } from './LLMSettingsSchema.mjs'
import { readSiteSettings, writeSiteSettings } from './LLMSettingsStore.mjs'
import { scanModels } from './LLMModelScan.mjs'
import { matchingReasoningCatalog, savedReasoningCatalog } from './LLMReasoning.mjs'
import { endpointUrl, sameEndpoint } from './providers/BaseProvider.mjs'

export async function buildDisplaySettings() {
  const { settings } = await readSiteSettings()
  return {
    ...await effectiveSiteSettings(settings, false),
    hasLlmApiKey: !!settings.llmApiKey,
  }
}

async function adminSettingsPage(_req, res) {
  const pugPath = new URL('../../app/views/llm-configuration.pug', import.meta.url).pathname
  const settings = await buildDisplaySettings()
  res.render(pugPath, {
    ...settings, personal: false, useOwnSettings: false,
    reasoningDefaults: DEFAULT_REASONING,
    limits: resolveLimits(settings),
    reasoningModels: reasoningModels(settings),
  })
}

async function saveAdminSettings(req, res) {
  const safeBody = llmSettingsSchema.safeParse(req.body)
  if (!safeBody.success) {
    const errors = Object.fromEntries(
      safeBody.error.issues.map(issue => [
        issue.path.join('.'),
        issue.message,
      ])
    )
    logger.error(errors, 'Bad admin settings')
    return res.status(400).json({
      error: safeBody.error.issues[0].message,
    })
  }

  const {
    authorPreferences,
    llmApiUrl,
    provider,
    llmApiKey,
    allowedModels,
    availableModels,
    reasoningCatalog,
    reasoningSettings,
    providerWebSearchEnabled,
    completionModel,
    complianceRubrics,
    completionEnabled,
    reviewEnabled,
  } = safeBody.data

  const { settings: existing, revision } = await readSiteSettings()

  const previousUrl = existing.llmApiUrl
  const nextUrl = llmApiUrl ?? existing.llmApiUrl
  try {
    if (nextUrl) endpointUrl(nextUrl)
  } catch (err) {
    return res.status(400).json({ error: err.message })
  }

  const nextProvider = configuredProvider(provider ?? existing.provider)
  if (nextUrl && !nextProvider) {
    return res.status(400).json({ error: 'Select a provider for each configured connection' })
  }
  const modelSelection = {}
  if (allowedModels !== undefined || availableModels !== undefined) {
    const previous = existing.allowedModels || []
    modelSelection.allowedModels = [...new Set(allowedModels ?? previous)]
    modelSelection.availableModels = [...new Set([
      ...(availableModels ?? existing.availableModels ?? previous),
      ...modelSelection.allowedModels,
    ])]
  }

  const updatedSettings = {
    ...existing,
    authorPreferences: authorPreferences ?? existing.authorPreferences ?? '',
    llmApiUrl: nextUrl ?? '',
    provider: nextProvider,
    ...modelSelection,
    reasoningSettings: reasoningOverrides(reasoningSettings ?? existing.reasoningSettings),
    reasoningCatalog: savedReasoningCatalog(reasoningCatalog, existing.reasoningCatalog,
      nextUrl, nextProvider,
      modelSelection.availableModels ?? existing.availableModels ?? [], !!llmApiKey?.trim()),
    providerWebSearchEnabled: supportsProviderWebSearch(nextProvider, nextUrl) &&
      (providerWebSearchEnabled ?? siteSearchEnabled(existing)),
    completionModel: storedCompletionModel({ ...existing, ...modelSelection, completionModel: completionModel ?? existing.completionModel }),
    complianceRubrics: complianceRubrics ?? existing.complianceRubrics ?? [],
    ...submittedLimits(safeBody.data, existing),
    completionEnabled: completionPreference({ completionModel, completionEnabled }, completionPreference(existing)),
    reviewEnabled: reviewEnabled ?? (existing.reviewEnabled !== false),
  }

  if (llmApiKey?.trim()) {
    updatedSettings.llmApiKey = await encryptSecret(llmApiKey.trim()) // overleaf-lab: encrypt admin key at rest
  } else if (previousUrl && (!sameEndpoint(previousUrl, nextUrl) || (existing.provider && existing.provider !== nextProvider))) {
    updatedSettings.llmApiKey = null
  }

  if (!await writeSiteSettings(updatedSettings, revision)) {
    return res.status(409).json({ error: 'LLM settings changed' })
  }
  logger.info({
    llmApiUrl: !!updatedSettings.llmApiUrl,
    provider: !!updatedSettings.provider,
    hasLlmApiKey: !!updatedSettings.llmApiKey,
    allowedModels: updatedSettings.allowedModels?.length || 0,
  }, '[LLM] Admin settings updated')

  res.json({ success: true })
}

async function effectiveSiteSettings(settings, includeApiKey) {
  const llmApiUrl = settings.llmApiUrl || ''
  const provider = configuredProvider(settings.provider)
  const completionModel = storedCompletionModel(settings)
  return {
    authorPreferences: settings.authorPreferences || '',
    llmApiUrl, provider,
    ...(includeApiKey && { llmApiKey: await decryptSecret(settings.llmApiKey) }),
    allowedModels: settings.allowedModels || [],
    availableModels: [...new Set([...(settings.availableModels || []), ...(settings.allowedModels || []), completionModel].filter(Boolean))],
    reasoningSettings: { ...DEFAULT_REASONING, ...reasoningOverrides(settings.reasoningSettings) },
    reasoningCatalog: matchingReasoningCatalog(settings.reasoningCatalog, llmApiUrl, provider),
    providerWebSearchEnabled: siteSearchEnabled(settings),
    completionModel,
    complianceRubrics: Array.isArray(settings.complianceRubrics) ? settings.complianceRubrics : [],
    ...resolveLimits(settings),
    completionEnabled: completionPreference(settings),
    reviewEnabled: settings.reviewEnabled !== false,
  }
}

export async function getAdminLLMSettings({ includeApiKey = true } = {}) {
  const { settings } = await readSiteSettings()
  return effectiveSiteSettings(settings, includeApiKey)
}

async function scanAdminModels(req, res) {
  const settings = await getAdminLLMSettings()
  return scanModels(res, req.body, settings)
}

export default {
  adminSettingsPage: expressify(adminSettingsPage),
  saveAdminSettings: expressify(saveAdminSettings),
  scanAdminModels: expressify(scanAdminModels),
}
