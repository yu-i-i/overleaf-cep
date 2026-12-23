import logger from '@overleaf/logger'
import { expressify } from '@overleaf/promise-utils'
import { mediaError, providerErrorDetails, providerErrorLogDetails, providerErrorStatus, isContextLimitExceeded } from './LLMErrors.mjs'
import AuthorizationManager from '../../../../app/src/Features/Authorization/AuthorizationManager.mjs'
import TokenAccessHandler from '../../../../app/src/Features/TokenAccess/TokenAccessHandler.mjs'
import SessionManager from '../../../../app/src/Features/Authentication/SessionManager.mjs'
import Settings from '@overleaf/settings'
import { getEffectiveLLMFeatureFlags, getEffectiveLLMSettings } from './LLMEffectiveSettings.mjs'
import { modelIdForClient, selectChatModel, selectCompletionModel } from './LLMSettingsResolution.mjs'
import { createLLMProvider, modelReasoningPolicy, providerRequiresPdfPages } from './LLMProviderFactory.mjs'
import { investigateDiagnostic, readDiagnostic } from './LLMCompileFix.mjs'
import { generateInlineCompletion } from './LLMCompletion.mjs'
import { readPdfReview, readPdfReviewContext, collectPdfReview } from './LLMPdfReview.mjs'
import { compiledInspection } from './LLMCompiledInspection.mjs'
import { nativeSearchAvailable } from './LLMNativeSearch.mjs'
import { createExternalWebTools, externalWebConfiguration } from './LLMWebTools.mjs'
import sanitizeHtml from 'sanitize-html'
import { DOCUMENT_TOOL_NAMES, readDocumentSnapshot, runDocumentTools } from './LLMDocumentTools.mjs'
import { attachmentIntent, continuationPlan, processAttachment } from './LLMAttachment.mjs'
import { guardedToolText } from './LLMToolResponse.mjs'

import { readAttachments, attachmentImportContext, saveProposedAttachment, listProjectFiles, readProjectSource, saveProposedSource, prepareFileRemoval, removeProposedFile } from './LLMChatMedia.mjs'
import { readOutputObject } from './LLMStructuredResponse.mjs'
import { resolveLimits } from '../../common/advanced-limits.mjs'
import { MAX_DIAGNOSTIC_BYTES, MAX_RELATED_DIAGNOSTICS } from '../../common/compilation-report.mjs'
import { selectionActions } from '../../common/selection-actions.mjs'
import { documentChatMessages, selectionActionMessages } from './LLMPrompts.mjs'

function webConfiguration() {
  return externalWebConfiguration(process.env, Settings.apis?.linkedUrlProxy?.url)
}

// The web service returns untrusted text; never render or execute its HTML.
function htmlToText(html) {
  const blocks = /<\/?(?:article|aside|blockquote|br|div|h[1-6]|li|main|p|pre|section|table|td|th|tr|ul)\b[^>]*>/gi
  return sanitizeHtml(html.replace(blocks, '\n$&'), {
    allowedTags: [], allowedAttributes: {},
    nonTextTags: ['script', 'style', 'noscript', 'template', 'textarea', 'option'],
  }).replace(/&(amp|lt|gt);/g, entity => ({ '&amp;': '&', '&lt;': '<', '&gt;': '>' })[entity])
}

async function getModels(req, res) {
  const userId = SessionManager.getLoggedInUserId(req.session)
  const projectId = req.params.Project_id

  logger.debug(
    { projectId, userId },
    '[LLM] getModels: request received'
  )

  try {
    if (Settings.llm && !Settings.llm.enabled) {
      logger.debug({}, '[LLM] getModels: LLM disabled, returning empty')
      return res.json({ models: [] })
    }

    const settings = await getEffectiveLLMSettings(userId, { includeApiKey: false })
    if (!settings.chatEnabled) {
      return res.json({ models: [] })
    }
    const web = webConfiguration()
    const preferred = selectChatModel(settings)
    const models = settings.allowedModels.map(id => ({
      id: modelIdForClient(settings, id),
      name: id.replace(/-/g, ' ').toUpperCase(),
      isDefault: id === preferred,
      isPersonal: settings.isPersonal,
      pdfPagesRequired: providerRequiresPdfPages(settings),
      webSearch: nativeSearchAvailable(settings, id),
      externalWebAccess: !!(userId && (web.search || web.fetch)),
    }))

    logger.debug(
      { count: models.length, modelIds: models.map(m => m.id) },
      '[LLM] getModels: returning models'
    )
    res.json({ models, webSearchAllowed: userId ? settings.webSearchAllowed : null })
  } catch (error) {
    logger.error(
      { userId, projectId, err: error },
      '[LLM] Error fetching available models'
    )
    res.status(500).json({
      success: false,
      error: 'Failed to fetch available models',
    })
  }
}

