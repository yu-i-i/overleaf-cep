import { readOutputObject } from './LLMStructuredResponse.mjs'

// Some review endpoints wrap the JSON in prose or a Markdown fence.
export function readReviewObject(text) {
  if (typeof text !== 'string') return null
  const first = text.indexOf('{')
  const last = text.lastIndexOf('}')
  return first >= 0 && last > first ? readOutputObject(text.slice(first, last + 1)) : null
}

// A technical failure is assigned by the application. It must never be
// accepted as a verdict from the model or offered in its output schema.
export const reviewStatuses = ['ok', 'partial', 'missing', 'na']

export function readReviewItems(text) {
  const items = readReviewObject(text)?.items
  if (!Array.isArray(items) || !items.length || !items.every(item => reviewStatuses.includes(item?.status))) return null
  return items
}

const MAX_EVIDENCE_LENGTH = 600

// Merge only one requirement at a time. An incomplete check cannot pass
// even if every file with a usable verdict passed.
export function mergeFileItems(requirement, fileResults) {
  const failed = fileResults.filter(item => item.status === 'failed')
  const findings = fileResults.filter(item => item.status === 'missing' || item.status === 'partial')
  const status = ['missing', 'partial', 'ok'].find(value => fileResults.some(item => item.status === value)) ?? 'na'
  const suggestion = fileResults.find(item => item.status === status && item.suggestion)?.suggestion || ''
  const describe = items => items.slice(0, 5).map(item => `${item.path}: ${item.evidence}`).join(' | ')
  let evidence
  if (failed.length) {
    // Preserve known findings even when a different file failed.
    evidence = `${failed.length} of ${fileResults.length} file checks failed. ${describe(failed)}`
    if (findings.length) evidence = `${evidence.slice(0, MAX_EVIDENCE_LENGTH / 2)} Other findings: ${describe(findings)}`
  } else if (status === 'ok') {
    const ok = fileResults.filter(item => item.status === 'ok').length
    const na = fileResults.length - ok
    evidence = `Checked file by file: ${ok}/${fileResults.length} files ok${na ? `, ${na} n.a.` : ''}`
  } else {
    evidence = describe(fileResults.filter(item => item.status === status))
  }
  return {
    requirement,
    status: failed.length ? 'failed' : status,
    evidence: evidence.slice(0, MAX_EVIDENCE_LENGTH),
    suggestion: suggestion.slice(0, MAX_EVIDENCE_LENGTH),
  }
}
