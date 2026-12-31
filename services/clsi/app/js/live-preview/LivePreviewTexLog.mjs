/** Bounded copy of the engine's TeX "log" stream, and extraction of the error that stopped a run. */

export const MAX_LOG_CHARS = 64 * 1024
export const MAX_ERROR_CHARS = 2048
const ERROR_CONTEXT_LINES = 8

export class TexLog {
  constructor(maxChars = MAX_LOG_CHARS) {
    this.maxChars = maxChars
    this.reset()
  }

  reset() {
    this.base = 0 // stream offset of text[0]
    this.text = ''
  }

  /** Apply `["append", stream, offset, text]`: text at `offset` replaces everything after it. */
  append(offset, chunk) {
    if (
      !Number.isSafeInteger(offset) ||
      offset < 0 ||
      typeof chunk !== 'string'
    )
      return
    if (offset < this.base) {
      // rewrite below the retained window: nothing before `offset` is kept
      this.base = offset
      this.text = chunk
    } else if (offset > this.base + this.text.length) {
      // gap (earlier text was never seen): treat as a continuation
      this.text += chunk
    } else {
      this.text = this.text.slice(0, offset - this.base) + chunk
    }
    if (this.text.length > this.maxChars) {
      const drop = this.text.length - this.maxChars
      this.text = this.text.slice(drop)
      this.base += drop
    }
  }
}

/** The last `! ...` error line of a TeX log with a few following lines, at most `max` characters. */
export function extractTexError(log, max = MAX_ERROR_CHARS) {
  const lines = String(log ?? '')
    .replace(/\r/g, '')
    .split('\n')
  let start = -1
  for (let i = lines.length - 1; i >= 0; i--) {
    if (lines[i].startsWith('! ')) {
      start = i
      break
    }
  }
  let picked
  if (start >= 0) {
    picked = lines.slice(start, start + 1 + ERROR_CONTEXT_LINES)
  } else {
    // no TeX error line: the end of the log is the best hint
    picked = lines.filter(l => l.trim()).slice(-ERROR_CONTEXT_LINES)
  }
  const text = picked.join('\n').trim()
  return text.length > max ? `${text.slice(0, max - 1)}…` : text
}
