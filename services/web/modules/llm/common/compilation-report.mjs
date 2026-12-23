// Reuse the diagnostic report allowance for raw logs. Preserve verbatim
// excerpts, including both the beginning and the end of oversized logs.
export const MAX_DIAGNOSTIC_BYTES = 24 * 1024

export function rawLogExcerpt(log, maxBytes = MAX_DIAGNOSTIC_BYTES) {
  const encoder = new TextEncoder()
  const bytes = encoder.encode(log)
  if (bytes.length <= maxBytes) return { rawLog: log, rawLogTruncated: false }
  const decoder = new TextDecoder()
  const separator = '\n[... log excerpt omitted ...]\n'
  // Reserve room for the omission marker and replacement characters at UTF-8
  // boundaries. Do not generate or interpret diagnostic messages here.
  const half = Math.floor((maxBytes - encoder.encode(separator).length - 6) / 2)
  if (half <= 0) return { rawLogTruncated: true }
  return {
    rawLog: decoder.decode(bytes.subarray(0, half)) + separator + decoder.decode(bytes.subarray(bytes.length - half)),
    rawLogTruncated: true,
  }
}

// Extract a search term from compiler output, never from translated help.
// A summary needs an individual warning from the same build.
export function diagnosticKey(entry, related = []) {
  if (!entry || !['warning', 'error'].includes(entry.level)) return
  const text = [entry.message, entry.raw, entry.content].join('\n')
  const hit = /\b(citation|database entry for|label|reference)\s+[\x60'"‘“]([^\s{}]{1,256}?)['"\x60’”]/i.exec(text)
  if (hit) {
    const kind = hit[1].toLowerCase()
    return { key: hit[2], kind: kind === 'database entry for' ? 'citation' : kind }
  }
  if (!related.length) return
  const summary = /\b(?:undefined (references|citations)|multiply[- ]defined (labels))\b/i.exec(text)
  if (!summary) return
  const kinds = summary[2] ? ['label'] :
    summary[1].toLowerCase() === 'citations' ? ['citation'] : ['reference', 'citation']
  for (const other of related) {
    const term = diagnosticKey(other)
    if (term && kinds.includes(term.kind)) return { ...term, other }
  }
}

// Keep the first error and nearby log entries from both sides of the
// selected row. A summary can be separated from the detailed warnings.
// Preserve compiler order and let the model decide which entries matter.
export const MAX_RELATED_DIAGNOSTICS = 24

export function surroundingDiagnostics(entries, index) {
  const selected = new Set()
  const firstError = entries.findIndex(entry => entry.level === 'error')
  function add(i) {
    const item = entries[i]
    if (!item || i === index || selected.size >= MAX_RELATED_DIAGNOSTICS ||
        !['error', 'warning', 'typesetting'].includes(item.level)) return
    selected.add(i)
  }
  add(firstError)
  const detail = diagnosticKey(entries[index], entries)?.other
  if (detail) add(entries.indexOf(detail))
  // Keep the edges of long logs as well. A build may report a warning
  // near the beginning and the corresponding summary only at the end.
  add(entries.findIndex(item => item.level === 'warning'))
  add(entries.findLastIndex(item => item.level === 'warning'))
  for (let distance = 1; distance <= entries.length && selected.size < MAX_RELATED_DIAGNOSTICS; distance++) {
    add(index - distance)
    add(index + distance)
  }
  const relatedDiagnostics = [...selected].sort((a, b) => a - b).map(i => {
    const { level, file, line, message, raw, content } = entries[i]
    return {
      earlier: i < index, level, file, line, message: message?.slice(0, 500),
      ...(raw && raw !== message && { raw: raw.slice(0, 500) }),
      ...(content && content !== message && content !== raw && { content: content.slice(0, 500) }),
    }
  })
  return { relatedDiagnostics, showHint: firstError >= 0 && (index < 0 || firstError < index) }
}
