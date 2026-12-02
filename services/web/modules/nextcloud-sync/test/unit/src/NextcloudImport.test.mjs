import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { DavError } from '@overleaf/nextcloud-sync/http'

const { account, listing, stat, tree, download, createProject, shouldIgnore, settings } = vi.hoisted(() => ({
  account: vi.fn(),
  listing: vi.fn(),
  stat: vi.fn(),
  tree: vi.fn(),
  download: vi.fn(),
  createProject: vi.fn(),
  shouldIgnore: vi.fn(),
  settings: {
    nextcloudSync: { servers: ['https://cloud.example.org'], grantedServers: {}, connectionServers: ['https://cloud.example.org'] },
    maxUploadSize: 1024 * 1024,
    maxEntitiesPerProject: 20,
    path: {},
  },
}))

vi.mock('@overleaf/settings', () => ({ default: settings }))
vi.mock('../../../app/src/NextcloudStore.mjs', () => ({ store: { account } }))
vi.mock('../../../app/src/NextcloudImportClient.mjs', () => ({
  NextcloudImportClient: class {
    listing = listing
    stat = stat
    tree = tree
    download = download
  },
}))
vi.mock('../../../../../app/src/Features/Uploads/ProjectUploadManager.mjs', () => ({
  default: { promises: { createProjectFromZipArchiveWithName: createProject } },
}))
vi.mock('../../../../../app/src/Features/Uploads/FileTypeManager.mjs', () => ({
  default: { shouldIgnore },
}))
vi.mock('../../../../../app/src/infrastructure/LockManager.mjs', () => ({
  default: { withTimeout: () => ({ promises: { runWithLock: (_key, _user, action) => action() } }) },
}))

import { browse, importProject } from '../../../app/src/NextcloudImport.mjs'

const userId = '507f1f77bcf86cd799439011'
const server = 'https://cloud.example.org'
const uid = 'alice'
const root = { id: '12', directory: true, etag: '"root"' }
const file = { id: '13', directory: false, etag: '"file"', size: 3 }
const selection = { server, uid, id: root.id, source: 'Public/LaTeX/Paper', kind: 'folder' }

beforeEach(async () => {
  vi.resetAllMocks()
  delete settings.projectUploadTimeout
  settings.maxEntitiesPerProject = 20
  shouldIgnore.mockReturnValue(false)
  settings.path.dumpFolder = await fs.mkdtemp(path.join(os.tmpdir(), 'nextcloud-test-'))
  account.mockResolvedValue({ server, uid, userId, linkId: 'link', credentialId: 'credential' })
  stat.mockResolvedValue(root)
  tree.mockResolvedValue({ files: new Map([['src/main.tex', file]]), dirs: new Set(['src']) })
  download.mockResolvedValue(Buffer.from('abc'))
  createProject.mockResolvedValue({ project: { _id: 'new-project' } })
})

afterEach(async () => {
  await fs.rm(settings.path.dumpFolder, { recursive: true, force: true })
})

it('imports a folder as an ordinary project, using only its basename', async () => {
  createProject.mockImplementation(async (owner, name, archive) => {
    expect(owner).toBe(userId)
    expect(name).toBe('Paper')
    const bytes = await fs.readFile(archive)
    expect(bytes.subarray(0, 2).toString()).toBe('PK')
    expect(bytes.includes(Buffer.from('project/src/main.tex'))).toBe(true)
    return { project: { _id: 'new-project' } }
  })
  expect(await importProject(userId, selection)).toEqual({ projectId: 'new-project' })
  expect(download).toHaveBeenCalledWith('Public/LaTeX/Paper/src/main.tex', file)
  expect(createProject).toHaveBeenCalledOnce()
  expect(await fs.readdir(settings.path.dumpFolder)).toEqual([])
  // The mocked store exposes only account(): no synchronization writes are possible.
})

it('can copy a folder under Overleaf without checking its synchronization mapping', async () => {
  expect(await importProject(userId, { ...selection, source: 'Overleaf/Paper' })).toEqual({ projectId: 'new-project' })
  expect(createProject).toHaveBeenCalledOnce()
})

it('imports a ZIP using its filename without the extension', async () => {
  stat.mockResolvedValue(file)
  createProject.mockImplementation(async (owner, name, archive) => {
    expect(owner).toBe(userId)
    expect(name).toBe('Paper')
    expect(await fs.readFile(archive)).toEqual(Buffer.from('abc'))
    return { project: { _id: 'new-project' } }
  })
  expect(await importProject(userId, { server, uid, source: 'Public/Paper.ZIP', id: file.id, etag: file.etag, kind: 'zip' })).toEqual({ projectId: 'new-project' })
  expect(tree).not.toHaveBeenCalled()
})

it('does not create a project if the source changed', async () => {
  stat.mockResolvedValue({ ...root, id: 'different' })
  await expect(importProject(userId, selection)).rejects.toMatchObject({ code: 'changed' })
  expect(createProject).not.toHaveBeenCalled()
})

it('lists only directories and ZIP files, including at the account root', async () => {
  listing.mockResolvedValue(new Map([['', root], ['Paper', root], ['Paper.zip', file], ['main.tex', file]]))
  const result = await browse(userId, { server, uid, folder: '' })
  expect(result.entries.map(entry => entry.name)).toEqual(['Paper', 'Paper.zip'])
})

it('reports rejected credentials before creating the imported project', async () => {
  const current = { server, uid, userId, linkId: 'link', credentialId: 'credential' }
  account.mockResolvedValueOnce(current).mockResolvedValue({ ...current, authError: true })
  await expect(importProject(userId, selection)).rejects.toMatchObject({ code: 'auth' })
  expect(createProject).not.toHaveBeenCalled()
})


