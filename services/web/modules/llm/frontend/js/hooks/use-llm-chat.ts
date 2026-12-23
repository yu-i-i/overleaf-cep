import { useState, useCallback, useEffect, useRef } from 'react'
import { useLLMTargetDocument } from './use-llm-target-document'
import { EditorView } from '@codemirror/view'
import { useTranslation } from 'react-i18next'
import { MAX_SOURCE_CHARS, validProposedFiles } from '../../../common/source-files.mjs'
import { sourceEditPreview, sourceProposalPreview, sourceRecoveryRequest } from '../utils/llm-source-edit'
import getMeta from '@/utils/meta'
import { ChatMediaError, isVisibleActivity, postChat, createProposedFile, type AttachmentPreview, type ChatAttachment, type PreparedAttachment, type MediaReply, type PdfInspectionOperation, type CreatedSourceFile, type DocumentActivity, type ProposedFile, type ProposedFileRemoval, type EditPosition, type CitationSource } from '../utils/llm-chat-media'
import {
  type AttachedSelection, type ReviewTarget, documentId, releaseReview, attachedRange, trackSnapshotReview, trackedBounds, canReplaceTrackedEdits, replaceTrackedEdits,
} from '../extensions/llm-selection'
import { applyAcrossDocuments, exceedsSourceLimit, reviewedChange, type ProposedChange, type ReviewedDocument } from '../utils/llm-source-review'
import { postJSON } from '@/infrastructure/fetch-json'
import { useLLMCompileContext, compiledContext, compiledPdfIdentity, freshCompiledPdf } from '../utils/llm-compile-context'

export interface EditProposal extends ReviewedDocument {
  id: number
  location: string
  label?: string
  taskId?: number
  instruction: string
  files: ProposedFile[]
  attachmentFile?: File
  deleteFile?: ProposedFileRemoval
  status: 'pending' | 'applying' | 'applied' | 'rejected' | 'superseded' | 'unavailable' | 'undone'
  createdFiles?: CreatedSourceFile[]
  error?: ChatMediaError
  undoFailed?: boolean
}

function revisedChange(snapshot: string, change: ProposedChange, replacement: string) {
  const preview = sourceEditPreview(snapshot, { ...change, replacement })
  if (!preview) return
  const { startLine, originalLines, replacementLines } = preview
  return { ...change, replacement, diff: { ...change.diff, startLine, originalLines, replacementLines } }
}

function position(target: ReviewTarget | undefined, offset: number): EditPosition | undefined {
  if (!target) return undefined
  const line = target.view.state.doc.lineAt(offset)
  return { line: line.number, column: offset - line.from, wholeLine: offset === line.from }
}

function proposalHistory(proposal: EditProposal) {
  const changes = proposal.changes.map(change => {
    const bounds = change.target && trackedBounds(change.target)
    const usable = proposal.status === 'applied' && bounds && change.target!.view.state.facet(documentId) === proposal.docId &&
      change.target!.view.state.sliceDoc(bounds.from, bounds.to) === change.replacement
    return {
      original: change.original, replacement: change.replacement, originalStartLine: change.diff.startLine,
      ...(usable && { target: position(change.target, bounds.from), end: position(change.target, bounds.to) }),
    }
  })
  return { id: proposal.id, docId: proposal.docId, path: proposal.path, status: proposal.status,
    ...(proposal.label && { group: proposal.label }),
    changes,
    ...(proposal.createdFiles?.length && { generatedFiles: proposal.createdFiles.map(file => file.path) }),
    ...(proposal.deleteFile && { proposedDeletion: proposal.deleteFile.path }),
    proposedFiles: proposal.files.filter(file => !proposal.createdFiles?.some(created => created.path === file.name)),
  }
}

type LiveModel = { preview?: AttachmentPreview; text: string; reasoning: string; startedAt?: number; durationMs?: number; phase: 'working' | 'compilation' | 'model' | 'inspection'; inspection?: PdfInspectionOperation }
const emptyLiveModel = (): LiveModel => ({ text: '', reasoning: '', phase: 'working' })

function unfinishedReasoning(model: LiveModel): DocumentActivity[] {
  return model.reasoning ? [{ operation: 'reasoning', reasoningKind: 'trace', summary: model.reasoning,
    durationMs: model.durationMs ?? Date.now() - (model.startedAt ?? Date.now()), interrupted: true }] : []
}

type PdfReviewRequest = { page: number }
type PdfReviewLocation = { path: string; line: number }
type PdfReviewContext = { page: number; root: string | null | undefined; locations: PdfReviewLocation[] }

interface Message {
  role: 'user' | 'assistant'
  content: string
  reasoningSummary?: string
  attachmentOutput?: MediaReply['attachmentOutput']
  stopReason?: MediaReply['stopReason']
  continuation?: {
    attachment: PreparedAttachment
    instruction: string
    format: NonNullable<MediaReply['continuationFormat']>
    preview?: AttachmentPreview
  }
  continuationError?: ChatMediaError
  picture?: { proposal: NonNullable<MediaReply['picture']>; file: File }
  reasoningLimitReached?: boolean
  sources?: CitationSource[]
  proposalExplanation?: string
  warning?: string
  source?: { location: string; text: string }
  proposals?: EditProposal[]
  attachmentName?: string
  transcription?: boolean
  inspectPage?: number
  documentActivity?: DocumentActivity[]
  failure?: ChatMediaError
}

// Conversion proposals contain exactly one source file or one tracked
// edit. Keep its original coordinates and any editor-added line separators.
function conversionSource(message: Message) {
  const proposal = message.proposals?.[0]
  if (!proposal) return message.content
  const file = proposal.files[0]
  return file && 'source' in file ? file.source : proposal.changes[0]?.replacement.trim()
}

function extendConversion(message: Message, result: MediaReply, source: string): Message {
  const { text, stopReason, continuationFormat } = result
  if (!result.continued || !text.startsWith(source) || text.length <= source.length || /[\r\0]/.test(text)) {
    throw new ChatMediaError('conversion_mismatch')
  }
  const updated = {
    ...message, stopReason, continuationError: undefined,
    continuation: continuationFormat ? message.continuation : undefined,
  }
  const proposal = message.proposals?.[0]
  if (!proposal) return { ...updated, content: text }
  const file = proposal.files[0]
  if (file && 'source' in file) {
    const files = [{ ...file, source: text }]
    if (!validProposedFiles(files)) throw new ChatMediaError('conversion_too_large')
    return { ...updated, proposals: [{ ...proposal, files }] }
  }
  const change = proposal.changes[0]
  const replacement = change.replacement.replace(source, () => text)
  if (proposal.snapshot.length + replacement.length - change.original.length > MAX_SOURCE_CHARS) throw new ChatMediaError('conversion_too_large')
  const revised = revisedChange(proposal.snapshot, change, replacement)
  if (!revised) throw new ChatMediaError('range_edit_invalid')
  return { ...updated, proposals: [{ ...proposal, changes: [revised] }] }
}

