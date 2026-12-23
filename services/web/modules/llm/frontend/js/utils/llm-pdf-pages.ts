import { loadPdfDocumentFromUrl } from '@/features/pdf-preview/util/pdf-js'
import { maxPdfPages } from '../../../common/chat-media.mjs'
import {
  ChatMediaError,
  uploadLimit,
  type ChatAttachment,
  type RenderedPdf,
} from './llm-chat-media'

export async function renderPdfPages(
  project: string,
  source: ChatAttachment,
  signal: AbortSignal
): Promise<RenderedPdf> {
  signal.throwIfAborted()
  const local = 'file' in source
  const url = local
    ? URL.createObjectURL(source.file)
    : '/project/' + project + '/file/' + source.id
  const task = loadPdfDocumentFromUrl(url)
  let destroying: Promise<void> | undefined
  const destroy = () => {
    destroying ??= task.destroy()
    return destroying
  }
  const abort = () => {
    void destroy().catch(() => {})
  }
  signal.addEventListener('abort', abort, { once: true })
  try {
    const pdf = await task.promise
    if (pdf.numPages > maxPdfPages)
      throw new ChatMediaError('pdf_too_many_pages')
    const pages: File[] = []
    const pageTexts: (string | null)[] = []
    let size = 0
    for (let index = 1; index <= pdf.numPages; index++) {
      signal.throwIfAborted()
      const page = await pdf.getPage(index)
      const canvas = document.createElement('canvas')
      try {
        const unit = page.getViewport({ scale: 1 })
        const viewport = page.getViewport({
          scale: Math.min(2.5, 2000 / Math.max(unit.width, unit.height)),
        })
        canvas.width = Math.max(1, Math.ceil(viewport.width))
        canvas.height = Math.max(1, Math.ceil(viewport.height))
        const context = canvas.getContext('2d')
        if (!context) throw new ChatMediaError('pdf_unreadable')
        await page.render({
          canvas,
          canvasContext: context,
          viewport,
          background: 'white',
        }).promise
        const blob = await new Promise<Blob>((resolve, reject) =>
          canvas.toBlob(
            (result) =>
              result
                ? resolve(result)
                : reject(new ChatMediaError('pdf_unreadable')),
            'image/jpeg',
            0.92
          )
        )
        size += blob.size
        if (size > uploadLimit()) throw new ChatMediaError('media_too_large')
        pages.push(
          new File([blob], 'page-' + index + '.jpg', { type: 'image/jpeg' })
        )
        // PDF.js can extract an existing text layer, not perform OCR. Keep
        // the page image even if the layer is missing or extraction fails.
        let text: string | null = null
        try {
          const content = await page.getTextContent()
          text = content.items.map(item => 'str' in item
            ? item.str + (item.hasEOL ? '\n' : ' ')
            : '').join('').trim() || null
        } catch {
          signal.throwIfAborted()
        }
        signal.throwIfAborted()
        pageTexts.push(text)
      } finally {
        canvas.width = canvas.height = 0
        page.cleanup()
      }
    }
    return { pages, pageTexts }
  } catch (error) {
    signal.throwIfAborted()
    if (error instanceof ChatMediaError) throw error
    throw new ChatMediaError('pdf_unreadable')
  } finally {
    signal.removeEventListener('abort', abort)
    try {
      await destroy()
    } finally {
      if (local) URL.revokeObjectURL(url)
    }
  }
}
