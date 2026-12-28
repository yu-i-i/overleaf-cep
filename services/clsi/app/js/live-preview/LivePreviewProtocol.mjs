/** Parse the mixed JSON-line / raw-image stream emitted by texpresso. */
export class PreviewProtocolReader {
  constructor(
    onMessage,
    { maxImageBytes = 16 * 1024 * 1024, maxJsonLineBytes = 1024 * 1024 } = {}
  ) {
    this.onMessage = onMessage
    this.maxImageBytes = maxImageBytes
    this.maxJsonLineBytes = maxJsonLineBytes
    this.buffer = Buffer.alloc(0)
    this.image = null
  }

  push(chunk) {
    this.buffer = Buffer.concat([this.buffer, chunk])
    while (true) {
      if (this.image) {
        if (this.buffer.length < this.image.byteLength) return
        const { header, byteLength } = this.image
        const bytes = this.buffer.subarray(0, byteLength)
        this.buffer = this.buffer.subarray(byteLength)
        this.image = null
        this.onMessage({ type: 'image', header, bytes })
        continue
      }
      const newline = this.buffer.indexOf(10)
      if (newline < 0) {
        if (this.buffer.length > this.maxJsonLineBytes)
          throw new Error('Oversized texpresso JSON frame')
        return
      }
      if (newline > this.maxJsonLineBytes)
        throw new Error('Oversized texpresso JSON frame')
      const line = this.buffer.subarray(0, newline).toString('utf8').trim()
      this.buffer = this.buffer.subarray(newline + 1)
      if (!line) continue
      let message
      try {
        message = JSON.parse(line)
      } catch {
        throw new Error('Invalid texpresso JSON frame')
      }
      if (Array.isArray(message) && message[0] === 'preview-image') {
        const header = message[1]
        if (
          !header ||
          !Number.isSafeInteger(header.byteLength) ||
          header.byteLength < 0 ||
          header.byteLength > this.maxImageBytes
        ) {
          throw new Error('Invalid or oversized texpresso image frame')
        }
        this.image = { header, byteLength: header.byteLength }
      } else {
        this.onMessage({ type: 'notification', message })
      }
    }
  }

  finish() {
    if (this.image || this.buffer.length)
      throw new Error('Truncated texpresso stream')
  }
}

/**
 * Content hash of a document for edit batches (VIEWER.md, "Edit batch hashes"): FNV-1a 32 bit over the
 * UTF-16 code units of the text, as 8 lowercase hex digits. Each code unit is xor-ed in whole, then
 * multiplied by the 32 bit FNV prime. The client implements the same algorithm.
 */
export function fnv1a32(text) {
  let hash = 0x811c9dc5
  for (let i = 0; i < text.length; i++) {
    hash ^= text.charCodeAt(i)
    hash = Math.imul(hash, 0x01000193) >>> 0
  }
  return hash.toString(16).padStart(8, '0')
}