async function generateStructuredResponse(provider, request, jsonSchema, options) {
  try {
    return await provider.generate({ ...request, jsonSchema }, options)
  } catch (error) {
    const { message, code } = providerErrorDetails(error)
    if (error.mediaCode === 'reasoning_unsupported' || ![400, 422].includes(error.status) ||
      !/response.format|json.schema|structured.output|output.config/i.test(message + ' ' + code)) {
      throw error
    }
    // Compatible endpoints without structured output can still follow the JSON prompt.
    return provider.generate(request, options)
  }
}

const structuredTextSchema = {
  name: 'editor_selection_action',
  schema: {
  type: 'object',
  properties: { text: { type: 'string' } },
  required: ['text'],
  additionalProperties: false,
  },
}

async function selectionAction(req, res) {
  const { action, text } = req.body
  const preset = selectionActions.find(item => item.key === action)
  if (!preset || typeof text !== 'string' || !text.length) {
  return res.status(400).json({ error: 'Invalid selection action' })
  }
  const settings = await getEffectiveLLMSettings(SessionManager.getLoggedInUserId(req.session))
  return runChat(req, res, selectionActionMessages(preset, text, settings.authorPreferences), 'popup', settings)
}

function chat(req, res) {
  return runChat(req, res, req.body.messages, req.body.selectionChat === true ? 'selection' : 'chat')
}

// Keep legacy JSON responses for older editor bundles. An opted-in chat
// streams actual completed document operations as newline-delimited JSON.
function writeChatEvent(res, event) {
  res.write(JSON.stringify(event) + '\n')
}

function streamChatEvent(req, res, event) {
  if (!req.get?.('Accept')?.includes('application/x-ndjson') || res.destroyed || res.writableEnded) return
  if (!res.headersSent) {
    res.status(200).set({
      'Content-Type': 'application/x-ndjson; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
      'X-Accel-Buffering': 'no',
      'Content-Encoding': 'identity',
    })
    res.flushHeaders()
  }
  writeChatEvent(res, event)
  res.flush?.()
}

function chatResult(res, result, status = 200) {
  if (res.destroyed || res.writableEnded) return
  if (!res.headersSent) return res.status(status).json(result)
  writeChatEvent(res, status >= 400
    ? {
      type: 'error', error: result.error, status,
      ...(result.filename && { filename: result.filename }),
      ...(result.reasoningLimitReached === true && { reasoningLimitReached: true }),
    }
    : { type: 'result', result })
  res.end()
}

async function withChatModel(req, res, run, effectiveSettings, mode) {
  const { model } = req.body
  const projectId = req.params.Project_id
  const userId = SessionManager.getLoggedInUserId(req.session)
  if (model != null && typeof model !== 'string') {
    return res.status(400).json({ error: 'Invalid model' })
  }
  if (Settings.llm && !Settings.llm.enabled) {
    return res.status(503).json({ error: 'LLM service is disabled' })
  }

  const settings = effectiveSettings || await getEffectiveLLMSettings(userId)
  if (!settings.chatEnabled) {
    return res.status(403).json({ error: 'feature_disabled', message: 'The requested feature is disabled' })
  }

  const selectedModel = selectChatModel(settings, model)
  if (!settings.llmApiUrl || !selectedModel) {
    return res.status(503).json({ error: 'No model is configured' })
  }

  const controller = new AbortController()
  const { signal } = controller
  const options = { signal }
  const cancel = () => { if (!res.writableEnded) controller.abort() }
  res.once('close', cancel)
  let inspection
  try {
    if (res.destroyed) return
    inspection = compiledInspection(req, signal, mode === 'chat' || mode === 'selection' ? detail => {
      if (detail.stage === 'inspection_started') streamChatEvent(req, res, { type: 'model_stream', delta: { inspection: detail.operation } })
      else if (['inspection_completed', 'inspection_failed'].includes(detail.stage)) streamChatEvent(req, res, { type: 'model_stream', delta: { inspectionDone: true } })
    } : undefined)
    return await run({ settings, selectedModel, options, signal, inspection })
  } catch (err) {
    if (signal.aborted) return
    const status = providerErrorStatus(err)
    const details = providerErrorDetails(err)
    const notice = err.reasoningLimitReached === true ? { reasoningLimitReached: true } : {}
    if (req.body.pdfReview !== undefined && [400, 422, 501].includes(status) && /(?:image|vision|multimodal|modality|image_url)/i.test(details.message + ' ' + details.code)) {
      return chatResult(res, { error: 'pdf_review_vision_required', status: 422, ...notice }, 422)
    }
    logger.warn({
      projectId, userId, status, model: selectedModel, provider: settings.provider,
      code: err.mediaCode, documentToolReason: err.documentToolReason,
      providerError: providerErrorLogDetails(err, [settings.llmApiKey]),
    }, '[LLM] Chat request failed')
    chatResult(res, { error: err.mediaCode || (isContextLimitExceeded(err) ? 'context_limit_exceeded' : status >= 500 ? 'provider_error' : 'Chat request failed'), status, ...notice, ...(err.mediaCode === 'source_name_conflict' && { filename: err.filename }) }, status)
  } finally {
    res.off('close', cancel)
    await inspection?.close().catch(err => logger.warn({ err }, '[LLM] Could not remove temporary compiled PDF'))
  }
}

