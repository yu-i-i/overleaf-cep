import { expect } from 'chai'
import { ChangeSet, EditorState, Text } from '@codemirror/state'
import {
  changeSetToRangeEdits,
  fnv1a32,
  hashText,
  type RangeEdit,
} from '../../../../frontend/js/components/texpresso-viewer/edits'

// reference implementation of change-range semantics on a plain string
function applyEdits(text: string, edits: RangeEdit[]) {
  let current = text
  for (const e of edits) {
    const cl = current.split('\n')
    const off = (p: [number, number]) =>
      cl.slice(0, p[0]).reduce((n, line) => n + line.length + 1, 0) + p[1]
    current = current.slice(0, off(e.from)) + e.text + current.slice(off(e.to))
  }
  return current
}

function roundTrip(doc: string, spec: any) {
  const state = EditorState.create({ doc })
  const tr = state.update(spec)
  const edits = changeSetToRangeEdits(state.doc, tr.changes)
  expect(applyEdits(doc, edits)).to.equal(tr.state.doc.toString())
  return edits
}

describe('changeSetToRangeEdits', function () {
  it('converts an insertion to 0-based line and column', function () {
    const edits = roundTrip('ab\ncd', { changes: { from: 4, insert: 'XY' } })
    expect(edits).to.deep.equal([{ from: [1, 1], to: [1, 1], text: 'XY' }])
  })

  it('converts deletions and replacements across lines', function () {
    const edits = roundTrip('one\ntwo\nthree', {
      changes: { from: 2, to: 9, insert: '-' },
    })
    expect(edits).to.deep.equal([{ from: [0, 2], to: [2, 1], text: '-' }])
  })

  it('inserts at the end of the document', function () {
    const edits = roundTrip('a\nb', { changes: { from: 3, insert: '\nc' } })
    expect(edits).to.deep.equal([{ from: [1, 1], to: [1, 1], text: '\nc' }])
    roundTrip('', { changes: { from: 0, insert: 'x' } })
  })

  it('counts columns in UTF-16 code units (surrogate pairs)', function () {
    const doc = 'a😀b\nc'
    const edits = roundTrip(doc, { changes: { from: 4, insert: '!' } })
    // 'a' + 2 units for the emoji, so b is at column 3 and 4 is after it
    expect(edits).to.deep.equal([{ from: [0, 4], to: [0, 4], text: '!' }])
    const inserted = roundTrip('x', { changes: { from: 1, insert: '😀\n😀' } })
    expect(inserted[0].text).to.equal('😀\n😀')
  })

  it('emits multi-range changes so they can be applied in order', function () {
    const edits = roundTrip('aaa\nbbb\nccc', {
      changes: [
        { from: 0, to: 1, insert: 'XX' },
        { from: 5, to: 6, insert: '' },
        { from: 11, insert: '\nd' },
      ],
    })
    expect(edits).to.have.length(3)
    // last range first: earlier positions stay valid
    expect(edits[0].from).to.deep.equal([2, 3])
    expect(edits[2].from).to.deep.equal([0, 0])
  })

  it('uses \\n for line breaks (CodeMirror normalises CRLF)', function () {
    const state = EditorState.create({ doc: 'a\r\nb' })
    expect(state.doc.toString()).to.equal('a\nb')
    const edits = changeSetToRangeEdits(
      state.doc,
      ChangeSet.of({ from: 1, insert: Text.of(['x', 'y']) }, state.doc.length)
    )
    expect(edits[0].text).to.equal('x\ny')
    expect(edits[0].from).to.deep.equal([0, 1])
  })

  it('returns nothing for an empty change set', function () {
    const state = EditorState.create({ doc: 'abc' })
    expect(
      changeSetToRangeEdits(state.doc, state.update({}).changes)
    ).to.deep.equal([])
  })
})

describe('content hash (FNV-1a 32, UTF-16 code units)', function () {
  // the same vectors are in services/live-preview/VIEWER.md
  const vectors: Array<[string, string]> = [
    ['', '811c9dc5'],
    ['a', 'e40c292c'],
    ['é€😀\nb', 'a15c4e25'],
  ]
  for (const [text, hash] of vectors) {
    it(`hashes ${JSON.stringify(text)}`, function () {
      expect(fnv1a32(text)).to.equal(hash)
      expect(hashText(Text.of(text.split('\n')))).to.equal(hash)
    })
  }
  it('hashes a multi-chunk document like its string', function () {
    const text = Array.from({ length: 5000 }, (_, i) => `line ${i} é😀`).join(
      '\n'
    )
    expect(hashText(Text.of(text.split('\n')))).to.equal(fnv1a32(text))
  })
})
