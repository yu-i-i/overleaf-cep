import { z } from 'zod'
import { DEFAULT_REASONING, reasoningChoices } from '../../common/reasoning-settings.mjs'
import { providerIds } from '../../common/providers.mjs'
import { validReviewAnswerBudget } from '../../common/review-limits.mjs'
import { LIMITS, LIMIT_KEYS } from '../../common/advanced-limits.mjs'

const limitFields = Object.fromEntries(LIMIT_KEYS.map(key => {
  const { min, max } = LIMITS[key]
  return [key, z.number().int().min(min).max(max).optional()]
}))

const reasoningSettingsSchema = z.object(Object.fromEntries(
  Object.keys(DEFAULT_REASONING).map(activity => [
    activity, z.enum(reasoningChoices(activity)).optional(),
  ])
)).strict()

const reasoningOption = z.enum(['off', 'on', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'])
const reasoningCatalogSchema = z.object({
  apiUrl: z.string(),
  provider: z.enum(providerIds),
  models: z.array(z.object({
    id: z.string().min(1),
    capability: z.object({
      mode: z.enum(['effort', 'adaptive', 'manual', 'budget']),
      options: z.array(reasoningOption).max(8),
      default: reasoningOption.optional(),
      supported: z.boolean(),
    }),
  })),
}).nullable().optional()

// Site and account rubrics have the same limits and validation rules.
const rubricSchema = z.object({
  id: z.string().min(1).max(200),
  name: z.string().max(200),
  guidelines: z.string().max(20000).default(''),
  scanPatterns: z.string().max(4000).default('').refine(text => {
    for (const raw of text.split('\n')) {
      const sep = raw.indexOf('::')
      const body = (sep === -1 ? raw : raw.slice(sep + 2)).trim()
      if (!body) continue
      try {
        // eslint-disable-next-line no-new
        new RegExp(body, 'i')
      } catch {
        return false
      }
    }
    return true
  }, 'Invalid rubric scan pattern'),
})

export const llmSettingsSchema = z.object({
  authorPreferences: z.string().max(4000).optional(),

  llmApiUrl: z.string().optional(),
  provider: z.enum([...providerIds, '']).optional(),
  llmApiKey: z.string().optional(),

  allowedModels: z.array(z.string().trim().min(1)).optional(),
  availableModels: z.array(z.string().trim().min(1)).optional(),
  reasoningCatalog: reasoningCatalogSchema,
  reasoningSettings: reasoningSettingsSchema.optional(),

  providerWebSearchEnabled: z.boolean().optional(),
  completionModel: z.string().optional(),

  complianceRubrics: z.array(rubricSchema).max(50).transform(rows => rows.filter(row => row.name.trim())).optional(),

  limits: z.object(limitFields).strict().optional(),
  // Older settings pages submit these individually.
  documentContextBytes: limitFields.documentContextBytes,
  maxContextTokens: z.number().transform(n => Math.min(LIMITS.maxContextTokens.max, Math.max(LIMITS.maxContextTokens.min, Math.trunc(n)))).optional(),
  reviewMaxTokens: z.number().refine(validReviewAnswerBudget, 'Invalid review answer budget').optional(),

  completionEnabled: z.boolean().optional(),
  reviewEnabled: z.boolean().optional(),
})
