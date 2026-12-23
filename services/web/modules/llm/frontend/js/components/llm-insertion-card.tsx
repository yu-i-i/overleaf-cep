import { type ReactNode, useEffect, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { useFileTreePathContext } from '@/features/file-tree/contexts/file-tree-path'
import { useRootDoc } from '@/shared/hooks/use-root-doc'
import { useEditorOpenDocContext } from '@/features/ide-react/context/editor-open-doc-context'
import { useLLMTargetDocument } from '../hooks/use-llm-target-document'
import { useLLMEditCompile } from '../hooks/use-llm-edit-compile'
import { CompileButton, SuggestionCard } from './llm-edit-proposal'
import { useLLMComposer } from '../context/llm-composer-context'
import { documentId, insertionDiff, trackInsertion, insertionPosition, insertTracked, undoTracked, releaseReview, subscribeInsertionChanges, type ReviewTarget } from '../extensions/llm-selection'
import getMeta from '@/utils/meta'
import { ChatMediaError, createProposedFile, type MediaReply } from '../utils/llm-chat-media'
import { ChatFailure } from './llm-chat-media-result'
import CompileFixDiff, { type CompileSuggestion } from './llm-compile-fix-diff'

type Props = {
  continueButton?: ReactNode
  text?: string
  disabled: boolean
  onEdit: (text: string) => void
  picture?: { proposal: NonNullable<MediaReply['picture']>; file: File }
}

export default function LLMInsertionCard({ text = '', disabled, onEdit, picture, continueButton }: Props) {
  const { t } = useTranslation()
  const { editor } = useLLMComposer()
  const { currentDocumentId } = useEditorOpenDocContext()
  const openTarget = useLLMTargetDocument(editor, currentDocumentId)
  const [opening, setOpening] = useState(false)
  const { pathInFolder } = useFileTreePathContext()
  const getRootDoc = useRootDoc()
  const [status, setStatus] = useState<'pending' | 'applied' | 'undone' | 'rejected'>('pending')
  const [draft, setDraft] = useState<string>()
  const upload = useRef<AbortController>()
  const [uploading, setUploading] = useState(false)
  const [uploaded, setUploaded] = useState(false)
  const [uploadError, setUploadError] = useState<ChatMediaError>()
  const [failure, setFailure] = useState('')
  const anchorRef = useRef<ReviewTarget>()
  const insertedRef = useRef<ReviewTarget>()
  const insertedText = useRef('')
  const [applied, setApplied] = useState<CompileSuggestion>()
  const [expanded, setExpanded] = useState(true)
  const [, refreshPosition] = useState(0)
  const docId = editor?.state.facet(documentId)
  const root = getRootDoc()
  const compile = useLLMEditCompile(root.rootResourcePath)
  const finished = status === 'applied'
  // Cursor previews follow the open editor. Approval pins the range for upload and Undo.
  const active = editor?.dom.isConnected && docId && currentDocumentId === docId
  const position = !active || finished || status === 'rejected' ? undefined
    : uploading && anchorRef.current ? insertionPosition(anchorRef.current, editor) : editor.state.selection.main.head
  const preview: CompileSuggestion | undefined = position === undefined || !editor || !docId || !text ? undefined : {
    path: pathInFolder(docId) || '', docId,
    ...insertionDiff(editor.state, position, text),
  }
  const shownDiff = applied || preview

  useEffect(() => {
    return () => {
      upload.current?.abort()
      if (anchorRef.current) releaseReview(anchorRef.current)
      if (insertedRef.current) releaseReview(insertedRef.current)
    }
  }, [])

  useEffect(() => {
    if (!editor || finished || status === 'rejected') return
    return subscribeInsertionChanges(editor, () => refreshPosition(value => value + 1))
  }, [editor, finished, status])

  async function insert() {
    if (upload.current || !editor || !docId || !preview || busy ||
        !editor.dom.isConnected || editor.state.facet(documentId) !== docId) return
    const insertionTarget = trackInsertion(editor)
    if (!insertionTarget) { setFailure('insertion_failed'); return }
    anchorRef.current = insertionTarget
    try {
      await insertAt(insertionTarget, editor, docId)
    } finally {
      releaseReview(insertionTarget)
      anchorRef.current = undefined
    }
  }

  async function insertAt(insertionTarget: ReviewTarget, editor: ReviewTarget['view'], docId: string) {
    if (picture && !uploaded) {
      const controller = new AbortController()
      upload.current = controller
      setUploading(true)
      setUploadError(undefined)
      try {
        await createProposedFile(getMeta('ol-project_id'), picture.proposal, picture.file, controller.signal)
        if (controller.signal.aborted) return
        setUploaded(true)
      } catch (error) {
        if (!controller.signal.aborted) setUploadError(error instanceof ChatMediaError ? error : new ChatMediaError('media_request_failed'))
        return
      } finally {
        upload.current = undefined
        if (!controller.signal.aborted) setUploading(false)
      }
      if (!editor.dom.isConnected || editor.state.facet(documentId) !== docId || getRootDoc().rootDocId !== root.rootDocId) {
        setFailure('insertion_target_changed')
        return
      }
    }
    const snippet = text
    const pos = insertionPosition(insertionTarget)
    if (!snippet || pos === undefined) { setFailure('insertion_failed'); return }
    const actual = editor.state.toText(snippet).toString()
    const diff = insertionDiff(editor.state, pos, actual)
    const inserted = insertTracked(insertionTarget, actual)
    if (!inserted) { setFailure('insertion_failed'); return }
    insertedRef.current = inserted
    setApplied({ path: pathInFolder(docId) || '', docId, ...diff })
    insertedText.current = actual
    setFailure('')
    setStatus('applied')
    compile.prepare(root.rootResourcePath)
  }

  async function undoInsertion() {
    const inserted = insertedRef.current
    if (!inserted || !applied || busy) return
    setOpening(true)
    const view = await openTarget(applied.docId)
    setOpening(false)
    if (!view) {
      setFailure('open_failed')
      return
    }
    if (!undoTracked(inserted, insertedText.current, view)) {
      setFailure('undo_failed')
      return
    }
    insertedRef.current = undefined
    setApplied(undefined)
    setFailure('')
    setStatus('undone')
    compile.prepare(getRootDoc().rootResourcePath)
  }

  const pending = status === 'pending'
  const busy = disabled || uploading || opening || compile.busy
  const atCursor = t('llm_insert_at_cursor')
  return (
    <div className="llm-insertion-card">
      <SuggestionCard name={shownDiff?.path || atCursor}
        explanation={finished ? t('llm_inserted_at_cursor') : shownDiff ? atCursor : ''}
        status={status} expanded={expanded} toggle={() => setExpanded(value => !value)}
        busy={busy} editing={draft !== undefined} cancel={() => setDraft(undefined)}
        save={() => {
          if (!draft?.trim() || draft.includes('\0')) return
          onEdit(draft)
          setDraft(undefined)
        }}
        edit={pending ? () => setDraft(text) : undefined}
        reject={pending ? () => {
          setApplied(preview)
          setStatus('rejected')
          setFailure('')
        } : undefined}
        blocked={!preview || !root.rootDocId}
        apply={pending ? insert : undefined}
        undo={finished ? undoInsertion : undefined}
        reapply={status === 'undone' ? insert : undefined}
        compileButton={<CompileButton compile={compile} busy={busy} />}
        continueButton={continueButton}>
        {picture && status !== 'rejected' && <p>{uploaded
          ? t('llm_picture_retained')
          : t('llm_picture_upload')} <code>{picture.proposal.name}</code></p>}
        {uploadError && <p role="alert"><ChatFailure error={uploadError} /></p>}
        {failure && <p role="alert">{failure === 'open_failed'
          ? t('llm_target_open_failed')
          : failure === 'insertion_target_changed'
          ? t('llm_insertion_upload_changed')
          : failure === 'undo_failed' ? t('llm_insertion_undo_failed')
          : t('llm_insertion_failed')}</p>}
        {!preview && !applied && status !== 'rejected' && <p>{t('llm_open_insertion_target')}</p>}
        {draft !== undefined ? <label>
          {atCursor}
          <textarea className="form-control font-monospace" rows={Math.min(16, draft.split('\n').length + 2)}
            value={draft} disabled={busy} onChange={event => setDraft(event.target.value)} />
          {!draft.trim() && t('llm_empty_insertion')}
        </label> : shownDiff ? <CompileFixDiff suggestion={shownDiff} lineBased />
          : <pre className="llm-insertion-source" dir="ltr"><code>{text}</code></pre>}
        {compile.phase === 'unavailable' && <span role="status">{t('llm_compile_unverified')}</span>}
      </SuggestionCard>
    </div>
  )
}