async function runChat(req, res, messages, mode, effectiveSettings) {
  const { model } = req.body
  const projectId = req.params.Project_id
  const userId = SessionManager.getLoggedInUserId(req.session)

  logger.debug(
    {
      projectId,
      userId,
      model,
      messageCount: Array.isArray(messages) ? messages.length : 'invalid',
      isPersonalModel: typeof model === 'string' && model.startsWith('personal-'),
    },
    '[LLM] chat: request received'
  )

  if (!Array.isArray(messages) || !messages.some(m => m?.role === 'user') ||
    messages.some(m => !m || !['user', 'assistant', 'system'].includes(m.role) || typeof m.content !== 'string')) {
    return res.status(400).json({ error: 'Invalid messages format' })
  }

  return withChatModel(req, res, async ({ settings, selectedModel, options, signal, inspection }) => {
    const attachments = await readAttachments(req, signal)
    if ((req.body.transcribe === true || req.body.continueConversion !== undefined) && !attachments.length) return res.status(400).json({ error: 'media_invalid' })
    // Compatibility with older editor bundles or a provider changed after
    // the model list was loaded. This is preparation, not a failed inference.
    if (providerRequiresPdfPages(settings) && attachments.some(file => file.type === 'application/pdf')) {
      return chatResult(res, { error: 'pdf_pages_required', status: 422 }, 422)
    }
    const provider = await createLLMProvider(settings)
    const finalMessages = mode === 'popup' ? messages
      : documentChatMessages(messages, req.body.pdfReview === undefined ? settings.authorPreferences : '')

    const popup = mode === 'popup'
    const limits = resolveLimits(settings)
    const maxTokens = req.body.pdfReview !== undefined ? limits.pdfReviewMaxTokens : limits.chatMaxTokens
    const request = { model: selectedModel, messages: finalMessages, maxTokens, includeReasoningSummary: !popup, attachments }
    const reasoningPolicy = modelReasoningPolicy(settings, selectedModel,
      req.body.pdfReview !== undefined ? 'pdf_review' : popup ? req.body.action : mode, !popup)
    Object.assign(request, reasoningPolicy.request)
    if (popup) {
      if (req.body.pdfReview !== undefined) throw mediaError('pdf_review_unavailable', 422)
      const { text, finishReason } = await generateStructuredResponse(provider, request, structuredTextSchema, options)
      const result = readOutputObject(text)
      const finished = ['stop', 'end_turn'].includes(finishReason)
      if (!finished) return chatResult(res, { error: 'Incomplete editor action response' }, 502)
      if (typeof result?.text !== 'string') return chatResult(res, { error: 'Invalid editor action response' }, 502)
      return chatResult(res, { text: result.text })
    }

    // Each request may use only one configured search service. Never
    // silently substitute one for the other, including after a failure.
    let web
    if (req.body.externalWebAccess === true) {
      const config = webConfiguration()
      if (req.body.webSearch === true || (!config.search && !config.fetch) || !userId ||
        (model && model !== modelIdForClient(settings, selectedModel))) throw mediaError('external_web_access_unavailable', 422)
      web = createExternalWebTools(config, { signal, htmlToText })
    }
    if (req.body.webSearch === true) {
      if (!nativeSearchAvailable(settings, selectedModel) || (model && model !== modelIdForClient(settings, selectedModel))) throw mediaError('web_search_unsupported', 422)
      request.webSearch = true
    }
    const streamModel = req.body.streamModel === true && req.get?.('Accept')?.includes('application/x-ndjson')
    const generate = async (input, preview) => {
      if (!streamModel) return provider.generate(input, options)
      let reasoning = ''
      const emitText = text => streamChatEvent(req, res, { type: 'model_stream', delta: { text } })
      const streamText = preview ? emitText : guardedToolText(emitText, DOCUMENT_TOOL_NAMES)
      streamChatEvent(req, res, { type: 'model_stream', delta: { reset: true, preview } })
      const started = Date.now()
      try {
        const response = await provider.generate({ ...input, onDelta: delta => {
          const { text, ...other } = delta
          if (typeof other.reasoning === 'string') reasoning += other.reasoning
          if (Object.keys(other).length) streamChatEvent(req, res, { type: 'model_stream', delta: other })
          if (text) streamText(text)
        } }, options)
        streamChatEvent(req, res, { type: 'model_stream', delta: { finished: true, durationMs: Date.now() - started } })
        // Some compatible endpoints expose reasoning deltas without a
        // separate final reasoning field. Keep the actual returned text.
        return !response.reasoningTrace && reasoning
          ? { ...response, reasoningTrace: reasoning }
          : response
      } catch (error) {
        streamChatEvent(req, res, { type: 'model_stream', delta: { failed: true, durationMs: Date.now() - started } })
        throw error
      }
    }
    const inspectCompiled = inspection?.inspect
    let pdfReviewEvidence
    if (req.body.pdfReview !== undefined) {
      const review = readPdfReview(req.body.pdfReview)
      if (!review || attachments.length || req.body.webSearch || req.body.externalWebAccess) throw mediaError('pdf_review_unavailable', 422)
      pdfReviewEvidence = await collectPdfReview(review, inspectCompiled, inspection?.pageDiagnostics)
    }
    const document = readDocumentSnapshot(req.body.activeDocument)
    if (req.body.activeDocument && !document) {
      logger.warn({ projectId, model: selectedModel }, '[LLM] Active document snapshot unavailable')
    }
    const pdfReviewContext = mode === 'chat' && !pdfReviewEvidence && !attachments.length
      ? readPdfReviewContext(req.body.pdfReviewContext) : null
    const getProjectFiles = () => listProjectFiles(projectId)
    const getProjectSource = (path, maxBytes) => readProjectSource(projectId, path, signal, maxBytes)
    const attachmentImport = attachmentImportContext(req, attachments)
    if (attachments.length) {
      const run = (input, send = request => provider.generate(request, options)) => {
        signal.throwIfAborted()
        return send({ ...input, model: selectedModel, includeReasoningTrace: true })
      }
      const plan = req.body.continueConversion !== undefined
        ? continuationPlan(req.body.continueConversion, messages.at(-1))
        : req.body.transcribe === true
          ? { mode: 'latex', instruction: 'Convert the attachment to LaTeX.' }
          : await attachmentIntent(messages, input => run({
            ...input,
            reasoningPurpose: 'attachment_intent',
          }), req.body.attachmentFollowUp)
      if (plan) {
        const { request: effort } = modelReasoningPolicy(settings, selectedModel, 'pdf_conversion')
        const reply = await processAttachment({
          plan, document, attachments, attachmentImport, signal, maxTokens: limits.conversionMaxTokens,
          getFiles: () => listProjectFiles(projectId, req.body.projectFileId ?? req.body.originalPdfId),
          getSource: getProjectSource,
          canWrite: () => !!userId && AuthorizationManager.promises.canUserWriteProjectContent(
            userId, projectId, TokenAccessHandler.getRequestToken(req, projectId)
          ),
          generate: (input, preview) => run({ ...input, ...effort }, request => generate(request, preview)),
        })
        if (reply) return chatResult(res, reply)
      }
    }
    const { previousAttachment } = req.body
    const { editReply, response, activity, attachmentRequest } = await runDocumentTools({
      request, reasoningPolicy, limits, selection: mode === 'selection', document, signal,
      attachmentImport,
      previousAttachment: !attachments.length && !pdfReviewEvidence &&
        typeof previousAttachment === 'string' && previousAttachment.length <= 1024 ? previousAttachment : undefined,
      existingAttachment: req.body.projectFileId !== undefined || (attachments.some(file => file.pdfPage) && !attachmentImport),
      providerErrorSecrets: [settings.llmApiKey],
      getFileRemoval: path => prepareFileRemoval(projectId, path, signal),
      getProjectFiles, getProjectSource,
      generate, inspectCompiled, web, pdfReviewEvidence, pdfReviewContext,
      onActivity: activity => streamChatEvent(req, res, { type: 'activity', activity }),
    })
    if (attachmentRequest) return chatResult(res, { attachmentRequest })
    // The NDJSON response has already emitted every activity in order.
    // Include the full history only in the single JSON response.
    const history = !res.headersSent && activity.length ? { documentActivity: activity } : {}
    if (editReply) {
      // Validated source edits are terminal; do not reparse them as chat text.
      try {
        return chatResult(res, { ...editReply, ...history })
      } catch (err) {
        logger.error({ projectId, err }, '[LLM] Could not deliver source edit proposal')
        throw mediaError('range_edit_failed', 502)
      }
    }
    const { text, id, model: responseModel, usage, reasoningSummary, warning } = response
    if (!text?.trim()) return chatResult(res, { error: 'media_incomplete' }, 502)
    chatResult(res, {
      text,
      ...(typeof reasoningSummary === 'string' && reasoningSummary.trim() && { reasoningSummary: reasoningSummary.trim() }), id, model: responseModel, usage,
      ...(response.reasoningLimitReached === true && { reasoningLimitReached: true }),
      ...(typeof warning === 'string' && warning.trim() && { warning: warning.trim() }),
      ...(response.sources?.length && { sources: response.sources }),
      ...history,
    })
  }, effectiveSettings, mode)
}

