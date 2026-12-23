import { createHash } from 'node:crypto'
import { mkdtemp, writeFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import Settings from '@overleaf/settings'
import { multer } from '../../../../app/src/infrastructure/Multer.mjs'
import ProjectLocator from '../../../../app/src/Features/Project/ProjectLocator.mjs'
import ProjectGetter from '../../../../app/src/Features/Project/ProjectGetter.mjs'
import DocumentUpdaterHandler from '../../../../app/src/Features/DocumentUpdater/DocumentUpdaterHandler.mjs'
import { MAX_PROJECT_SOURCE_BYTES, projectSourcePath, projectFileEntries, decodeProjectText, ProjectSourceError } from './LLMProjectFiles.mjs'
import HistoryManager from '../../../../app/src/Features/History/HistoryManager.mjs'
import EditorController from '../../../../app/src/Features/Editor/EditorController.mjs'
import Errors from '../../../../app/src/Features/Errors/Errors.js'
import { maxMediaBytes, maxPdfPages, maxChatPayloadBytes } from '../../common/chat-media.mjs'
import { withPdfPageText } from './LLMPdfAttachment.mjs'
import { mediaError } from './LLMErrors.mjs'
import { validGeneratedSourceFile, isTextSourcePath, validFileRemoval, validAttachmentFilename, CHAT_ATTACHMENT_ID } from '../../common/source-files.mjs'

const limit = () =>
  Math.min(Settings.maxUploadSize || maxMediaBytes, maxMediaBytes)

async function collect(stream, countBytes, maxBytes = limit()) {
  const chunks = []
  let size = 0
  for await (const chunk of stream) {
    size += chunk.length
    if (size > maxBytes) throw mediaError('media_too_large', 413)
    countBytes?.(chunk.length)
    chunks.push(chunk)
  }
  return Buffer.concat(chunks, size)
}

const upload = multer({
  limits: {
    files: maxPdfPages,
    fileSize: limit(),
    fields: 1,
    fieldSize: maxChatPayloadBytes,
    parts: maxPdfPages + 2,
  },
  storage: {
    _handleFile(req, file, done) {
      collect(file.stream, (length) => {
        req.llmMediaSize = (req.llmMediaSize || 0) + length
        if (req.llmMediaSize > limit()) throw mediaError('media_too_large', 413)
      }).then((buffer) => done(null, { buffer, size: buffer.length }), done)
    },
    _removeFile(_req, file, done) {
      delete file.buffer
      done(null)
    },
  },
}).array('attachment', maxPdfPages)

export function readChatForm(req, res, next) {
  if (!req.is('multipart/form-data')) return next()
  upload(req, res, (error) => {
    if (error) {
      const large =
        error.status === 413 ||
        [
          'LIMIT_FILE_SIZE',
          'LIMIT_FILE_COUNT',
          'LIMIT_PART_COUNT',
          'LIMIT_FIELD_VALUE',
        ].includes(error.code)
      return res
        .status(large ? 413 : 400)
        .json({ error: large ? 'media_too_large' : 'media_invalid' })
    }
    try {
      const payload = JSON.parse(req.body.payload)
      if (!payload || typeof payload !== 'object' || Array.isArray(payload))
        throw new Error()
      req.body = payload
    } catch {
      return res.status(400).json({ error: 'media_invalid' })
    }
    next()
  })
}

function detectType(bytes) {
  if (bytes.subarray(0, 8).equals(Buffer.from('89504e470d0a1a0a', 'hex')))
    return 'image/png'
  if (bytes[0] === 255 && bytes[1] === 216 && bytes[2] === 255)
    return 'image/jpeg'
  const header = bytes.toString('latin1', 0, 12)
  if (header.startsWith('GIF87a') || header.startsWith('GIF89a'))
    return 'image/gif'
  if (header.startsWith('RIFF') && header.endsWith('WEBP')) return 'image/webp'
  if (header.startsWith('%PDF-')) return 'application/pdf'
}

async function readProjectFile(projectId, id, signal, maxBytes = limit()) {
  try {
    const { element } = await ProjectLocator.promises.findElement({
      project_id: projectId,
      element_id: id,
      type: 'file',
    })
    if (!element?.hash) throw mediaError('media_missing', 404)
    const { stream, contentLength } =
      await HistoryManager.promises.requestBlobWithProjectId(
        projectId,
        element.hash,
        'GET'
      )
    const abort = () => stream.destroy()
    try {
      if (Number(contentLength) > maxBytes)
        throw mediaError('media_too_large', 413)
      signal.throwIfAborted()
      signal.addEventListener('abort', abort, { once: true })
      return await collect(stream, undefined, maxBytes)
    } finally {
      signal.removeEventListener('abort', abort)
      stream.destroy()
    }
  } catch (error) {
    if (error instanceof Errors.NotFoundError)
      throw mediaError('media_missing', 404)
    throw error
  }
}

export async function readAttachments(req, signal) {
  const id = req.body.projectFileId
  let buffers = (req.files || []).map((file) => file.buffer)
  if (id !== undefined) {
    if (buffers.length || typeof id !== 'string' || !/^[a-f\d]{24}$/i.test(id))
      throw mediaError('media_invalid', 400)
    buffers = [await readProjectFile(req.params.Project_id, id, signal)]
  }
  const attachments = buffers.map((bytes) => {
    const type = detectType(bytes)
    if (!type || (buffers.length > 1 && type === 'application/pdf'))
      throw mediaError('media_invalid', 415)
    return { type, bytes }
  })
  return withPdfPageText(attachments, req.body.pdfPageTexts)
}

// PDF preparation sends rendered pages for recognition, not the original
// bytes. Preserve the original filename/type in the import descriptor; the
// actual original is validated again when the user approves the upload.
export function attachmentImportContext(req, attachments) {
  if (!attachments.length || req.body.projectFileId !== undefined) return undefined
  const originalPdf = req.body.originalPdfName
  const rendered = attachments.every(file => file.pdfPage) ||
    (typeof originalPdf === 'string' && /\.pdf$/i.test(originalPdf) &&
      attachments.every(file => file.type === 'image/jpeg'))
  if (!rendered && attachments.length !== 1) return undefined
  const name = rendered ? originalPdf : req.files?.[0]?.originalname
  if (typeof name !== 'string' || !name || name.length > 1024 || (rendered && !/\.pdf$/i.test(name))) return undefined
  return { id: CHAT_ATTACHMENT_ID, name, type: rendered ? 'application/pdf' : attachments[0].type }
}

// The chat route already requires read access to this project. Both lookups
// are scoped to that server-side project ID; no filesystem or URL access.
export async function listProjectFiles(projectId, attachedFileId, { includeMain = false } = {}) {
  const project = await ProjectGetter.promises.getProject(projectId, { rootFolder: true, ...(includeMain && { rootDoc_id: true }) })
  if (!project?.rootFolder?.[0]) throw new ProjectSourceError('Project not found.')
  return projectFileEntries(project.rootFolder[0], attachedFileId, includeMain && project.rootDoc_id)
}

export async function readProjectSource(projectId, requestedPath, signal, maxBytes = MAX_PROJECT_SOURCE_BYTES) {
  const path = projectSourcePath(requestedPath)
  try {
    signal.throwIfAborted()
    const { element, type } = await ProjectLocator.promises.findElementByPath({
      project_id: projectId,
      path,
      exactCaseMatch: true,
    })
    signal.throwIfAborted()
    if (!element || !['doc', 'file'].includes(type)) throw new ProjectSourceError('Project source file not found.')
    const docId = element._id.toString()
    let source
    if (type === 'doc') {
      const { lines } = await DocumentUpdaterHandler.promises.getDocument(projectId, docId, -1)
      if (!Array.isArray(lines) || !lines.every(line => typeof line === 'string')) {
        throw new ProjectSourceError('Project source is unavailable.')
      }
      source = lines.join('\n')
    } else {
      if (!isTextSourcePath(path)) throw new ProjectSourceError('This file is not a supported text source; only its path can be inspected.')
      source = decodeProjectText(await readProjectFile(projectId, docId, signal, Math.min(maxBytes, limit())))
    }
    signal.throwIfAborted()
    if (Buffer.byteLength(source, 'utf8') > maxBytes) throw new ProjectSourceError('The file exceeds the source size limit.')
    return { docId, path, source, editable: type === 'doc' }
  } catch (error) {
    signal.throwIfAborted()
    if (error instanceof Errors.NotFoundError || error.response?.status === 404 || error.mediaCode === 'media_missing') {
      throw new ProjectSourceError('Project source file not found.')
    }
    if (error.mediaCode === 'media_too_large') throw new ProjectSourceError('The file exceeds the source size limit.')
    throw error
  }
}

// Resolve the exact existing parent on approval. Never create missing folders
// or use model-provided IDs. Preserve the root addDoc convention (null).
async function createProposedFile(projectId, filename, signal, create) {
  const project = await ProjectGetter.promises.getProject(projectId, { rootFolder: true })
  let folder = project?.rootFolder?.[0]
  if (!folder) throw new Errors.NotFoundError('project not found')
  const parts = filename.split('/')
  const name = parts.pop()
  let folderId = null
  for (const part of parts) {
    folder = folder.folders?.find(child => child.name === part)
    if (!folder?._id) throw mediaError('source_file_invalid', 422)
    folderId = String(folder._id)
  }
  const existing = [...(folder.docs || []), ...(folder.fileRefs || []), ...(folder.folders || [])]
  const conflict = () => Object.assign(mediaError('source_name_conflict', 409), { filename })
  const lower = name.toLowerCase()
  if (existing.some(entity => entity.name.toLowerCase() === lower)) throw conflict()
  signal.throwIfAborted()
  try {
    const entity = await create(folderId, name)
    return { id: String(entity._id), path: filename }
  } catch (error) {
    // Another editor may have created the file after the initial check.
    if (error instanceof Errors.DuplicateNameError) throw conflict()
    throw error
  }
}

export async function saveProposedSource(projectId, userId, filename, source, signal) {
  if (!validGeneratedSourceFile(filename, source)) throw mediaError('source_file_invalid', 422)
  return createProposedFile(projectId, filename, signal, (folderId, name) =>
    EditorController.promises.addDoc(projectId, folderId, name, source.split('\n'), 'upload', userId))
}

// Use the same create-only editor path as an ordinary binary upload. The
// write route checks project permissions; the proposed name is never a path.
export async function saveProposedAttachment(projectId, userId, filename, files, signal) {
  const bytes = files?.length === 1 ? files[0].buffer : undefined
  if (!Buffer.isBuffer(bytes) || !bytes.length) throw mediaError('media_invalid', 422)
  if (bytes.length > limit()) throw mediaError('media_too_large', 413)
  if (!validAttachmentFilename(filename, detectType(bytes))) throw mediaError('media_invalid', 422)
  return createProposedFile(projectId, filename, signal, async (folderId, name) => {
    const dir = await mkdtemp(path.join(tmpdir(), 'overleaf-llm-'))
    try {
      const local = path.join(dir, name)
      await writeFile(local, bytes, { mode: 0o600, flag: 'wx' })
      signal.throwIfAborted()
      return await EditorController.promises.addFile(projectId, folderId, name, local, null, 'upload', userId)
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })
}

// Resolve the exact project entity for review. Never trust a model-supplied ID.
export async function prepareFileRemoval(projectId, requestedPath, signal) {
  const path = projectSourcePath(requestedPath)
  signal.throwIfAborted()
  const project = await ProjectGetter.promises.getProject(projectId, { rootFolder: true, rootDoc_id: true })
  if (!project?.rootFolder?.[0]) throw new ProjectSourceError('Project not found.')
  try {
    const { element, type } = await ProjectLocator.promises.findElementByPath({
      project,
      path,
      exactCaseMatch: true,
    })
    if (!element || !['doc', 'file'].includes(type)) throw new ProjectSourceError('Only existing files can be removed, not folders.')
    const id = String(element._id)
    if (id === String(project.rootDoc_id)) throw new ProjectSourceError('The main document cannot be removed. Select a different main document first.')
    // Stored file blobs have their own identity. Include their revision and
    // hash when available; collaborative documents additionally need a content
    // fingerprint, not just their (stable) document ID.
    let content = JSON.stringify([element.rev, element.hash])
    if (type === 'doc') {
      const { lines } = await DocumentUpdaterHandler.promises.getDocument(projectId, id, -1)
      if (!Array.isArray(lines) || !lines.every(line => typeof line === 'string')) throw new ProjectSourceError('Project source is unavailable.')
      content = lines.join('\n')
    }
    signal.throwIfAborted()
    const file = { path, id, type, revision: createHash('sha256').update(content).digest('hex') }
    if (!validFileRemoval(file)) throw new ProjectSourceError('Project file is unavailable.')
    return file
  } catch (error) {
    if (error instanceof Errors.NotFoundError) throw new ProjectSourceError('Project file not found.')
    throw error
  }
}

// Execute only the reviewed operation. Use the normal editor removal path so
// history, project-tree notifications and other integrations are preserved.
export async function removeProposedFile(projectId, userId, file, signal) {
  if (!validFileRemoval(file)) throw mediaError('file_removal_invalid', 422)
  let current
  try {
    current = await prepareFileRemoval(projectId, file.path, signal)
  } catch (error) {
    if (error instanceof ProjectSourceError) throw mediaError('file_removal_stale', 409)
    throw error
  }
  if (current.id !== file.id || current.type !== file.type || current.revision !== file.revision) throw mediaError('file_removal_stale', 409)
  signal.throwIfAborted()
  try {
    await EditorController.promises.deleteEntity(projectId, current.id, current.type, 'editor', userId)
  } catch (error) {
    if (error instanceof Errors.NotFoundError) throw mediaError('file_removal_stale', 409)
    throw error
  }
  return { path: current.path, id: current.id }
}
