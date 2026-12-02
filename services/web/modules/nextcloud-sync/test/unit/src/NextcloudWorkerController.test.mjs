import { expect, it, vi } from 'vitest'

const { version, withImportLock, findJob, account, apply, beginImport } = vi.hoisted(() => ({
  version: vi.fn(),
  withImportLock: vi.fn(),
  findJob: vi.fn(),
  apply: vi.fn(),
  beginImport: vi.fn(),
  account: vi.fn(async () => ({
    linkId: 'link',
    server: 'https://cloud.example.org',
    credentialId: 'credential',
  })),
}))
vi.mock('@overleaf/settings', () => ({
  default: { nextcloudSync: { servers: ['https://cloud.example.org'], grantedServers: {}, connectionServers: ['https://cloud.example.org'] }, maxUploadSize: 1024 },
}))
vi.mock(
  '../../../../../app/src/Features/References/RealTime/RealTimeHandler.mjs',
  () => ({ countConnectedClients: vi.fn() })
)
vi.mock('../../../app/src/ProjectAccess.mjs', () => ({
  access: async () => ({ mode: 'edit' }),
}))
vi.mock('../../../app/src/NextcloudStore.mjs', () => ({
  store: {
    projects: { findOne: findJob },
    account,
    beginImport,
  },
}))
vi.mock('../../../app/src/OverleafProject.mjs', () => ({
  OverleafProject: class {
    version = version
    withImportLock = withImportLock
    validPath = () => true
    apply = apply
  },
}))

import controller from '../../../app/src/NextcloudWorkerController.mjs'

async function readVersion(markers = {}) {
  const projectId = '507f1f77bcf86cd799439011'
  findJob.mockResolvedValue({
    projectId,
    linkId: 'link',
    server: 'https://cloud.example.org',
    ...markers,
  })
  const req = {
    params: { project_id: projectId, operation: 'version' },
    body: {},
    query: {},
    get: (key) => ({
      'X-Nextcloud-Lease': 'lease',
      'X-Nextcloud-Link': 'link',
      'X-Nextcloud-Credential': 'credential',
    })[key],
  }
  const res = { json: vi.fn() }
  await controller.inspect(req, res, (err) => {
    throw err
  })
  expect(res.json).toHaveBeenCalledOnce()
  return res.json.mock.calls[0][0]
}

it('reads the recovery version after an in-flight import releases the lock', async () => {
  let revision = 3
  const waiting = Promise.withResolvers()
  const finished = Promise.withResolvers()
  withImportLock.mockImplementation(async (read) => {
    waiting.resolve()
    await finished.promise
    return read()
  })
  version.mockImplementation(() => revision)
  const reading = readVersion({ uncertainExports: ['main.tex'] })
  await waiting.promise
  expect(version).not.toHaveBeenCalled()
  revision = 4
  finished.resolve()
  expect(await reading).toBe(4)
})

it('reads the version directly on an ordinary sync check', async () => {
  withImportLock.mockClear()
  version.mockResolvedValue(7)
  expect(await readVersion()).toBe(7)
  expect(withImportLock).not.toHaveBeenCalled()
})


function rejectedResponse() {
  return {
    status: vi.fn(function () { return this }),
    json: vi.fn(),
  }
}

const workerHeaders = {
  'X-Nextcloud-Lease': 'lease',
  'X-Nextcloud-Link': 'link',
  'X-Nextcloud-Credential': 'credential',
}
const workerProjectId = '507f1f77bcf86cd799439011'

it('rejects a stale worker on the private web API after reconnection', async () => {
  findJob.mockResolvedValue({ projectId: workerProjectId, linkId: 'link', server: 'https://cloud.example.org' })
  account.mockResolvedValueOnce({ linkId: 'link', server: 'https://cloud.example.org', credentialId: 'replacement' })
  version.mockClear()
  const res = rejectedResponse()
  await controller.inspect({
    params: { project_id: workerProjectId, operation: 'version' },
    body: {}, query: {}, get: key => workerHeaders[key],
  }, res, err => { throw err })
  expect(res.status).toHaveBeenCalledWith(409)
  expect(res.json).toHaveBeenCalledWith({ code: 'changed', path: undefined })
  expect(version).not.toHaveBeenCalled()
})

it('rejects a worker that does not supply its original credential ID', async () => {
  const res = rejectedResponse()
  await controller.inspect({
    params: { project_id: workerProjectId, operation: 'version' },
    body: {}, query: {},
    get: key => key === 'X-Nextcloud-Credential' ? undefined : workerHeaders[key],
  }, res, err => { throw err })
  expect(res.status).toHaveBeenCalledWith(409)
  expect(res.json).toHaveBeenCalledWith({ code: 'lease', path: undefined })
})

it('checks credentials again before writing an incoming file', async () => {
  findJob.mockResolvedValue({ projectId: workerProjectId, linkId: 'link', server: 'https://cloud.example.org', finalSync: true })
  account.mockResolvedValueOnce({ linkId: 'link', server: 'https://cloud.example.org', credentialId: 'credential' })
    .mockResolvedValueOnce({ linkId: 'link', server: 'https://cloud.example.org', credentialId: 'replacement' })
  beginImport.mockClear()
  const write = vi.fn()
  apply.mockImplementationOnce(async (_path, _expected, _stream, beforeWrite) => {
    await beforeWrite()
    return write()
  })
  const headers = {
    ...workerHeaders,
    'Content-Length': '3',
    'Content-Type': 'application/octet-stream',
    'X-Nextcloud-Change': Buffer.from(JSON.stringify({
      path: 'main.tex', expected: null, hashes: { binary: 'a'.repeat(40), doc: 'a'.repeat(40) },
    })).toString('base64url'),
  }
  const res = rejectedResponse()
  await controller.apply({ params: { project_id: workerProjectId }, body: {}, query: {}, get: key => headers[key] }, res, err => { throw err })
  expect(res.status).toHaveBeenCalledWith(409)
  expect(res.json).toHaveBeenCalledWith({ code: 'changed', path: undefined })
  expect(beginImport).not.toHaveBeenCalled()
  expect(write).not.toHaveBeenCalled()
})
