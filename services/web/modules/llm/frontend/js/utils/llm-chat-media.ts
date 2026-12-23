import getMeta from '@/utils/meta'
import { validProposedFiles } from '../../../common/source-files.mjs'
import { maxMediaBytes, maxChatPayloadBytes } from '../../../common/chat-media.mjs'

export type ChatAttachment =
  | { name: string; file: File }
  | { name: string; id: string }
export type CreatedSourceFile = {
  id: string
  path: string
}
export type RenderedPdf = { pages: File[]; pageTexts: (string | null)[] }
export type PreparedAttachment = { source: ChatAttachment; pdf?: RenderedPdf }
export type EditPosition = { line: number; column: number; wholeLine: boolean }
export type PdfInspectionOperation = 'render_pdf_page' | 'get_problems' | 'locate_pdf_source'
export type AttachmentPreview = {
  anchor?: string
  prefix?: string
  kind: 'cursor' | 'insert' | 'file' | 'source'
  path?: string
  startLine?: number
  plain: boolean
}
type ModelStreamEvent = { preview?: AttachmentPreview; reset?: boolean; text?: string; reasoning?: string; finished?: boolean; failed?: boolean; durationMs?: number; inspection?: PdfInspectionOperation; inspectionDone?: boolean }
export type CitationSource = { url: string; title: string }
export type DocumentActivity = {
  operation: 'reasoning' | 'pdf_page' | 'pdf_source' | 'problems' | 'web_search' | 'external_web_search' | 'web_fetch' | 'list_files' | 'open' | 'read' | 'search' | 'search_source' | 'preamble' | 'preamble_unavailable' | 'plan' | `debug_${string}`
  path?: string
  start?: number
  end?: number
  query?: string
  summary?: string
  durationMs?: number
  interrupted?: boolean
  reasoningKind?: 'trace' | 'summary'
}
// Older servers can include hidden events in streamed and complete replies.
export function isVisibleActivity(step: DocumentActivity) {
  return step.operation !== 'plan' && !step.operation.startsWith('debug_')
}

export type SourceEdit = { from: number; to: number; replacement: string }
export type ProposedFile = { name: string; source: string } | { name: string; attachmentId: string; mediaType: string }
export type ProposedFileRemoval = { path: string; id: string; type: 'doc' | 'file'; revision: string }
export type ApprovalGroup = { label?: string; changes: number[]; files: number[] }
export type SourceProposal = { docId: string; path: string; snapshot?: string; changes: SourceEdit[]; files: ProposedFile[]; deleteFiles?: ProposedFileRemoval[]; approvalGroups?: ApprovalGroup[] }
export type MediaReply = {
  continuationFormat?: 'text' | 'fragment' | 'standalone'
  continued?: boolean
  stopReason?: 'token_limit' | 'reasoning_only' | 'context_limit' | 'blocked' | 'empty' | 'unclosed_fence' | 'missing_wrappers' | 'unknown'
  attachmentOutput?: 'cursor' | 'incomplete' | 'destination_unavailable'
  picture?: Extract<ProposedFile, { attachmentId: string }>
  text: string
  sources?: CitationSource[]
  editProposal?: SourceProposal
  editProposals?: SourceProposal[]
  explanation?: string
  reasoningSummary?: string
  reasoningLimitReached?: boolean
  warning?: string
  documentActivity?: DocumentActivity[]
}
export const uploadLimit = () =>
  Math.min(
    getMeta('ol-ExposedSettings')?.maxUploadSize || maxMediaBytes,
    maxMediaBytes
  )

export class ChatMediaError extends Error {
  constructor(
    readonly code: string,
    readonly status?: number,
    readonly filename?: string,
    readonly reasoningLimitReached = false
  ) {
    super(code)
  }
}

export async function createProposedFile(projectId: string, file: ProposedFile, original: File | undefined, signal: AbortSignal) {
  if (!validProposedFiles([file])) throw new ChatMediaError('source_file_invalid')
  if ('attachmentId' in file && !original) throw new ChatMediaError('media_missing')
  const result = await postChat<{ file: CreatedSourceFile }>(projectId, 'source-file', {
    ...('source' in file && { source: file.source }), filename: file.name,
  }, 'attachmentId' in file && original ? { source: { name: original.name, file: original } } : undefined, signal)
  if (result.file?.path !== file.name || !/^[a-f\d]{24}$/i.test(result.file.id)) throw new ChatMediaError('source_file_invalid')
  return result.file
}

