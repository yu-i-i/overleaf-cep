import { createHash } from 'node:crypto'

export function blobHash(bytes) {
  return createHash('sha1')
    .update('blob ' + Buffer.byteLength(bytes) + '\0')
    .update(bytes)
    .digest('hex')
}
