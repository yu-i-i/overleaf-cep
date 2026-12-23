import { validProjectFilePath } from '../../common/source-files.mjs'

export const MAX_PROJECT_SOURCE_BYTES = 256 * 1024

// Read-only project paths, never filesystem paths or model-supplied entity IDs.
export class ProjectSourceError extends Error {}

export function projectSourcePath(value) {
  if (typeof value !== 'string' || value.length > 1024) {
    throw new ProjectSourceError('Use a project-relative path from the file list.')
  }
  const path = value.replace(/^(?:\.\/)+/, '')
  if (!validProjectFilePath(path)) {
    throw new ProjectSourceError('Use a project-relative path from the file list.')
  }
  return path
}

export function projectFileEntries(root, attachedFileId, rootDocId) {
  const entries = []
  function visit(folder, prefix) {
    for (const doc of folder.docs || []) {
      const main = rootDocId && String(doc._id) === String(rootDocId)
      entries.push({ path: prefix + doc.name, kind: 'source', ...(main && { main: true }) })
    }
    for (const file of folder.fileRefs || []) {
      const attached = attachedFileId && String(file._id) === attachedFileId
      entries.push({ path: prefix + file.name, kind: 'file', ...(attached && { attached: true }) })
    }
    for (const child of folder.folders || []) {
      const path = prefix + child.name
      entries.push({ path, kind: 'folder' })
      visit(child, path + '/')
    }
  }
  visit(root, '')
  return entries.sort((a, b) => a.path < b.path ? -1 : a.path > b.path ? 1 : 0)
}

export function projectFilePage(entries, folder, offset, budget) {
  const directory = folder === undefined || folder === '' || folder === '.' || folder === './' ? '' : projectSourcePath(folder)
  if (directory && !entries.some(entry => entry.kind === 'folder' && entry.path === directory)) {
    throw new ProjectSourceError('Project folder not found.')
  }
  const matching = entries.filter(entry => !directory || entry.path.startsWith(directory + '/'))
  if (!Number.isSafeInteger(offset) || offset < 0 || offset > matching.length) {
    throw new ProjectSourceError('Use a valid listing offset.')
  }
  const paths = []
  let bytes = 0
  for (const entry of matching.slice(offset)) {
    // JSON quoting keeps even unusual filenames as data.
    const line = JSON.stringify(entry)
    const size = Buffer.byteLength(line, 'utf8') + 1
    if (bytes + size > budget) break
    paths.push(line)
    bytes += size
  }
  const next = offset + paths.length
  if (!paths.length && next < matching.length) throw new ProjectSourceError('The file listing exceeds the available context budget.')
  return { paths, total: matching.length, ...(next < matching.length && { nextOffset: next }) }
}

export function decodeProjectText(bytes) {
  let source
  try {
    source = new TextDecoder('utf-8', { fatal: true }).decode(bytes)
  } catch {
    throw new ProjectSourceError('The file is not UTF-8 text.')
  }
  if (/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/.test(source)) {
    throw new ProjectSourceError('The file is not readable text.')
  }
  return source.replace(/\r\n?/g, '\n')
}