export async function postChat<T>(
  project: string,
  endpoint: 'chat' | 'source-file' | 'delete-file',
  payload: Record<string, unknown>,
  attachment: PreparedAttachment | undefined,
  outerSignal: AbortSignal,
  onActivity?: (activity: DocumentActivity) => void,
  onModelStream?: (event: ModelStreamEvent) => void,
  pdfPagesRequired = false
): Promise<T> {
  const preparePdf = async () => {
    if (!attachment || attachment.pdf) return
    const { renderPdfPages } = await import('./llm-pdf-pages')
    attachment.pdf = await renderPdfPages(project, attachment.source, outerSignal)
  }
  if (endpoint === 'chat' && pdfPagesRequired && attachment && /\.pdf$/i.test(attachment.source.name)) {
    await preparePdf()
  }
  const send = async () => {
    const source = attachment?.source
    const files =
      attachment?.pdf?.pages || (source && 'file' in source ? [source.file] : [])
    const body = {
      ...payload,
      ...(onModelStream && { streamModel: true }),
      ...(endpoint === 'chat' && attachment?.pdf && source && 'file' in source && { originalPdfName: source.name }),
      ...(endpoint === 'chat' && attachment?.pdf && source && 'id' in source && { originalPdfId: source.id }),
      ...(!files.length &&
        source &&
        'id' in source && { projectFileId: source.id }),
    }
    const headers: Record<string, string> = {
      'X-CSRF-Token': getMeta('ol-csrfToken'),
      Accept: onActivity ? 'application/x-ndjson, application/json' : 'application/json',
    }
    let data: FormData | string
    if (files.length) {
      const form = new FormData()
      let serialized: string
      if (endpoint === 'chat' && attachment?.pdf) {
        const { pageTexts } = attachment.pdf
        serialized = JSON.stringify({ ...body, pdfPageTexts: pageTexts })
        // Text is supplementary. Do not make a previously valid image upload
        // fail because the combined payload exceeds the existing form limit.
        if (new TextEncoder().encode(serialized).length > maxChatPayloadBytes) {
          serialized = JSON.stringify({ ...body, pdfPageTexts: pageTexts.map(() => null) })
        }
      } else {
        serialized = JSON.stringify(body)
      }
      form.append('payload', serialized)
      for (const file of files) form.append('attachment', file)
      data = form
    } else {
      data = JSON.stringify(body)
      headers['Content-Type'] = 'application/json'
    }
    const response = await fetch('/project/' + project + '/llm/' + endpoint, {
      method: 'POST',
      credentials: 'same-origin',
      headers,
      body: data,
      signal: outerSignal,
    })
    if (!response.ok) {
      const error = await response.json().catch(() => ({}))
      const code =
        endpoint !== 'chat' && response.status === 403 && !error.error
          ? 'source_write_required'
          : error.error || 'media_request_failed'
      throw new ChatMediaError(
        code, response.status, typeof error.filename === 'string' ? error.filename : undefined,
        error.reasoningLimitReached === true
      )
    }
    if (response.headers.get('Content-Type')?.includes('application/x-ndjson')) {
      if (!response.body) throw new ChatMediaError('media_incomplete')
      const reader = response.body.getReader()
      const decoder = new TextDecoder()
      let pending = ''
      try {
        for (;;) {
          const { value, done } = await reader.read()
          pending += decoder.decode(value, { stream: !done })
          const lines = pending.split('\n')
          pending = lines.pop() || ''
          for (const line of lines) {
            if (!line.trim()) continue
            const event = JSON.parse(line)
            if (event.type === 'activity') onActivity?.(event.activity)
            else if (event.type === 'model_stream') onModelStream?.(event.delta)
            else if (event.type === 'result') return event.result as T
            else if (event.type === 'error') {
              throw new ChatMediaError(
                event.error, event.status, typeof event.filename === 'string' ? event.filename : undefined,
                event.reasoningLimitReached === true
              )
            }
          }
          if (done) break
        }
        throw new ChatMediaError('media_incomplete')
      } finally {
        await reader.cancel().catch(() => {})
        reader.releaseLock()
      }
    }
    return response.json() as Promise<T>
  }
  try {
    return await send()
  } catch (error) {
    if (
      !(error instanceof ChatMediaError) ||
      error.code !== 'pdf_pages_required' ||
      endpoint !== 'chat' ||
      !attachment ||
      attachment.pdf
    )
      throw error
  }
  await preparePdf()
  return send()
}
