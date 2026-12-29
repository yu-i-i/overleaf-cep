import test from 'node:test'
import assert from 'node:assert/strict'
import {
  TexLog,
  extractTexError,
  MAX_ERROR_CHARS,
} from '../../clsi/app/js/live-preview/LivePreviewTexLog.mjs'

test('TexLog appends and lets a later append at a lower offset overwrite', () => {
  const log = new TexLog()
  log.append(0, '**\n(main.tex')
  log.append(12, ' (a.cls)')
  assert.equal(log.text, '**\n(main.tex (a.cls)')
  log.append(3, 'X')
  assert.equal(log.text, '**\nX')
  log.append(0, 'new run')
  assert.equal(log.text, 'new run')
})

test('TexLog keeps only the last maxChars and ignores bad appends', () => {
  const log = new TexLog(10)
  log.append(0, 'abcdefghij')
  log.append(10, 'klmno')
  assert.equal(log.text, 'fghijklmno')
  assert.equal(log.base, 5)
  log.append(15, 'p')
  assert.equal(log.text, 'ghijklmnop')
  // rewrite below the window drops what was kept
  log.append(2, 'zz')
  assert.equal(log.text, 'zz')
  log.append(-1, 'x')
  log.append(1.5, 'x')
  log.append(0, 42)
  assert.equal(log.text, 'zz')
})

test('extractTexError returns the last "!" line with context, bounded', () => {
  const log =
    "(main.tex\n! Old warning-like\n\n! LaTeX Error: File `revtex9-9.cls' not found.\n\nType X to quit or <RETURN> to proceed,\nor enter new name. (Default extension: cls)\n\nEnter file name: "
  const text = extractTexError(log)
  assert.match(text, /^! LaTeX Error: File `revtex9-9.cls' not found\./)
  assert.ok(text.includes('Enter file name:'))
  assert.ok(!text.includes('Old warning-like'))
  const long = extractTexError(`! ${'x'.repeat(10_000)}`)
  assert.ok(long.length <= MAX_ERROR_CHARS)
})

test('extractTexError falls back to the end of the log, and is empty for no log', () => {
  assert.equal(extractTexError('a\n\nb\nc'), 'a\nb\nc')
  assert.equal(extractTexError(''), '')
})
