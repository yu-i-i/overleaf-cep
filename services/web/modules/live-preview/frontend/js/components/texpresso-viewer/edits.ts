import type { ChangeSet, Text } from '@codemirror/state'

/**
 * Position as `[line, column]`: line is 0-based, column is a 0-based UTF-16
 * code unit offset in the line (LSP convention, the engine's `change-range`).
 */
export type LineCol = [number, number]

export type RangeEdit = { from: LineCol; to: LineCol; text: string }

export function offsetToLineCol(doc: Text, offset: number): LineCol {
  const line = doc.lineAt(offset)
  return [line.number - 1, offset - line.from]
}

/**
 * Converts a CodeMirror ChangeSet into an ordered list of range edits to apply
 * one after the other. `startDoc` is the document that the ChangeSet applies
 * to. CodeMirror reports all ranges against that document, so the edits are
 * emitted last to first: each one leaves the positions of the earlier edits
 * untouched. CodeMirror line breaks are always `\n`, and its offsets are UTF-16
 * code units, so surrogate pairs (emoji) count as two columns, as the engine
 * expects.
 */
export function changeSetToRangeEdits(
  startDoc: Text,
  changes: ChangeSet
): RangeEdit[] {
  const edits: RangeEdit[] = []
  changes.iterChanges((fromA, toA, _fromB, _toB, inserted) => {
    edits.push({
      from: offsetToLineCol(startDoc, fromA),
      to: offsetToLineCol(startDoc, toA),
      text: inserted.sliceString(0, undefined, '\n'),
    })
  })
  return edits.reverse()
}

const FNV_OFFSET = 0x811c9dc5
const FNV_PRIME = 0x01000193

function fnvUpdate(hash: number, text: string) {
  for (let i = 0; i < text.length; i++) {
    hash = Math.imul(hash ^ text.charCodeAt(i), FNV_PRIME)
  }
  return hash
}

const hex8 = (hash: number) => (hash >>> 0).toString(16).padStart(8, '0')

/**
 * FNV-1a 32-bit hash over the UTF-16 code units of `text`, as 8 lowercase hex
 * digits. The server hashes the document it holds the same way, and edit
 * batches carry the hashes from before and after (VIEWER.md).
 */
export function fnv1a32(text: string): string {
  return hex8(fnvUpdate(FNV_OFFSET, text))
}

/** {@link fnv1a32} of a CodeMirror document (line breaks are `\n`), without building one big string. */
export function hashText(doc: Text): string {
  let hash = FNV_OFFSET
  for (const chunk of doc.iter()) hash = fnvUpdate(hash, chunk)
  return hex8(hash)
}
