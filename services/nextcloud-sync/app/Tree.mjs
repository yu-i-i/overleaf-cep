import { SyncError } from '@overleaf/nextcloud-sync/protocol'

export async function readTree(
  dav, root, maxEntries, guard, visitDirectory, signal,
  { initialListing, verifyFlatRoot = true } = {}
) {
  const files = new Map()
  const dirs = new Set()
  const stack = [{ relative: '', id: root.id, etag: root.etag }]
  while (stack.length) {
    signal?.throwIfAborted()
    await guard()
    signal?.throwIfAborted()
    const { relative, id, etag } = stack.pop()
    const prefix = relative ? relative + '/' : ''
    const list = !relative && initialListing
      ? initialListing
      : await dav.listing(
        root.path + (relative ? '/' + relative : ''),
        1,
        signal
      )
    signal?.throwIfAborted()
    const self = list?.get('')
    if (!self?.directory || self.id !== id || self.etag !== etag)
      throw new SyncError('changed')
    for (const [name, entry] of list) {
      signal?.throwIfAborted()
      if (!name) continue
      const path = prefix + name
      if (entry.directory) {
        await visitDirectory?.(entry, path)
        signal?.throwIfAborted()
        dirs.add(path)
        stack.push({ relative: path, id: entry.id, etag: entry.etag })
      } else {
        files.set(path, entry)
      }
      if (dirs.size + files.size > maxEntries) throw new SyncError('too-many')
    }
  }
  signal?.throwIfAborted()
  // A single Depth 1 response already contains the root and all its files.
  // Retain the final check for nested trees and callers requiring strict verification.
  if (verifyFlatRoot || dirs.size) {
    const end = await dav.stat(root.path, signal)
    signal?.throwIfAborted()
    if (end?.id !== root.id || end.etag !== root.etag)
      throw new SyncError('changed')
  }
  return { files, dirs }
}
