import Settings from '@overleaf/settings'
import { readUserSettings } from './LLMSettingsStore.mjs'
import { getAdminLLMSettings } from './LLMAdminController.mjs'
import { canUseSharedKey, featureFlags, resolvePersonalSettings } from './LLMSettingsResolution.mjs'
import { decryptSecret } from './LLMCrypto.mjs'

export async function getEffectiveLLMSettings(userId, { includeApiKey = true } = {}) {
  const user = await readUserSettings(userId)
  const own = user?.settings || {}
  const admin = await getAdminLLMSettings({ includeApiKey })
  const selectedModel = user?.selectedModel
  const personal = Settings.llm?.allowUserSettings && user?.useOwnSettings
  const settings = personal ? resolvePersonalSettings(admin, own) : admin
  const flags = featureFlags(settings)
  let llmApiKey
  if (includeApiKey) {
    if (personal && own.llmApiKey && own.llmApiUrl) llmApiKey = await decryptSecret(own.llmApiKey)
    else if (!personal || canUseSharedKey(admin, settings)) llmApiKey = admin.llmApiKey
  }
  return {
    ...settings, ...flags, selectedModel, isPersonal: !!personal, llmApiKey,
    webSearchAllowed: user?.webSearchAllowed !== false,
    ...(!flags.chatEnabled && { allowedModels: [], providerWebSearchEnabled: false }),
  }
}

export async function getEffectiveLLMFeatureFlags(userId) {
  const { chatEnabled, completionEnabled, reviewEnabled, completionDelayMs } = await getEffectiveLLMSettings(userId, { includeApiKey: false })
  return { chatEnabled, completionEnabled, reviewEnabled, completionDelayMs }
}
