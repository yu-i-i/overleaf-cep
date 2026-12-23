import { parentPort, workerData } from 'node:worker_threads'

// overleaf-lab: deterministic scan hints, computed mechanically from the stripped
// source and appended to the document in every pass. An LLM attends over the whole
// prompt, but a single forward pass cannot be TRUSTED to have checked every line for
// an absence claim: in practice it asserts the absence and quotes a few well-behaved
// examples. Greppable patterns are therefore scanned in code (exhaustive by
// construction) and the model receives ground truth: counts it can rely on, and
// candidate violations it must judge in context.
//
// The BUILT-INS are only language- and policy-neutral LaTeX structure counts. All
// content patterns (words to avoid, first-person forms, forbidden sources...) are
// policy, and policy belongs to the RUBRIC being checked, not to this file: they
// come in via the rubric's own "scan patterns" field (see parseScanPatterns). Those
// patterns may over-capture freely; context judgement is the model's half of the
// bargain, exhaustiveness is ours.
function buildScanHints(strippedDocs, customPatterns = []) {
  const count = re =>
    strippedDocs.reduce((n, d) => n + (d.text.match(re) || []).length, 0)
  const collect = (re, cap) => {
    const hits = []
    for (const d of strippedDocs) {
      for (const line of d.text.split('\n')) {
        if (hits.length >= cap) {
          return hits
        }
        if (re.test(line)) {
          hits.push(`${d.path}: "${line.trim().slice(0, 120)}"`)
        }
      }
    }
    return hits
  }

  const figures = count(/\\begin\{figure/g)
  const tables = count(/\\begin\{(?:table|longtable)/g)
  const captions = count(/\\caption/g)
  const equations = count(/\\begin\{(?:equation|align|gather|multline)/g)
  const refs = count(/\\ref\{/g)
  const cites = count(/\\cite\{/g)
  const listings = count(/\\begin\{(?:lstlisting|verbatim)/g)

  const fmt = (label, hits) =>
    hits.length === 0
      ? `- ${label}: none found (mechanically verified over the whole source)`
      : `- ${label} (${hits.length} candidate${
          hits.length === 1 ? '' : 's'
        }, judge each in context): ${hits.join(' | ')}`

  const lines = [
    'SCAN HINTS (computed mechanically from the LaTeX source; exhaustive for the listed patterns):',
    `- Counts: ${figures} figure environments, ${tables} table environments, ${captions} \\caption, ${equations} equation environments, ${refs} \\ref, ${cites} \\cite, ${listings} code listing environments.`,
  ]
  // overleaf-lab: rubric-defined scans (see parseScanPatterns): exhaustive scan by
  // code, context judgement by the model.
  for (const { label, regex } of customPatterns) {
    lines.push(fmt(label, collect(regex, 15)))
  }
  return lines.join('\n')
}

// overleaf-lab: parse a RUBRIC's scan patterns (each rubric carries its own, edited
// next to its guidelines in the settings page, so the patterns live and die with the
// policy that motivates them). One per line, "Label :: regex" (case-insensitive); a
// line without "::" is used as both label and pattern, so a plain word works as-is.
// The save endpoint already refuses invalid regexes, but settings written by other
// means must not break a review, so invalid lines are skipped here too. Capped to
// keep the hint block small.
function parseScanPatterns(text) {
  const patterns = []
  for (const rawLine of String(text || '').split('\n')) {
    if (patterns.length >= 20) {
      break
    }
    const line = rawLine.trim()
    if (!line) {
      continue
    }
    const sep = line.indexOf('::')
    const label = (sep === -1 ? line : line.slice(0, sep)).trim()
    const body = (sep === -1 ? line : line.slice(sep + 2)).trim()
    if (!body) {
      continue
    }
    try {
      patterns.push({ label: label || body, regex: new RegExp(body, 'i') })
    } catch {
      continue
    }
  }
  return patterns
}

parentPort.postMessage(buildScanHints(workerData.docs, parseScanPatterns(workerData.patterns)))
