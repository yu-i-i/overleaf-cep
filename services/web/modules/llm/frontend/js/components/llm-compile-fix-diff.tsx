import { useMemo } from 'react'
import { diffLines, diffWordsWithSpace } from 'diff'
import '../../stylesheets/llm-compile-fix.scss'

export type CompileSuggestion = {
  path: string
  docId: string
  startLine: number
  originalLines: string[]
  replacementLines: string[]
}

type Segment = { text: string; changed: boolean }
type DiffRow = {
  kind: 'removed' | 'added' | 'context'
  line: number
  segments: Segment[]
}

// Document proposals report line counts. Use the same line comparison for
// their preview, so unchanged lines are never marked as removed.
function lineDiffRows({ originalLines, replacementLines, startLine }: CompileSuggestion): DiffRow[] {
  const lineSource = (lines: string[]) => lines.length ? lines.join('\n') + '\n' : ''
  const before = lineSource(originalLines)
  const after = lineSource(replacementLines)
  const rows: DiffRow[] = []
  let oldLine = startLine
  let newLine = startLine
  const addRows = (lines: string[], kind: DiffRow['kind']) => {
    for (const text of lines) {
      rows.push({
        kind,
        line: kind === 'added' ? newLine : oldLine,
        segments: [{ text, changed: kind !== 'context' }],
      })
      if (kind !== 'added') oldLine++
      if (kind !== 'removed') newLine++
    }
  }
  if (before.length + after.length > 20000) {
    addRows(originalLines, 'removed')
    addRows(replacementLines, 'added')
  } else {
    for (const change of diffLines(before, after)) {
      if (change.value) addRows(change.value.slice(0, -1).split('\n'), change.removed ? 'removed' : change.added ? 'added' : 'context')
    }
  }
  return rows
}

function diffRows({ originalLines, replacementLines }: CompileSuggestion) {
  const before = originalLines.join('\n')
  const after = replacementLines.join('\n')
  const wholeLines = (lines: string[]) =>
    lines.map(text => [{ text, changed: true }])
  if (!originalLines.length || !replacementLines.length || before.length + after.length > 8000) {
    return [wholeLines(originalLines), wholeLines(replacementLines)]
  }
  const changes = diffWordsWithSpace(before, after)
  function rows(side: 'before' | 'after') {
    const lines: Segment[][] = [[]]
    for (const change of changes) {
      if (side === 'before' ? change.added : change.removed) continue
      change.value.split('\n').forEach((text, i) => {
        if (i) lines.push([])
        if (text)
          lines[lines.length - 1].push({
            text,
            changed: !!(change.added || change.removed),
          })
      })
    }
    return lines
  }
  return [rows('before'), rows('after')]
}

export default function CompileFixDiff({
  suggestion,
  lineBased = false,
}: {
  suggestion: CompileSuggestion
  lineBased?: boolean
}) {
  const groups = useMemo(() => lineBased
    ? [lineDiffRows(suggestion)]
    : diffRows(suggestion).map((rows, side) => rows.map((segments, i): DiffRow => ({
      kind: side === 0 ? 'removed' : 'added',
      line: suggestion.startLine + i,
      segments,
    }))), [suggestion, lineBased])
  const last = suggestion.startLine + suggestion.originalLines.length - 1
  const diff = (
    <div className="llm-compile-fix-diff" dir="ltr">
      {groups.map((rows, group) => rows.length > 0 && (
        <div key={group} className="llm-compile-fix-diff-group">
          {rows.map(({ segments, kind, line }, i) => (
            <div key={i} className={`llm-compile-fix-diff-line${lineBased ? ` llm-compile-fix-diff-line-${kind}` : ''}`}>
              <span className="llm-compile-fix-gutter">
                {kind === 'removed' ? '−' : kind === 'added' ? '+' : ' '} {line}
              </span>
              <code>
                {segments.map(({ text, changed }, j) => {
                  if (!changed) return text
                  return kind === 'removed' ? (
                    <del key={j}>{text}</del>
                  ) : (
                    <ins key={j}>{text}</ins>
                  )
                })}
              </code>
            </div>
          ))}
        </div>
      ))}
    </div>
  )
  if (!lineBased) return diff
  return <div>
    <div className="llm-proposal-heading tool-header">
      <strong>{suggestion.path}: {suggestion.startLine}{last > suggestion.startLine && '–' + last}</strong>
      <span className="workbench-diff-counts">
        <span>+{groups[0].filter(row => row.kind === 'added').length}</span>
        <span>−{groups[0].filter(row => row.kind === 'removed').length}</span>
      </span>
    </div>
    {diff}
  </div>
}