it('does not create a project when the retrieval deadline has expired', async () => {
  settings.projectUploadTimeout = 1000
  const now = vi.spyOn(Date, 'now').mockReturnValue(1000)
  try {
    download.mockImplementation(async () => {
      now.mockReturnValue(2000)
      return Buffer.from('abc')
    })
    await expect(importProject(userId, selection)).rejects.toMatchObject({ code: 'timeout' })
    expect(createProject).not.toHaveBeenCalled()
    expect(await fs.readdir(settings.path.dumpFolder)).toEqual([])
  } finally {
    now.mockRestore()
  }
})


it('browses a large parent directory regardless of the project entity limit', async () => {
  const entries = new Map([['', root], ['Paper', root], ['Paper.zip', file]])
  for (let i = 0; i < 3000; i++) entries.set(`image-${i}.png`, file)
  listing.mockResolvedValue(entries)
  const result = await browse(userId, { server, uid, folder: '' })
  expect(result.entries.map(entry => entry.name)).toEqual(['Paper', 'Paper.zip'])
})


it('ignores invalid filenames and empty directories that will not be imported', async () => {
  shouldIgnore.mockImplementation(name => name.endsWith('.aux'))
  tree.mockResolvedValue({
    files: new Map([['main.tex', file], ['bad*.aux', file], ['unused/bad*.aux', file]]),
    dirs: new Set(['unused', 'empty*']),
  })
  await expect(importProject(userId, selection)).resolves.toEqual({ projectId: 'new-project' })
  expect(download).toHaveBeenCalledOnce()
  expect(download).toHaveBeenCalledWith('Public/LaTeX/Paper/main.tex', file)
  expect(createProject).toHaveBeenCalledOnce()
})

it('does not import descendants of an ignored directory', async () => {
  shouldIgnore.mockImplementation(name => name === '/ignored*')
  tree.mockResolvedValue({
    files: new Map([['main.tex', file], ['ignored*/bad*.tex', file]]),
    dirs: new Set(['ignored*']),
  })
  await expect(importProject(userId, selection)).resolves.toEqual({ projectId: 'new-project' })
  expect(download).toHaveBeenCalledOnce()
  expect(download).toHaveBeenCalledWith('Public/LaTeX/Paper/main.tex', file)
})

it('counts only retained files and their required parent directories', async () => {
  settings.maxEntitiesPerProject = 2
  shouldIgnore.mockImplementation(name => name.endsWith('.aux'))
  const files = new Map([['src/main.tex', file]])
  const dirs = new Set(['src'])
  for (let i = 0; i < 50; i++) {
    dirs.add(`empty-${i}`)
    files.set(`ignored-${i}.aux`, file)
  }
  tree.mockResolvedValue({ files, dirs })
  await expect(importProject(userId, selection)).resolves.toEqual({ projectId: 'new-project' })
  expect(download).toHaveBeenCalledOnce()
  expect(download).toHaveBeenCalledWith('Public/LaTeX/Paper/src/main.tex', file)
})

it('rejects a project exceeding its retained entity limit before downloading', async () => {
  settings.maxEntitiesPerProject = 2
  tree.mockResolvedValue({
    files: new Map([['src/main.tex', file], ['src/other.tex', file]]),
    dirs: new Set(['src']),
  })
  await expect(importProject(userId, selection)).rejects.toMatchObject({ code: 'too-many' })
  expect(download).not.toHaveBeenCalled()
  expect(createProject).not.toHaveBeenCalled()
})

it('still rejects invalid required parent paths and retained case collisions', async () => {
  tree.mockResolvedValue({ files: new Map([['bad*/main.tex', file]]), dirs: new Set(['bad*']) })
  await expect(importProject(userId, selection)).rejects.toMatchObject({ code: 'invalid-path' })
  tree.mockResolvedValue({ files: new Map([['main.tex', file], ['Main.tex', file]]), dirs: new Set() })
  await expect(importProject(userId, selection)).rejects.toMatchObject({ code: 'invalid-path' })
  expect(download).not.toHaveBeenCalled()
  expect(createProject).not.toHaveBeenCalled()
})

it('rejects a folder with no retained files', async () => {
  shouldIgnore.mockReturnValue(true)
  await expect(importProject(userId, selection)).rejects.toMatchObject({ code: 'empty-folder' })
  expect(download).not.toHaveBeenCalled()
  expect(createProject).not.toHaveBeenCalled()
})


it('rejects a folder exceeding the total upload limit before downloading any file', async () => {
  const large = { ...file, size: Math.floor(settings.maxUploadSize / 2) + 1 }
  tree.mockResolvedValue({ files: new Map([['main.tex', large], ['other.tex', large]]), dirs: new Set() })
  await expect(importProject(userId, selection)).rejects.toMatchObject({ code: 'too-large' })
  expect(download).not.toHaveBeenCalled()
  expect(createProject).not.toHaveBeenCalled()
  expect(await fs.readdir(settings.path.dumpFolder)).toEqual([])
})


it('aborts the entire import when a required file is locked', async () => {
  tree.mockResolvedValue({ files: new Map([['main.tex', file], ['other.tex', file]]), dirs: new Set() })
  download.mockResolvedValueOnce(Buffer.from('abc'))
  download.mockRejectedValueOnce(new DavError(423, 'import'))
  await expect(importProject(userId, selection)).rejects.toMatchObject({ status: 423 })
  expect(download).toHaveBeenCalledTimes(2)
  expect(createProject).not.toHaveBeenCalled()
  expect(await fs.readdir(settings.path.dumpFolder)).toEqual([])
})
