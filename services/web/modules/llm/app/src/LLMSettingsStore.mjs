import { db, ObjectId, getCollectionInternal } from '../../../../app/src/infrastructure/mongodb.mjs'

// One site document and one small subdocument per user. Do not retain copies
// of provider keys or settings in process-wide caches.
const siteId = 'site'
const collection = () => getCollectionInternal('llmSettings')
// Discard obsolete provider, image-generation and prompt settings on the next save.
const obsoleteFields = new Set([
  'llmApiType', 'reviewModel', 'chatEnabled',
  'imageApiType', 'imageApiUrl', 'imageApiKey', 'imageProvider',
  'imageAllowedModels', 'imageAvailableModels', 'imageReasoningCatalog',
  'imageModel', 'imageGenerationEnabled',
  'systemPrompt', 'askAiSystemPrompt', 'errorPrompt', 'reviewSystemPrompt',
  'askAiActionPrompts', 'prompts',
])
const defined = settings => Object.fromEntries(Object.entries(settings).filter(([key, value]) => !obsoleteFields.has(key) && value !== undefined))

export async function readSiteSettings() {
  const doc = await (await collection()).findOne({ _id: siteId })
  return doc || { settings: {}, revision: 0 }
}

export async function writeSiteSettings(settings, revision) {
  try {
    const result = await (await collection()).updateOne(
      { _id: siteId, revision },
      { $set: { settings: defined(settings) }, $inc: { revision: 1 } },
      { upsert: revision === 0 }
    )
    return !!(result.matchedCount || result.upsertedCount)
  } catch (error) {
    if (error.code === 11000) return false
    throw error
  }
}

export async function readUserSettings(userId) {
  if (!userId) return null
  const doc = await db.users.findOne({ _id: new ObjectId(userId) }, { projection: { llm: 1 } })
  return doc ? doc.llm || {} : null
}

export async function writeUserSettings(userId, settings, revision) {
  const result = await db.users.updateOne(
    { _id: new ObjectId(userId), 'llm.revision': revision || { $exists: false } },
    { $set: { 'llm.settings': defined(settings), 'llm.useOwnSettings': true }, $inc: { 'llm.revision': 1 } }
  )
  return !!result.matchedCount
}

export async function disableUserSettings(userId) {
  const result = await db.users.updateOne({ _id: new ObjectId(userId) }, {
    $set: { 'llm.useOwnSettings': false }, $inc: { 'llm.revision': 1 },
  })
  return !!result.matchedCount
}

export async function writeChatPreference(userId, preference) {
  const update = 'model' in preference
    ? { 'llm.selectedModel': preference.model }
    : { 'llm.webSearchAllowed': preference.webSearchAllowed }
  const result = await db.users.updateOne({ _id: new ObjectId(userId) }, { $set: update })
  return !!result.matchedCount
}
