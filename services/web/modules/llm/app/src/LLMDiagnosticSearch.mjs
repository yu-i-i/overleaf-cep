const MAX_CANDIDATES = 5

// Bounded optimal string alignment distance. Edits include adjacent
// transpositions. A changed digit counts just like any other character.
// Only the model can assess whether two keys describe the same work.
function keyDistance(a, b, limit) {
  if (Math.abs(a.length - b.length) > limit) return Infinity
  let previous = Array.from({ length: b.length + 1 }, (_, i) => i)
  let older
  for (let i = 1; i <= a.length; i++) {
    const row = [i]
    let best = i
    for (let j = Math.max(1, i - limit); j <= Math.min(b.length, i + limit); j++) {
      let cost = Math.min((row[j - 1] ?? limit) + 1, (previous[j] ?? limit) + 1,
        previous[j - 1] + Number(a[i - 1] !== b[j - 1]))
      if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) {
        cost = Math.min(cost, older[j - 2] + 1)
      }
      row[j] = cost
      best = Math.min(best, cost)
    }
    if (best > limit) return Infinity
    older = previous
    previous = row
  }
  return previous[b.length]
}

// Return search facts only. A matching line may be a comment, an unused file
// or a reference. The model determines which inputs and declarations matter.
export async function searchDiagnosticKey({ key, kind }, paths, load, show, maxLines, maxText) {
  const citation = kind === 'citation'
  const bibliography = citation || kind === 'label'
  const query = key.toLowerCase()
  const checked = []
  const entries = []
  const nearest = []
  const distanceLimit = query.length >= 8 ? 2 : 1
  const unreadable = []
  const locations = []
  const declarations = []
  const setupLines = []
  let inline = false
  for (const path of paths) {
    const database = /\.bib$/i.test(path)
    if (database && !bibliography) continue
    if (!database && !/\.(tex|ltx|sty|cls|tikz|dtx|cfg|def|txt)$/i.test(path)) continue
    const doc = await load(path, false)
    if (!doc) {
      unreadable.push(path)
      continue
    }
    if (database) {
      checked.push(path)
      // Look at entry headers only. A field value containing the same text
      // does not establish a match. Keep the spelling used by the database.
      const header = /^[ \t\ufeff]*@([a-z][\w-]*)\s*[{(]\s*([^,\s{}()]+)\s*,/gim
      for (const match of doc.source.matchAll(header)) {
        const [, type, name] = match
        if (/^(comment|string|preamble)$/i.test(type)) continue
        const folded = name.toLowerCase()
        if (folded !== query) {
          if (!citation || entries.length) continue
          // Prefer earlier hits at equal distance. Once the list is full
          // only a strictly closer match can displace the last one.
          const limit = nearest.length < MAX_CANDIDATES ? distanceLimit : nearest.at(-1).distance - 1
          if (!limit) continue
          const distance = keyDistance(query, folded, limit)
          if (distance <= limit) {
            nearest.push({ name, doc, offset: match.index, distance })
            nearest.sort((a, b) => a.distance - b.distance)
            if (nearest.length > MAX_CANDIDATES) nearest.pop()
          }
          continue
        }
        if (entries.length >= 20) break
        nearest.length = 0
        entries.push(evidence({ doc, offset: match.index, name }, entries.length))
      }
      continue
    }
    for (const [index, text] of doc.lines.entries()) {
      const setup = bibliography && /\\(?:bibliography\b|add\w*bibresource\b|printbibliography\b)/.test(text)
      if (setup && !citation && setupLines.length < 10) {
        setupLines.push({ path, line: index + 1 })
        show(doc, index + 1, undefined, 2, 2000)
      }
      if (!(citation && setup) && !text.includes(key)) continue
      if (citation && text.includes('\\bibitem') && text.includes('{' + key + '}')) inline = true
      const label = !citation && text.includes('\\label') && text.includes('{' + key + '}')
      const hits = (citation && setup) || label ? declarations : locations
      if (hits.length >= 20) continue
      const line = index + 1
      hits.push({ path, line })
      if (hits.length <= 5) show(doc, line, undefined, 2, 2000)
    }
  }
  // Keep the source of only the best fuzzy candidates until all databases
  // have been checked. A later exact hit supersedes those candidates.
  function evidence({ doc, name, offset, distance }, index) {
    const line = doc.starts.findLastIndex(start => start <= offset) + 1
    if (distance || index < 3) {
      const count = distance ? Math.min(12, maxLines) : maxLines
      if (doc.lines.length <= count && doc.source.length <= maxText) show(doc, line, doc.lines.length, count)
      else show(doc, line, line + count - 3, 2)
    }
    return { path: doc.path, line, name, ...(distance && { distance }) }
  }
  const candidates = nearest.map(evidence)
  return { key, kind, locations, declarations, unreadable,
    ...(bibliography && { checked, entries }),
    ...(kind === 'label' && { setupLines }),
    ...(citation && { candidates, inline }) }
}

const quote = value => '\x60' + value + '\x60'
const list = items => items.map(quote).join(', ')

// A failed or inconclusive investigation can still show the actual matches.
export function searchReport({ key, kind, locations, declarations, unreadable, checked, entries, candidates }, t) {
  const messages = []
  const hits = kind === 'citation' ? entries : declarations.length ? declarations : locations
  if (hits.length) {
    messages.push(t('llm_key_search_locations', { key: quote(hits[0].name || key), sites: list(hits.slice(0, 6).map(hit => hit.path + ':' + hit.line)) }))
  } else if (kind === 'citation') {
    if (checked.length) messages.push(t('llm_key_search_missing', { key: quote(key), files: list(checked) }))
    else messages.push(t('llm_key_search_no_database', { key: quote(key) }))
    if (candidates.length) messages.push(t('llm_key_search_candidates', { keys: list(candidates.map(hit => hit.name + ' (' + hit.path + ')')) }))
  } else if (!entries?.length) {
    messages.push(t('llm_key_search_no_occurrences', { key: quote(key) }))
  }
  if (kind === 'label' && entries.length) {
    messages.push(t('llm_key_search_bib_locations', { sites: list(entries.slice(0, 6).map(hit => hit.path + ':' + hit.line)) }))
  }
  if (unreadable.length) messages.push(t('llm_key_search_unreadable', { files: list(unreadable) }))
  return messages.join(' ')
}
