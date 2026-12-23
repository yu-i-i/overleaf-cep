import type { DEFAULT_LIMITS } from '../../../common/advanced-limits.mjs'
import type { providers } from '../../../common/providers.mjs'
import type { DEFAULT_REASONING, reasoningChoices } from '../../../common/reasoning-settings.mjs'

export type LimitKey = keyof typeof DEFAULT_LIMITS
export type LimitValues = Record<LimitKey, number | ''>
export type ReasoningActivity = keyof typeof DEFAULT_REASONING
export type ReasoningEffort = ReturnType<typeof reasoningChoices>[number]
export type ReasoningSettings = Record<ReasoningActivity, ReasoningEffort>

export type ProviderId = keyof typeof providers | ''

export type ReasoningCatalog = {
  apiUrl: string
  provider: ProviderId
  models: { id: string; capability: {
    mode: 'effort' | 'adaptive' | 'manual' | 'budget'
    options: string[]
    default?: string
    supported: boolean
  } }[]
}

declare module '@/utils/meta' {
  interface Meta {
    'ol-llmUseOwnSettings': boolean
    'ol-provider': ProviderId
    'ol-llmApiUrl': string
    'ol-hasLlmApiKey': string
    'ol-llmAvailableModels': string[]
    'ol-llmReasoningSettings': ReasoningSettings
    'ol-llmReasoningDefaults': ReasoningSettings
    'ol-llmReasoningModels': string[]
    'ol-llmReasoningCatalog': ReasoningCatalog | null
    'ol-allowedModels': string[]
    'ol-providerWebSearchEnabled': boolean
    'ol-completionModel': string
    'ol-llmLimits': typeof DEFAULT_LIMITS
    'ol-llmLimitDefaults': typeof DEFAULT_LIMITS
    'ol-authorPreferences': string
    'ol-authorPreferencesDefault': string
    'ol-completionEnabled': boolean
    'ol-reviewEnabled': boolean
    'ol-complianceRubrics': {
      id: string
      name: string
      guidelines: string
      scanPatterns?: string
    }[]
  }
}
