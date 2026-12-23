import { fileURLToPath } from 'url'
import { z } from 'zod'
import { expressify } from '@overleaf/promise-utils'
import SessionManager from '../../../../app/src/Features/Authentication/SessionManager.mjs'
import { buildDisplaySettings, getAdminLLMSettings } from './LLMAdminController.mjs'
import { llmSettingsSchema } from './LLMSettingsSchema.mjs'
import { readUserSettings, writeUserSettings, disableUserSettings, writeChatPreference } from './LLMSettingsStore.mjs'
import { personalOverrides } from './LLMSettingsOverrides.mjs'
import { getEffectiveLLMSettings } from './LLMEffectiveSettings.mjs'
import { resolveLimits, submittedLimits } from '../../common/advanced-limits.mjs'
import { supportsProviderWebSearch } from '../../common/providers.mjs'
import { resolvePersonalSettings, modelIdForClient, storedCompletionModel } from './LLMSettingsResolution.mjs'
import { reasoningModels } from './LLMProviderFactory.mjs'
import { scanModels } from './LLMModelScan.mjs'
import { savedReasoningCatalog } from './LLMReasoning.mjs'
import { endpointUrl, sameEndpoint } from './providers/BaseProvider.mjs'
import { encryptSecret, decryptSecret } from './LLMCrypto.mjs'

const llmSettingsPugPath = fileURLToPath(
  new URL('../../app/views/llm-configuration.pug', import.meta.url)
)

async function llmSettingsPage(req, res) {
  const userId = SessionManager.getLoggedInUserId(req.session)
  const user = await readUserSettings(userId)
  if (!user) return res.sendStatus(404)
  const own = user.settings || {}
  const admin = await buildDisplaySettings()
  const personal = resolvePersonalSettings(admin, own)
  res.render(llmSettingsPugPath, {
    ...personal,
    reasoningDefaults: admin.reasoningSettings,
    limits: resolveLimits(personal),
    limitDefaults: resolveLimits(admin),
    // Preserve the site preference for a switch to a supported connection.
    providerWebSearchEnabled: supportsProviderWebSearch(personal.provider, personal.llmApiUrl)
      ? personal.providerWebSearchEnabled : admin.providerWebSearchEnabled,
    reasoningModels: reasoningModels(personal),
    personal: true,
    useOwnSettings: !!user.useOwnSettings,
    hasLlmApiKey: !!(own.llmApiUrl && own.llmApiKey),
    availableModels: [...new Set([
      ...(personal.availableModels || []),
      ...personal.allowedModels,
      personal.completionModel,
    ].filter(Boolean))],
    authorPreferencesDefault: admin.authorPreferences,
  })
}

async function scanUserModels(req, res) {
  const userId = SessionManager.getLoggedInUserId(req.session)
  const user = (await readUserSettings(userId))?.settings || {}
  const url = req.body?.apiUrl ?? user?.llmApiUrl
  if (!req.body?.apiKey && !(user?.llmApiKey && sameEndpoint(url, user.llmApiUrl))) {
    const admin = await getAdminLLMSettings()
    if (admin.provider && sameEndpoint(url, admin.llmApiUrl) &&
        (req.body?.provider ?? admin.provider) === admin.provider) {
      return scanModels(res, req.body, admin)
    }
  }
  return scanModels(res, req.body, {
    llmApiUrl: user?.llmApiUrl,
    provider: user?.provider,
    llmApiKey: await decryptSecret(user?.llmApiKey),
  })
}

const personalSchema = llmSettingsSchema.extend({
  useOwnLLMSettings: z.literal(true),
  llmApiUrl: z.string().trim().min(1),
})

async function saveLLMSettings(req, res) {
  const userId = SessionManager.getLoggedInUserId(req.session)
  if (req.body?.useOwnLLMSettings === false) {
    if (!await disableUserSettings(userId)) return res.sendStatus(404)
    return res.json({ success: true })
  }
  const input = personalSchema.safeParse(req.body)
  if (!input.success) {
    return res.status(400).json({ success: false, error: 'Invalid LLM settings' })
  }
  const data = input.data
  let llmApiUrl
  try {
    llmApiUrl = endpointUrl(data.llmApiUrl)
  } catch (err) {
    return res.status(400).json({ success: false, error: err.message })
  }
  if (!data.provider) return res.status(400).json({ error: 'Select a provider for each connection' })
  const user = await readUserSettings(userId)
  if (!user) return res.sendStatus(404)
  const allowedModels = [...new Set(data.allowedModels || [])]
  const old = user.settings || {}
  const admin = await getAdminLLMSettings({ includeApiKey: false })
  const availableModels = [...new Set([...(data.availableModels || []), ...allowedModels])]
  const update = {
    ...old,
    llmApiUrl,
    provider: data.provider,
    allowedModels,
    availableModels,
    reasoningSettings: data.reasoningSettings ?? old.reasoningSettings,
    reasoningCatalog: savedReasoningCatalog(data.reasoningCatalog, old.reasoningCatalog ?? admin.reasoningCatalog,
      llmApiUrl, data.provider, availableModels, !!data.llmApiKey?.trim()),
    authorPreferences: data.authorPreferences ?? old.authorPreferences ?? admin.authorPreferences,
    complianceRubrics: data.complianceRubrics ?? old.complianceRubrics,
    providerWebSearchEnabled: supportsProviderWebSearch(data.provider, llmApiUrl)
      ? data.providerWebSearchEnabled ?? old.providerWebSearchEnabled : undefined,
    ...submittedLimits(data, old, admin),
    completionEnabled: data.completionModel === '__disabled__' ? false : data.completionEnabled ?? old.completionEnabled,
    reviewEnabled: data.reviewEnabled ?? old.reviewEnabled,
    completionModel: storedCompletionModel({ ...data, availableModels, allowedModels }),
    llmApiKey: data.llmApiKey?.trim() ? await encryptSecret(data.llmApiKey.trim())
      : sameEndpoint(llmApiUrl, old.llmApiUrl) && (!old.provider || old.provider === data.provider) ? old.llmApiKey : undefined,
  }
  // Keep only overrides; the encrypted key is retained only with its original
  // connection. A revision prevents overwriting a concurrent settings save.
  if (!await writeUserSettings(userId, personalOverrides(update, admin), user.revision)) {
    return res.status(409).json({ success: false, error: 'LLM settings changed' })
  }
  res.json({ success: true })
}

const chatPreference = z.union([
  z.object({ model: z.string() }).strict(),
  z.object({ webSearchAllowed: z.boolean() }).strict(),
])

async function saveChatPreference(req, res) {
  const userId = SessionManager.getLoggedInUserId(req.session)
  const input = chatPreference.safeParse(req.body)
  if (!input.success) return res.status(400).json({ error: 'Invalid chat preference' })
  if ('model' in input.data) {
    const { model } = input.data
    const settings = await getEffectiveLLMSettings(userId, { includeApiKey: false })
    if (!settings.allowedModels.some(id => modelIdForClient(settings, id) === model)) {
      return res.status(400).json({ error: 'Invalid model' })
    }
  }
  if (!await writeChatPreference(userId, input.data)) return res.sendStatus(404)
  res.json({ success: true })
}

export default {
  llmSettingsPage: expressify(llmSettingsPage),
  saveChatPreference: expressify(saveChatPreference),
  scanUserModels: expressify(scanUserModels),
  saveLLMSettings: expressify(saveLLMSettings),
}