async function compileFix(req, res) {
  const diagnostic = readDiagnostic(req.body.diagnostic)
  if (!diagnostic) return res.status(400).json({ error: 'Invalid compile diagnostic' })
  return withChatModel(req, res, async ({ settings, selectedModel, options, signal, inspection }) => {
    const projectId = req.params.Project_id
    const files = await listProjectFiles(projectId, undefined, { includeMain: true })
    signal.throwIfAborted()
    const provider = await createLLMProvider(settings)
    const reasoningPolicy = modelReasoningPolicy(settings, selectedModel, 'compile_fix', true)
    const relatedDiagnostics = []
    let remaining = MAX_DIAGNOSTIC_BYTES
    if (Array.isArray(req.body.relatedDiagnostics)) {
      for (const item of req.body.relatedDiagnostics.slice(0, MAX_RELATED_DIAGNOSTICS)) {
        const other = readDiagnostic(item)
        if (!other) continue
        const bytes = Buffer.byteLength(JSON.stringify(other))
        if (bytes > remaining) continue
        remaining -= bytes
        relatedDiagnostics.push({ ...other, earlier: item.earlier === true })
      }
    }
    const limits = resolveLimits(settings)
    const request = { model: selectedModel, ...reasoningPolicy.request }
    const result = await investigateDiagnostic({
      request, reasoningPolicy, limits,
      inspection: inspection && {
        inspect: inspection.inspect,
        diagnosticPage: req.body.compileContext?.fresh ? inspection.diagnosticPage : undefined,
      },
      files, diagnostic, relatedDiagnostics, language: req.i18n?.language || 'en', signal,
      t: req.t?.bind(req) ?? req.i18n?.t?.bind(req.i18n) ?? req.i18n?.translate?.bind(req.i18n),
      rootPath: req.body.rootPath, activePath: req.body.activePath, activeDocument: req.body.activeDocument,
      stale: req.body.stale === true || req.body.compileContext?.report?.stale === true,
      readSource: (path, maxBytes) => readProjectSource(projectId, path, signal, maxBytes),
      generate: input => provider.generate(input, options),
      async fallback(input, schema) {
        const response = await generateStructuredResponse(provider, input, schema, options)
        if (response.finishReason === 'length') throw mediaError('compile_fix_limit', 422)
        if (!['stop', 'end_turn'].includes(response.finishReason)) return null
        return readOutputObject(response.text ?? '')
      },
    })
    const canApply = !!result.suggestion && await AuthorizationManager.promises.canUserWriteProjectContent(
      SessionManager.getLoggedInUserId(req.session), projectId, TokenAccessHandler.getRequestToken(req, projectId)
    )
    return res.json({ ...result, canApply })
  })
}