const guestSearchKey = 'llm.chat.guest.webSearchAllowed'

interface LLMModel {
  id: string
  name: string
  isDefault: boolean
  webSearch?: boolean
  externalWebAccess?: boolean
  pdfPagesRequired?: boolean
}

export const useLLMChat = (editor?: EditorView | null, pathInFolder?: (id: string) => string | undefined | null, activeDocumentId?: string | null) => {
  const projectId = getMeta('ol-project_id')
  const { t } = useTranslation()
  const openTarget = useLLMTargetDocument(editor, activeDocumentId)

  const [messages, setMessages] = useState<Message[]>([])
  const [resuming, setResuming] = useState<Message>()
  const [isLoading, setIsLoading] = useState(false)
  const [liveActivity, setLiveActivity] = useState<DocumentActivity[]>([])
  const [liveModel, setLiveModel] = useState<LiveModel>(emptyLiveModel)
  const liveModelRef = useRef<LiveModel>(emptyLiveModel())
  const activityRef = useRef<DocumentActivity[]>([])
  // Keep every incoming token, but paint long attachment diffs at most once per frame.
  const previewFrame = useRef<number>()
  const updateLiveModel = useCallback((model: LiveModel) => {
    liveModelRef.current = model
    if (model.preview && model.text) {
      previewFrame.current ??= requestAnimationFrame(() => {
        previewFrame.current = undefined
        setLiveModel(liveModelRef.current)
      })
      return
    }
    if (previewFrame.current !== undefined) cancelAnimationFrame(previewFrame.current)
    previewFrame.current = undefined
    setLiveModel(model)
  }, [])
  const { current: compileRef, prepareReview } = useLLMCompileContext()
  const previousAttachment = useRef<{ projectId: string; model: string; source: ChatAttachment }>()
  const reviewContextRef = useRef<PdfReviewContext | undefined>(undefined)
  const [models, setModels] = useState<LLMModel[]>([])
  const [selectedModel, setSelectedModel] = useState<string>('')
  const currentModel = models.find(model => model.id === selectedModel)
  const pdfPagesRequired = currentModel?.pdfPagesRequired === true
  const [webSearchAllowed, setWebSearchAllowed] = useState(true)
  const [searchSaveFailed, setSearchSaveFailed] = useState(false)
  const guest = useRef(false)
  // Advertise a single route. A failed provider request never switches services.
  const searchMode = currentModel?.webSearch ? 'provider' : currentModel?.externalWebAccess ? 'external' : undefined
  const [modelsLoaded, setModelsLoaded] = useState(false)

  const abortControllerRef = useRef<AbortController | null>(null)

  const messagesRef = useRef(messages)
  const tracked = useRef(new Set<ReviewTarget>())
  const nextEditId = useRef(0)
  const applyInFlight = useRef<AbortController | null>(null)
  const currentEditor = useRef(editor)
  currentEditor.current = editor
  const activeId = useRef(activeDocumentId)
  activeId.current = activeDocumentId
  // A CodeMirror view can be reused during navigation. Its identity alone
  // does not establish that it still represents the currently open file.
  const getActiveEditor = useCallback(() => {
    const view = currentEditor.current
    return view?.dom.isConnected && activeId.current && view.state.facet(documentId) === activeId.current ? view : undefined
  }, [])
  const publish = useCallback((next: Message[]) => {
    // Release retained uploads and rendered PDF pages when a conversion is decided.
    const current = next.map(message => message.continuation && message.proposals?.some(proposal =>
      ['applied', 'rejected', 'superseded', 'unavailable'].includes(proposal.status))
      ? { ...message, continuation: undefined } : message)
    messagesRef.current = current
    setMessages(current)
    // Release anchors when the user decides or clears history.
    const pending = new Set(next.flatMap(message => message.proposals?.flatMap(proposal => proposal.changes.map(change => change.target)) || []))
    for (const target of tracked.current) {
      if (!pending.has(target)) {
        releaseReview(target)
        tracked.current.delete(target)
      }
    }
  }, [])

  useEffect(() => {
    const targets = tracked.current
    return () => {
      applyInFlight.current?.abort()
      abortControllerRef.current?.abort()
      abortControllerRef.current = null
      if (previewFrame.current !== undefined) cancelAnimationFrame(previewFrame.current)
      targets.forEach(releaseReview)
      targets.clear()
    }
  }, [])

  useEffect(() => {
    let cancelled = false
    async function fetchModels() {
      if (!projectId) return
      try {
        const response = await fetch(`/project/${projectId}/llm/models`)
        if (!response.ok) {
          throw new Error(`[LLMChat] Models endpoint returned ${response.status}`)
        }
        const data = await response.json()
        if (cancelled) return
        guest.current = data.webSearchAllowed === null
        if (guest.current) {
          try {
            setWebSearchAllowed(window.localStorage.getItem(guestSearchKey) !== 'false')
          } catch {
            // Storage may be blocked. The switch still works in this pane.
          }
        } else setWebSearchAllowed(data.webSearchAllowed !== false)

        // The server already resolves personal settings and the allowed models.
        const modelsFromBackend: LLMModel[] = data.models || []
        setModels(modelsFromBackend)

        const defaultModel =
          modelsFromBackend.find((m: LLMModel) => m.isDefault) ||
          modelsFromBackend[0]
        setSelectedModel(defaultModel?.id || '')
        setModelsLoaded(true)
      } catch {
        if (cancelled) return
        setModels([])
        setSelectedModel('')
        // Don't set modelsLoaded=true on error so button remains visible
      }
    }

    fetchModels()
    return () => { cancelled = true }
  }, [projectId])

  const preferenceWrite = useRef(Promise.resolve())
  const savePreference = useCallback((body: { model: string } | { webSearchAllowed: boolean }) => {
    // Serialize rapid changes so an older request cannot overwrite the last choice.
    preferenceWrite.current = preferenceWrite.current.then(async () => {
      if ('webSearchAllowed' in body && guest.current) {
        window.localStorage.setItem(guestSearchKey, String(body.webSearchAllowed))
      } else {
        await postJSON('/user/llm-preferences', { body })
      }
      if ('webSearchAllowed' in body) setSearchSaveFailed(false)
    }).catch(() => {
      if ('webSearchAllowed' in body) setSearchSaveFailed(true)
    })
  }, [])

  const selectModel = useCallback((model: string) => {
    setSelectedModel(model)
    savePreference({ model })
  }, [savePreference])

  function toggleWebSearch() {
    setWebSearchAllowed(!webSearchAllowed)
    savePreference({ webSearchAllowed: !webSearchAllowed })
  }

  const finishTurn = useCallback(() => {
    abortControllerRef.current = null
    setResuming(undefined)
    setIsLoading(false)
    setLiveActivity([])
    updateLiveModel(emptyLiveModel())
  }, [updateLiveModel])

  const runTurn = useCallback(async (
    instruction: string, target: AttachedSelection | null,
    attachment: PreparedAttachment | undefined,
    recovery?: { proposal: EditProposal; related: EditProposal[]; summary: string },
    pdfReview?: PdfReviewRequest,
    resume?: Message
  ) => {
    if ((!instruction.trim() && !attachment) || abortControllerRef.current || applyInFlight.current) return
    const prefix = resume && conversionSource(resume)
    if (resume && (!prefix || !resume.continuation || !messagesRef.current.includes(resume) ||
      resume.proposals?.some(proposal => proposal.status !== 'pending'))) return
    if (pdfReview || target || attachment || recovery) reviewContextRef.current = undefined
    let preparation: AbortController | undefined
    let preparationFailed = false
    if (pdfReview && !recovery && Number.isSafeInteger(pdfReview.page) && pdfReview.page > 0 && !freshCompiledPdf(compileRef.current)) {
      preparation = new AbortController()
      abortControllerRef.current = preparation
      const initialDocument = activeId.current
      publish([...messagesRef.current, { role: 'user', content: instruction, inspectPage: pdfReview.page }])
      setIsLoading(true)
      activityRef.current = []
      setLiveActivity([])
      updateLiveModel({ ...emptyLiveModel(), phase: 'compilation' })
      preparationFailed = !(await prepareReview(preparation.signal)) || initialDocument !== activeId.current
      if (preparation.signal.aborted || abortControllerRef.current !== preparation) return
    }
    const reviewBuild = pdfReview && compiledPdfIdentity(compileRef.current)
    const reviewRoot = compileRef.current?.lastCompileOptions?.rootResourcePath
    if (reviewContextRef.current?.root !== reviewRoot) reviewContextRef.current = undefined
    const reviewContext = !pdfReview ? reviewContextRef.current : undefined
    const invalidReview = pdfReview && (preparationFailed || !reviewBuild || !freshCompiledPdf(compileRef.current) ||
      !Number.isSafeInteger(pdfReview.page) || pdfReview.page < 1)
    const reviewCurrent = () => freshCompiledPdf(compileRef.current) && compiledPdfIdentity(compileRef.current) === reviewBuild && compileRef.current?.lastCompileOptions?.rootResourcePath === reviewRoot
    const transcribe = !resume && !!attachment && !instruction.trim()
    if (transcribe) target = null
    const search = !resume && !transcribe && !recovery && !pdfReview && webSearchAllowed
      ? searchMode : undefined
    // Keep only the original. Rendered PDF pages belong to their own turn.
    if (attachment && !resume && !recovery) {
      previousAttachment.current = { projectId, model: selectedModel, source: attachment.source }
    }
    const lastAttachment = previousAttachment.current
    const followUpSource = !attachment && !recovery && !pdfReview &&
      lastAttachment?.projectId === projectId && lastAttachment.model === selectedModel ? lastAttachment.source : undefined
    // Capture the live collaborative editor, including buffered local changes.
    // No flush, server document fetch or card-mounted request is necessary.
    const view = getActiveEditor()
    if (target && target.view !== view) target = null
    const docId = view?.state.facet(documentId)
    const insertionSource = view && docId ? { docId, text: view.state.doc, cursorPosition: view.state.selection.main.head } : undefined
    const snapshot = insertionSource?.text.toString()
    const cursorLine = view?.state.doc.lineAt(view.state.selection.main.head).number
    const path = docId ? pathInFolder?.(docId) || '' : ''
    // Send only the active document. The backend exposes bounded source
    // ranges to the model on demand, not the entire source in its prompt.
    const documentSnapshot = docId && cursorLine !== undefined && snapshot !== undefined && snapshot.length <= MAX_SOURCE_CHARS
      ? { docId, path, cursorLine, cursorPosition: insertionSource?.cursorPosition, source: snapshot } : undefined
    // Never reassess a proposal against a different file or without a
    // current snapshot. Recovery cannot bypass the active-file boundary.
    if (recovery && (documentSnapshot?.docId !== recovery.proposal.docId)) return
    const controller = preparation ?? new AbortController()
    abortControllerRef.current = controller
    const range = target && view?.state.field(attachedRange, false)
    const selectionSnapshot = range && target && range.id === target.id && snapshot?.slice(range.from, range.to) === target.text
      ? { from: range.from, to: range.to } : undefined

    const source = target
      ? { location: target.location, text: target.text }
      : undefined
    const userMessage: Message = {
      role: 'user', content: instruction, inspectPage: pdfReview?.page, source, attachmentName: attachment?.source.name, transcription: transcribe,
    }
    const turn = preparation || resume ? messagesRef.current : [...messagesRef.current, userMessage]
    publish(turn)
    setResuming(resume)
    setIsLoading(true)
    setLiveActivity([])
    updateLiveModel(emptyLiveModel())

    const activity: DocumentActivity[] = []
    activityRef.current = activity
    let stage = 'chat response'
    try {
      if (invalidReview) throw new ChatMediaError('pdf_review_unavailable')
      const messages = resume || transcribe
        ? [{ role: 'user', content: instruction.trim() ? instruction : 'Convert the attachment to LaTeX.' }]
        : (pdfReview ? turn.slice(-1) : turn)
        .flatMap(({ role, content, source, proposals, proposalExplanation, warning, attachmentName, transcription, failure, attachmentOutput }) => {
          if (proposals) return proposals.map((proposal, i) => ({ role, content: JSON.stringify({ documentEdit: {
            ...proposalHistory(proposal),
            ...(i === 0 && { summary: content, ...(proposalExplanation && { explanation: proposalExplanation }), ...(warning && { warning }) }),
          } }) }))
          if (failure || (attachmentOutput === 'incomplete' && !content)) return [{ role, content: '[Previous response did not complete.]' }]
          if (attachmentName) return [{ role, content: JSON.stringify({
            instruction: transcription ? 'Convert the attachment to LaTeX.' : content, attachedFile: attachmentName, selection: source,
          }) }]
          if (source) return [{ role, content: JSON.stringify({ instruction: content, selection: source }) }]
          return [{ role, content }]
        })
      if (recovery) {
        // Only the outgoing current request includes the full historical
        // proposal. The visible turn stays compact, and ordinary history
        // limits cannot silently discard the proposal being reassessed.
        messages[messages.length - 1] = { role: 'user', content: sourceRecoveryRequest(recovery.proposal, recovery.summary, recovery.related) }
      }
      const send = (file?: PreparedAttachment, attachmentFollowUp?: string) => postChat<MediaReply | { attachmentRequest: string }>(projectId, 'chat', {
        ...(followUpSource && !file && { previousAttachment: followUpSource.name }),
        ...(attachmentFollowUp && { attachmentFollowUp }),
        model: selectedModel,
        ...(resume && { continueConversion: { format: resume.continuation?.format, source: prefix } }),
        ...(!resume && !transcribe && { compileContext: compiledContext(compileRef.current) }),
        ...(pdfReview && { pdfReview: { page: pdfReview.page } }),
        ...(!resume && !transcribe && documentSnapshot && { activeDocument: { ...documentSnapshot, ...(selectionSnapshot && { selection: selectionSnapshot }) } }),
        ...(reviewContext?.locations.length && { pdfReviewContext: { page: reviewContext.page, locations: reviewContext.locations } }),
        ...(target && { selectionChat: true }), ...(transcribe && { transcribe: true }),
        ...(search === 'provider' && !attachmentFollowUp && { webSearch: true }),
        ...(search === 'external' && !attachmentFollowUp && { externalWebAccess: true }),
        messages,
      }, file, controller.signal, step => {
        if (controller.signal.aborted || abortControllerRef.current !== controller) return
        if (!isVisibleActivity(step)) return
        if (step.reasoningKind === 'trace' && step.summary) {
          updateLiveModel({ ...liveModelRef.current, reasoning: '' })
        }
        activity.push(step)
        setLiveActivity([...activity])
      }, delta => {
        if (controller.signal.aborted || abortControllerRef.current !== controller) return
        const previous = liveModelRef.current
        if (delta.reset) {
          activity.push(...unfinishedReasoning(previous))
          setLiveActivity([...activity])
          const preview = resume && delta.preview
            ? { ...delta.preview, ...resume.continuation?.preview, prefix } : delta.preview
          updateLiveModel({ ...emptyLiveModel(), phase: 'model', preview, startedAt: Date.now() })
        } else if (delta.finished) {
          // Keep the preview mounted until the validated reply replaces it.
          if (previous.preview && previous.reasoning) {
            activity.push({ operation: 'reasoning', reasoningKind: 'trace', summary: previous.reasoning, durationMs: delta.durationMs })
          }
          updateLiveModel(previous.preview ? { ...previous, reasoning: '' } : emptyLiveModel())
        } else if (delta.failed) {
          updateLiveModel({ ...previous, phase: 'working', durationMs: delta.durationMs })
        } else if (delta.inspection) {
          updateLiveModel({ ...emptyLiveModel(), phase: 'inspection', inspection: delta.inspection })
        } else if (delta.inspectionDone) {
          updateLiveModel(emptyLiveModel())
        } else {
          updateLiveModel({ ...previous, text: previous.text + (delta.text || ''), reasoning: previous.reasoning + (delta.reasoning || ''),
            phase: 'model', startedAt: previous.startedAt ?? Date.now() })
        }
      }, pdfPagesRequired)
      let result = await send(attachment)
      if ('attachmentRequest' in result) {
        if (controller.signal.aborted || abortControllerRef.current !== controller) return
        if (!followUpSource || previousAttachment.current !== lastAttachment) throw new ChatMediaError('media_missing')
        // Supply the original once in this turn. The model cannot select a file.
        attachment = { source: followUpSource }
        result = await send(attachment, result.attachmentRequest)
        if ('attachmentRequest' in result) throw new ChatMediaError('media_invalid')
      }
      if (pdfReview && !reviewCurrent()) throw new ChatMediaError('pdf_review_unavailable')
      if (typeof result.text !== 'string') throw new Error('Invalid response format from LLM API')
      if (controller.signal.aborted || abortControllerRef.current !== controller) return

      if (resume && prefix) {
        const updated = extendConversion(resume, result, prefix)
        updated.documentActivity = [...(resume.documentActivity || []), ...(activity.length ? activity : result.documentActivity || [])]
        publish(messagesRef.current.map(message => message === resume ? updated : message))
        return
      }
      const reply: Message = {
        role: 'assistant', content: result.text,
        documentActivity: activity.length ? [...activity, ...unfinishedReasoning(liveModelRef.current)] : result.documentActivity,
      }
      if (attachment && result.continuationFormat) {
        reply.continuation = { attachment, instruction, format: result.continuationFormat, preview: liveModelRef.current.preview }
      }
      if (attachment && result.stopReason) reply.stopReason = result.stopReason
      const edits = result.editProposals ?? (result.editProposal ? [result.editProposal] : undefined)
      if (attachment && result.attachmentOutput && !edits) {
        reply.attachmentOutput = result.attachmentOutput
        if (result.picture) {
          if (!('file' in attachment.source)) throw new ChatMediaError('media_missing')
          reply.picture = { proposal: result.picture, file: attachment.source.file }
        }
      }
      if (result.reasoningLimitReached === true && !edits) reply.reasoningLimitReached = true
      if (Array.isArray(result.sources)) reply.sources = result.sources
      if (typeof result.reasoningSummary === 'string' && result.reasoningSummary.trim()) {
        reply.reasoningSummary = result.reasoningSummary.trim()
      }
      if (typeof result.warning === 'string' && result.warning.trim()) {
        reply.warning = result.warning.trim()
      }
      if (edits) {
        stage = 'range edit preview'
        if (recovery?.related.length) {
          const task = [recovery.proposal, ...recovery.related]
          if (edits.length !== task.length || !task.every(old => edits.some(edit => edit.docId === old.docId && edit.path === old.path))) throw new ChatMediaError('range_edit_invalid')
        }
        if (result.editProposals && (result.editProposal || (recovery && !recovery.related.length) || !Array.isArray(edits) || edits.length < 2 || edits.length > 16 ||
          edits.some(edit => !edit?.changes?.length || !Array.isArray(edit.files) || edit.files.some(file => !file || 'attachmentId' in file) || edit.deleteFiles?.length || !edit.path || (edit.docId === docId && edit.path !== path)) ||
          !validProposedFiles(edits.flatMap(edit => edit.files)) ||
          new Set(edits.map(edit => edit.docId)).size !== edits.length || new Set(edits.map(edit => edit.path)).size !== edits.length ||
          edits.reduce((total, edit) => total + edit.changes.length, 0) > 16)) throw new ChatMediaError('range_edit_invalid')
        const originalAttachment = attachment?.source && 'file' in attachment.source ? attachment.source.file : undefined
        // Validate the entire reply before tracking any editor ranges.
        const prepared = edits.map(edit => {
          const fileOnly = Array.isArray(edit.changes) && !edit.changes.length
          const external = !fileOnly && edit.docId !== docId
          const reviewedSnapshot = fileOnly ? '' : external ? edit.snapshot : snapshot
          if (external && (!/^[a-f\d]{24}$/i.test(edit?.docId || '') || (recovery && !recovery.related.length) || typeof reviewedSnapshot !== 'string' || reviewedSnapshot.length > MAX_SOURCE_CHARS || /[\r\0]/.test(reviewedSnapshot))) throw new ChatMediaError('range_edit_invalid')
          const preview = sourceProposalPreview(reviewedSnapshot, external || fileOnly ? edit.docId : docId, edit)
          if (!preview || reviewedSnapshot === undefined) throw new ChatMediaError('range_edit_invalid')
          if (edit.files.some(file => 'attachmentId' in file) && !originalAttachment) throw new ChatMediaError('media_missing')
          return { edit, external, reviewedSnapshot, ...preview }
        })
        if (typeof result.explanation === 'string' && result.explanation.trim()) {
          reply.proposalExplanation = result.explanation.trim()
        }
        const taskIds = new Map<string | undefined, number>()
        reply.proposals = prepared.flatMap(({ edit, external, reviewedSnapshot, previews, units }) => {
          const changes = previews.map(preview => {
            let rangeTarget: ReviewTarget | undefined
            try {
              if (!external && view && insertionSource) rangeTarget = trackSnapshotReview(view, edit.docId, insertionSource.text, preview.from, preview.to)
            } catch {
              // Mark the proposal unavailable if its snapshot is stale.
            }
            if (rangeTarget) tracked.current.add(rangeTarget)
            return reviewedChange(edit, preview, rangeTarget)
          })
          const items: EditProposal[] = units.map(group => {
            // Group indexes are local to a document. Match the task title across files.
            const label = recovery?.related.length ? recovery.proposal.label : group.label
            if (!taskIds.has(label)) taskIds.set(label, taskIds.size)
            const groupChanges = group.changes.map(i => changes[i])
            const files = group.files.map(i => edit.files[i])
            const available = external || groupChanges.every(change => change.target)
            return {
              id: ++nextEditId.current, docId: edit.docId, path: edit.path, snapshot: reviewedSnapshot, instruction: recovery?.proposal.instruction ?? instruction,
              changes: available ? groupChanges : groupChanges.map(change => ({ ...change, target: undefined })), files,
              ...(files.some(file => 'attachmentId' in file) && { attachmentFile: originalAttachment }), label, taskId: taskIds.get(label)!,
              location: !groupChanges.length ? files.map(file => file.name).join(', ') : groupChanges.length === 1 ? `${edit.path}: ${groupChanges[0].diff.startLine}${groupChanges[0].diff.originalLines.length > 1 ? `–${groupChanges[0].diff.startLine + groupChanges[0].diff.originalLines.length - 1}` : ''}` : edit.path,
              status: available ? 'pending' : 'unavailable',
            }
          })
          for (const file of edit.deleteFiles ?? []) {
            items.push({
              id: ++nextEditId.current, docId: edit.docId, path: edit.path, snapshot: reviewedSnapshot, instruction,
              changes: [], files: [], deleteFile: file,
              location: file.path, status: 'pending',
            })
          }
          return items
        })
      }
      // Refresh the affected task; independent tasks must remain
      // available, even after recovery.
      const previous = reply.proposals?.length ? messagesRef.current.map(message => {
        if (!message.proposals) return message
        const replaced = message.proposals.filter(old => recovery
          ? old.id === recovery.proposal.id || recovery.related.some(item => item.id === old.id)
          : old.status === 'pending' && reply.proposals!.some(proposal => proposal.status === 'pending' &&
            (old.deleteFile ? proposal.deleteFile?.path === old.deleteFile.path : !proposal.deleteFile && proposal.docId === old.docId)))
        return { ...message, proposals: message.proposals.map(old => {
          const superseded = replaced.includes(old) || (!old.deleteFile && ['pending', 'unavailable'].includes(old.status) &&
            replaced.some(item => item.taskId === old.taskId && !item.deleteFile))
          return superseded ? { ...old, status: 'superseded' as const, attachmentFile: undefined, changes: old.changes.map(change => ({ ...change, target: undefined })) } : old
        }) }
      }) : messagesRef.current
      publish([...previous, reply])
      // Carry locations, not stale source snapshots or old PDF images.
      // A new button review always replaces this conversational context.
      if (pdfReview || reviewContext) {
        const locations = (reply.documentActivity || []).flatMap(step => pdfReview && step.operation === 'pdf_source' && step.path && Number.isSafeInteger(step.start) && step.start! > 0
          ? [{ path: step.path, line: step.start! }] : [])
        const previousLocations = reviewContext?.locations || []
        for (const proposal of reply.proposals || []) {
          if (pdfReview || previousLocations.some(location => location.path === proposal.path)) {
            for (const change of proposal.changes) locations.push({ path: proposal.path, line: change.diff.startLine })
          }
        }
        const distinct = new Map([...locations, ...previousLocations].map(location => [JSON.stringify(location), location]))
        reviewContextRef.current = { page: pdfReview?.page ?? reviewContext!.page, root: reviewRoot, locations: [...distinct.values()].slice(0, 8) }
      }
      return reply.proposals
    } catch (err) {
      if (abortControllerRef.current !== controller || controller.signal.aborted) return
      const failure = err instanceof ChatMediaError ? err : new ChatMediaError(stage === 'range edit preview' ? 'range_edit_failed' : 'media_request_failed')
      const failedActivity = [...activity, ...unfinishedReasoning(liveModelRef.current)]
      if (resume) {
        publish(messagesRef.current.map(message => message === resume
          ? { ...message, continuationError: failure, documentActivity: [...(message.documentActivity || []), ...failedActivity] }
          : message))
      } else publish([...messagesRef.current, { role: 'assistant', content: '', documentActivity: failedActivity, failure }])
    } finally {
      if (abortControllerRef.current === controller) finishTurn()
    }
  }, [projectId, selectedModel, publish, getActiveEditor, pathInFolder, webSearchAllowed, searchMode, pdfPagesRequired, compileRef, prepareReview, updateLiveModel, finishTurn])

  const continueConversion = useCallback((message: Message) => {
    const saved = message.continuation
    if (saved) void runTurn(saved.instruction, null, saved.attachment, undefined, undefined, message)
  }, [runTurn])

  const stopGeneration = useCallback(() => {
    const controller = abortControllerRef.current
    if (!controller) return
    const previous = liveModelRef.current
    controller.abort()
    finishTurn()
    const stopped: Message = { documentActivity: [...activityRef.current, ...unfinishedReasoning(previous)], role: 'assistant', content: '⚠️ Request stopped by user.' }
    publish([...messagesRef.current, stopped])
  }, [publish, finishTurn])

  const updateProposals = useCallback((updates: Map<number, (proposal: EditProposal) => EditProposal>) => {
    publish(messagesRef.current.map(message => message.proposals?.some(proposal => updates.has(proposal.id))
      ? { ...message, proposals: message.proposals.map(proposal => updates.get(proposal.id)?.(proposal) ?? proposal) }
      : message))
  }, [publish])

  const updateProposal = useCallback((id: number, update: (proposal: EditProposal) => EditProposal) => {
    updateProposals(new Map([[id, update]]))
  }, [updateProposals])

  const ensureDocument = useCallback(async (proposal: EditProposal) => {
    const controller = new AbortController()
    applyInFlight.current = controller
    try {
      const view = await openTarget(proposal.docId, controller.signal)
      if (controller.signal.aborted || !messagesRef.current.some(message => message.proposals?.includes(proposal))) return
      if (view && view === getActiveEditor()) return view
      updateProposal(proposal.id, current => ({ ...current, error: new ChatMediaError('target_open_failed') }))
    } finally {
      if (applyInFlight.current === controller) applyInFlight.current = null
    }
  }, [getActiveEditor, openTarget, updateProposal])

  const refreshProposal = useCallback(async (id: number) => {
    if (abortControllerRef.current || applyInFlight.current) return
    const message = messagesRef.current.find(message => message.proposals?.some(proposal => proposal.id === id))
    const proposal = message?.proposals?.find(proposal => proposal.id === id)
    if (!message || !proposal || proposal.status !== 'unavailable') return
    const related = message.proposals!.filter(item => item !== proposal && item.taskId === proposal.taskId && !item.deleteFile)
    if (related.some(item => !['pending', 'unavailable', 'undone'].includes(item.status))) return
    let view = getActiveEditor()
    if (view?.state.facet(documentId) !== proposal.docId) view = await ensureDocument(proposal)
    if (!view || view !== getActiveEditor()) return
    if (view.state.readOnly || !view.state.facet(EditorView.editable) || view.state.doc.length > MAX_SOURCE_CHARS) {
      updateProposal(id, current => ({ ...current, error: new ChatMediaError('range_edit_failed') }))
      return
    }
    updateProposal(id, current => ({ ...current, error: undefined }))
    const pendingImport = proposal.files.some(file => 'attachmentId' in file && !proposal.createdFiles?.some(created => created.path === file.name))
    const original = pendingImport ? proposal.attachmentFile : undefined
    await runTurn(`${t('llm_refresh_edit')}: ${proposal.location}`, null, original && { source: { name: original.name, file: original } },
      { proposal, related, summary: proposal.label || message.content })
  }, [getActiveEditor, updateProposal, runTurn, t, ensureDocument])

  const sendMessage = useCallback(async (instruction: string, target: AttachedSelection | null = null, attachment?: ChatAttachment) => {
    const proposals = await runTurn(instruction, target, attachment && { source: attachment })
    // Reassess at most one stale change automatically. Do not start a
    // separate inference for every invalidated hunk after a concurrent edit.
    const stale = proposals?.find(proposal => proposal.status === 'unavailable')
    if (stale) await refreshProposal(stale.id)
  }, [runTurn, refreshProposal])

  const reviewPdf = useCallback(async (review: PdfReviewRequest) => {
    const instruction = t('llm_review_pdf_page_request', { page: review.page })
    await runTurn(instruction, null, undefined, undefined, review)
  }, [runTurn, t])

  const reviseProposal = useCallback((items: EditProposal[], drafts: string[][]) => {
    if (abortControllerRef.current || applyInFlight.current ||
      !messagesRef.current.some(message => items.every(item => message.proposals?.includes(item)))) return false
    const updates = new Map<number, (proposal: EditProposal) => EditProposal>()
    for (const [index, proposal] of items.entries()) {
      const replacements = drafts[index]
      if (proposal.status !== 'pending' || replacements?.length !== proposal.changes.length) return false
      const changes: ProposedChange[] = []
      for (const [i, change] of proposal.changes.entries()) {
        const replacement = replacements[i]
        const revised = revisedChange(proposal.snapshot, change, replacement)
        if (!revised) return false
        if (change.original !== replacement) changes.push(revised)
      }
      if ((!changes.length && !proposal.files.length) || exceedsSourceLimit(proposal.snapshot.length, changes)) return false
      updates.set(proposal.id, current => ({ ...current, changes, error: undefined }))
    }
    updateProposals(updates)
    return true
  }, [updateProposals])

  const decideProposals = useCallback(async (proposals: EditProposal[], apply: boolean, undo = false) => {
    if (!proposals.length || abortControllerRef.current || applyInFlight.current || new Set(proposals.map(proposal => proposal.id)).size !== proposals.length) return false
    const siblings = messagesRef.current.find(message => proposals.every(proposal => message.proposals?.includes(proposal)))?.proposals
    if (!siblings || proposals.some(proposal => undo ? proposal.status !== 'applied' || !proposal.changes.length :
      proposal.status !== 'pending' && !(apply ? proposal.status === 'undone' : proposal.status === 'unavailable'))) return false
    // A task is the unit of approval, even for calls outside the card.
    const tasks = new Set(proposals.filter(item => !item.deleteFile).map(item => item.taskId))
    if (siblings.some(item => !item.deleteFile && tasks.has(item.taskId) && !proposals.includes(item) &&
      (undo ? item.status === 'applied' && item.changes.length : apply || ['pending', 'unavailable'].includes(item.status)))) return false
    const { docId, snapshot } = proposals[0]
    const updateAll = (update: (current: EditProposal) => EditProposal) => updateProposals(new Map(proposals.map(proposal => [proposal.id, update])))
    if (!apply) {
      updateAll(current => ({ ...current, status: 'rejected', attachmentFile: undefined, changes: current.changes.map(change => ({ ...change, target: undefined })) }))
      return false
    }
    const created = new Map(proposals.map(proposal => [proposal.id, [...(proposal.createdFiles || [])]]))
    const originalStatus = new Map(proposals.map(proposal => [proposal.id, proposal.status]))
    // Files cannot be rolled back. If a bulk operation fails partway,
    // mark independently created file-only changes as applied.
    const filesApplied = (proposal: EditProposal) => !proposal.changes.length && proposal.files.length > 0 &&
      proposal.files.every(file => created.get(proposal.id)!.some(entity => entity.path === file.name))
    let creatingProposalId: number | undefined
    async function createFiles(controller: AbortController) {
      for (const proposal of proposals) {
        const createdFiles = created.get(proposal.id)!
        for (const file of proposal.files) {
          if (createdFiles.some(entity => entity.path === file.name)) continue
          controller.signal.throwIfAborted()
          // Background project-tree operation: never change the
          // active file or recreate a retained file after Undo.
          creatingProposalId = proposal.id
          createdFiles.push(await createProposedFile(projectId, file, proposal.attachmentFile, controller.signal))
          updateProposal(proposal.id, current => ({ ...current, createdFiles: [...createdFiles],
            ...('attachmentId' in file && { attachmentFile: undefined }),
          }))
          creatingProposalId = undefined
        }
      }
    }
    if (undo || proposals.some(proposal => proposal.docId !== docId)) {
      const controller = new AbortController()
      applyInFlight.current = controller
      const applied = new Map<ProposedChange, ReviewTarget>()
      const rolledBack = new Map<ProposedChange, ReviewTarget>()
      updateAll(current => ({ ...current, status: 'applying', error: undefined }))
      let failure: ChatMediaError | undefined
      try {
        await applyAcrossDocuments(proposals, activeId.current ?? undefined, async id => {
          const view = await openTarget(id, controller.signal)
          return !controller.signal.aborted && view === getActiveEditor() ? view : undefined
        }, applied, rolledBack, undo, () => createFiles(controller))
      } catch (error) {
        failure = error instanceof ChatMediaError ? error : new ChatMediaError('range_edit_failed')
      } finally {
        if (applyInFlight.current === controller) applyInFlight.current = null
      }
      if (controller.signal.aborted) {
        applied.forEach(releaseReview)
        rolledBack.forEach(releaseReview)
        return false
      }
      applied.forEach(target => tracked.current.add(target))
      rolledBack.forEach(target => tracked.current.add(target))
      updateAll(current => {
        if (applied.has(current.changes[0]) || filesApplied(current)) return {
          ...current, status: undo ? 'undone' : 'applied', undoFailed: false,
          changes: current.changes.map(change => ({ ...change, target: applied.get(change) })),
        }
        const affected = creatingProposalId !== undefined ? current.id === creatingProposalId : !failure?.filename || failure.filename === current.path
        const stale = affected && failure?.code === 'source_changed'
        const error = applied.size ? new ChatMediaError('source_batch_partial') : stale ? undefined : failure
        return {
          ...current, status: stale && !undo ? 'unavailable' : originalStatus.get(current.id)!,
          changes: current.changes.map(change => ({ ...change, target: stale && !undo ? undefined : rolledBack.get(change) ?? change.target })),
          undoFailed: undo && stale, error: affected ? error : undefined,
        }
      })
      return !failure
    }
    if (proposals.some(proposal => proposal.snapshot !== snapshot)) return false
    if (proposals.some(proposal => proposal.deleteFile)) {
      if (proposals.length !== 1) return false
      const proposal = proposals[0]
      const file = proposal.deleteFile!
      if (siblings.some(other => !other.deleteFile && other.status !== 'applied')) return false
      const controller = new AbortController()
      applyInFlight.current = controller
      updateProposal(proposal.id, current => ({ ...current, status: 'applying', error: undefined }))
      try {
        const result = await postChat<{ file: Pick<ProposedFileRemoval, 'id' | 'path'> }>(projectId, 'delete-file', { file }, undefined, controller.signal)
        if (result.file?.id !== file.id || result.file.path !== file.path) throw new ChatMediaError('file_removal_invalid')
        if (!controller.signal.aborted) updateProposal(proposal.id, current => ({ ...current, status: 'applied', error: undefined }))
        return true
      } catch (error) {
        if (!controller.signal.aborted) updateProposal(proposal.id, current => ({ ...current, status: 'pending', error: error instanceof ChatMediaError ? error : new ChatMediaError('file_removal_invalid') }))
        return false
      } finally {
        if (applyInFlight.current === controller) applyInFlight.current = null
      }
    }
    // The entire selected batch uses the same original snapshot. Preserve
    // global source order even when a task has non-contiguous hunks.
    let changes = proposals.flatMap(proposal => proposal.changes).sort((a, b) => a.from - b.from)
    let view = getActiveEditor()
    if (changes.length && view?.state.facet(documentId) !== docId) {
      view = await ensureDocument(proposals[0])
      if (!view || getActiveEditor() !== view) return false
    }
    const anchored = new Map<ProposedChange, ProposedChange>()
    if (changes.length && view && view.state.doc.toString() === snapshot) {
      changes = changes.map(change => {
        if (change.target?.view === view && trackedBounds(change.target)) return change
        const target = trackSnapshotReview(view, docId, view.state.toText(snapshot), change.from, change.to)
        if (!target) return change
        tracked.current.add(target)
        const bound = { ...change, target }
        anchored.set(change, bound)
        return bound
      })
    }
    const invalid = () => {
      const stale = proposals.filter(proposal => proposal.changes.length && (!view || getActiveEditor() !== view || !canReplaceTrackedEdits(view, docId, proposal.changes.map(change => anchored.get(change) ?? change))))
      if (!stale.length && changes.length && (!view || !canReplaceTrackedEdits(view, docId, changes))) return proposals.filter(proposal => proposal.changes.length)
      return stale
    }
    const markUnavailable = (stale: EditProposal[]) => updateProposals(new Map(stale.map(proposal => [proposal.id, (current: EditProposal): EditProposal => ({
      ...current, status: 'unavailable', error: undefined, changes: current.changes.map(change => ({ ...change, target: undefined })),
    })])))
    if (anchored.size) updateAll(current => ({ ...current, changes: current.changes.map(change => anchored.get(change) ?? change) }))
    const initialStale = invalid()
    if (initialStale.length) {
      markUnavailable(initialStale)
      await refreshProposal(initialStale[0].id)
      return false
    }
    const tooLarge = () => changes.length && view && exceedsSourceLimit(view.state.doc.length, changes)
    if (tooLarge()) {
      updateAll(current => ({ ...current, error: new ChatMediaError('range_edit_failed') }))
      return false
    }
    const controller = new AbortController()
    applyInFlight.current = controller
    let stale: EditProposal[] = []
    try {
      if (proposals.some(proposal => proposal.files.some(file => !created.get(proposal.id)!.some(entity => entity.path === file.name)))) {
        updateAll(current => ({ ...current, status: 'applying', error: undefined }))
        await createFiles(controller)
      }
      if (controller.signal.aborted || !messagesRef.current.some(message => proposals.every(proposal => message.proposals?.some(current => current.id === proposal.id)))) return false
      stale = invalid()
      if (tooLarge()) throw new ChatMediaError('range_edit_failed')
      const targets = stale.length ? undefined : !changes.length ? [] : view && getActiveEditor() === view && replaceTrackedEdits(view, docId, changes)
      if (!targets) {
        if (!stale.length) stale = proposals.filter(proposal => proposal.changes.length)
        const staleIds = new Set(stale.map(proposal => proposal.id))
        updateAll(current => ({ ...current, status: staleIds.has(current.id) ? 'unavailable' : filesApplied(current) ? 'applied' : originalStatus.get(current.id)!,
          createdFiles: created.get(current.id), error: undefined,
          changes: staleIds.has(current.id) ? current.changes.map(change => ({ ...change, target: undefined })) : current.changes,
        }))
      } else {
        const newTargets = new Map(changes.map((change, i) => [change, targets[i]]))
        targets.forEach(target => tracked.current.add(target))
        updateAll(current => ({ ...current, status: 'applied', createdFiles: created.get(current.id), error: undefined, undoFailed: false,
          changes: current.changes.map(change => ({ ...change, target: newTargets.get(anchored.get(change) ?? change) })),
        }))
        return true
      }
    } catch (error) {
      if (!controller.signal.aborted) updateAll(current => ({ ...current, status: filesApplied(current) ? 'applied' : originalStatus.get(current.id)!, createdFiles: created.get(current.id),
        error: filesApplied(current) || (creatingProposalId !== undefined && creatingProposalId !== current.id)
          ? undefined : error instanceof ChatMediaError ? error : new ChatMediaError('range_edit_failed') }))
      return false
    } finally {
      if (applyInFlight.current === controller) applyInFlight.current = null
    }
    // The user must approve a fresh proposal. Other changes are untouched.
    if (stale.length && !controller.signal.aborted) await refreshProposal(stale[0].id)
    return false
  }, [projectId, updateProposal, updateProposals, getActiveEditor, refreshProposal, ensureDocument, openTarget])

  const undoProposal = useCallback(async (proposal: EditProposal) => {
    if (abortControllerRef.current || applyInFlight.current || !proposal.changes.length || proposal.status !== 'applied' || !messagesRef.current.some(message => message.proposals?.includes(proposal))) return false
    const related = messagesRef.current.find(message => message.proposals?.includes(proposal))!.proposals!
      .filter(item => item.taskId === proposal.taskId && item.status === 'applied' && item.changes.length)
    if (related.length > 1) return decideProposals(related, true, true)
    let view = getActiveEditor()
    if (view?.state.facet(documentId) !== proposal.docId) view = await ensureDocument(proposal)
    if (!view || view !== getActiveEditor()) return false
    const restored = replaceTrackedEdits(view, proposal.docId, proposal.changes.map(change => ({ ...change, original: change.replacement, replacement: change.original })))
    // Keep the ranges of the restored original text for a safe Reapply.
    if (restored) restored.forEach(target => tracked.current.add(target))
    updateProposal(proposal.id, current => restored ? { ...current, status: 'undone', undoFailed: false, error: undefined, changes: current.changes.map((change, i) => ({ ...change, target: restored[i] })) }
      : { ...current, undoFailed: true })
    return !!restored
  }, [decideProposals, updateProposal, getActiveEditor, ensureDocument])

  const clearMessages = useCallback(() => {
    stopGeneration()
    applyInFlight.current?.abort()
    reviewContextRef.current = undefined
    previousAttachment.current = undefined
    publish([])
  }, [stopGeneration, publish])

  function editInsertion(message: Message, content: string) {
    publish(messagesRef.current.map(item => item === message ? { ...item, content } : item))
  }

  return {
    messages,
    editInsertion,
    resuming,
    continueConversion,
    isLoading,
    liveActivity,
    liveModel,
    searchMode,
    webSearchAllowed,
    toggleWebSearch,
    searchSaveFailed,
    sendMessage,
    reviewPdf,
    decideProposals,
    reviseProposal,
    undoProposal,
    refreshProposal,
    stopGeneration,
    clearMessages,
    models,
    selectedModel,
    setSelectedModel: selectModel,
    modelsLoaded,
    hasModels: models.length > 0,
  }
}
