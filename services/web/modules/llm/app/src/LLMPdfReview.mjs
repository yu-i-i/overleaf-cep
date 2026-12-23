import { validProjectFilePath } from '../../common/source-files.mjs'
import { mediaError } from './LLMErrors.mjs'

export const pdfMarkerRule = 'Report unresolved citation or reference markers such as [?], [Gre93, ?], (?), (??) and Section ?? as rendering errors. Distinguish ordinary punctuation. A marker alone does not establish a missing bibliography entry.'

export function readPdfReview(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null
  const { page } = value
  const positive = n => Number.isSafeInteger(n) && n > 0
  if (!positive(page) ||
      Object.keys(value).some(key => key !== 'page')) return null
  return { page }
}

// A continuation carries approximate locations, not a claim that the old
// compiled page is still current. These hints never authorize source access.
export function readPdfReviewContext(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null
  const { page, locations } = value
  const positive = n => Number.isSafeInteger(n) && n > 0
  if (!positive(page) || !Array.isArray(locations) || !locations.length || locations.length > 8 ||
      Object.keys(value).some(key => !['page', 'locations'].includes(key)) ||
      locations.some(location => !location || !validProjectFilePath(location.path) || !positive(location.line) ||
        Object.keys(location).some(key => !['path', 'line'].includes(key)))) return null
  return { page, locations }
}

// Collect actual visual evidence before requesting inference. Never silently
// downgrade a visual review to a text-only answer.
export async function collectPdfReview(review, inspect, pageDiagnostics) {
  const unavailable = () => mediaError('pdf_review_unavailable', 422)
  if (!inspect) throw unavailable()
  // Map only relevant diagnostics from the same fresh build; do not inject
  // document-wide warnings into an otherwise page-scoped review.
  const result = await inspect('render_pdf_page', { page: review.page })
  if (!result?.image || result.stale !== false || result.page !== review.page) throw unavailable()
  const report = await pageDiagnostics?.(review.page)
  const reviewInstructions = [
    `Review only the visual layout and rendering of compiled PDF page ${review.page}. Identify layout and rendering defects, including overlaps, overflow, clipping, obscured content, excessive spacing, gaps and incorrectly rendered text or formulas. Do not review mathematical, scientific or factual correctness.`,
    pdfMarkerRule,
    'Use mapped diagnostics as hints, not proof.',
    'Briefly state each defect and its cause. Correct the underlying cause while preserving the document’s content. If uncertain, report the problem without a speculative edit. Summarize the rest of the page and essential limits in one sentence. Do not claim a correction is verified without recompilation.',
  ]
  const instructions = [...reviewInstructions,
    ...(report ? ['The page diagnostics are already supplied. Reuse them without calling get_problems again.'] : []),
    'If the source location is unknown, prefer locate_pdf_source (SyncTeX) at the affected region. The active file may be unrelated. Use read_lines with the mapped path and a short range around the mapped line. If mapping is unavailable, search distinctive text or inspect project paths.',
    'Reuse source already read. Avoid unrelated files and large coordinate lists. Check dependencies if needed. Propose a concrete edit as soon as the evidence is sufficient. If the page is clean, answer directly.',
    'Include the findings with the proposal or in its summary.',
  ].join('\n')
  return { pages: [result], instructions, completionInstructions: reviewInstructions.join('\n'), ...(report && { report }) }
}