async function completion(req, res) {
  const projectId = req.params.Project_id
  const userId = SessionManager.getLoggedInUserId(req.session)
  const { leftContext, rightContext, language, maxLength } =
    req.body

  logger.debug(
    {
      projectId,
      userId,
      language,
      maxLength,
      leftContextLen: leftContext?.length,
      rightContextLen: rightContext?.length,
    },
    '[LLM] completion: request received'
  )

  if (!leftContext && !rightContext) {
    return res.status(400).json({ success: false, error: 'No context provided' })
  }

  if (Settings.llm && !Settings.llm.enabled) {
    return res.status(503).json({ success: false, error: 'LLM service is disabled' })
  }

  // A disabled personal or system completion feature returns no suggestion.
  const connection = await getEffectiveLLMSettings(userId)
  if (res.destroyed) return
  const completionModel = selectCompletionModel(connection)
  if (!completionModel) {
    return res.json({ success: true, data: '' })
  }
  if (!connection.llmApiUrl) {
    return res.status(503).json({ success: false, error: 'LLM service is not configured' })
  }

  const controller = new AbortController()
  const { signal } = controller
  const cancel = () => { if (!res.writableEnded) controller.abort() }
  res.once('close', cancel)
  try {
    const provider = await createLLMProvider(connection)
    const result = await generateInlineCompletion(provider, {
      model: completionModel,
      maxTokens: connection.completionMaxTokens,
      retryMaxTokens: connection.completionRetryMaxTokens,
      signal,
      leftContext,
      rightContext,
      language,
      maxLength,
    })
    if (signal.aborted) return
    logger.debug({
      projectId,
      userId,
      model: completionModel,
      finishReason: result.finishReason,
      usage: result.usage,
      outputLength: result.text.length,
    }, '[LLM] Completion response')
    const { text } = result
    if (!text && result.finishReason === 'length') {
      logger.warn({ projectId, userId, model: completionModel },
        '[LLM] Completion token budget exhausted before returning text')
    }

    res.json({ success: true, data: text })
  } catch (err) {
    if (signal.aborted) return
    const status = providerErrorStatus(err)
    logger.warn({ projectId, userId, status }, '[LLM] Completion request failed')
    res.status(status).json({ success: false, error: 'Completion failed' })
  } finally {
    res.off('close', cancel)
  }
}

// overleaf-lab: expose the per-feature enable flags to the project UI so it can hide
// disabled features. allowUserSettings tells the client whether personal settings
// are available at all.
async function getFeatures(req, res) {
  const flags = await getEffectiveLLMFeatureFlags(SessionManager.getLoggedInUserId(req.session))
  res.json({ ...flags, allowUserSettings: !!(Settings.llm && Settings.llm.allowUserSettings) })
}

// File mutations are separate approved requests, never model tool executions.
async function applyFileOperation(req, res, execute) {
  const userId = SessionManager.getLoggedInUserId(req.session)
  if (Settings.llm && !Settings.llm.enabled) return res.sendStatus(503)
  const flags = await getEffectiveLLMFeatureFlags(userId)
  if (!flags.chatEnabled) return res.status(403).json({ error: 'feature_disabled' })
  const controller = new AbortController()
  const cancel = () => controller.abort()
  res.once('close', cancel)
  try {
    if (res.destroyed) return
    return res.json(await execute(req.params.Project_id, userId, controller.signal))
  } catch (error) {
    if (controller.signal.aborted) return
    if (!error.mediaCode) throw error
    return res.status(error.status).json({ error: error.mediaCode, ...(error.filename && { filename: error.filename }) })
  } finally {
    res.off('close', cancel)
  }
}

function createSourceFile(req, res) {
  return applyFileOperation(req, res, async (projectId, userId, signal) => ({
    file: req.is('multipart/form-data')
      ? await saveProposedAttachment(projectId, userId, req.body?.filename, req.files, signal)
      : await saveProposedSource(projectId, userId, req.body?.filename, req.body?.source, signal),
  }))
}

function deleteProjectFile(req, res) {
  return applyFileOperation(req, res, async (projectId, userId, signal) => ({
    file: await removeProposedFile(projectId, userId, req.body?.file, signal),
  }))
}

export default {
  createSourceFile: expressify(createSourceFile),
  deleteProjectFile: expressify(deleteProjectFile),
  chat: expressify(chat),
  compileFix: expressify(compileFix),
  selectionAction: expressify(selectionAction),
  getModels: expressify(getModels),
  completion: expressify(completion),
  getFeatures: expressify(getFeatures),
}
