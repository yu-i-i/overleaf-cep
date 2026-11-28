import { expect, it, vi } from 'vitest'
import { DavError } from '@overleaf/nextcloud-sync/http'
import { SyncError } from '@overleaf/nextcloud-sync/protocol'

const { browse, importProject } = vi.hoisted(() => ({
  browse: vi.fn(),
  importProject: vi.fn(),
}))
vi.mock('../../../app/src/NextcloudImport.mjs', () => ({ browse, importProject }))
vi.mock('../../../../../app/src/Features/Authentication/SessionManager.mjs', () => ({
  default: { getLoggedInUserId: () => '507f1f77bcf86cd799439011' },
}))

import controller from '../../../app/src/NextcloudImportController.mjs'

it('reports locked import items with HTTP 423 and a specific error code', async () => {
  importProject.mockRejectedValue(new DavError(423, 'import'))
  const req = {
    session: {},
    body: {
      server: 'https://cloud.example.org', uid: 'alice', source: 'Paper',
      id: 'folder-id', kind: 'folder',
    },
  }
  const res = {
    set: vi.fn(),
    status: vi.fn(function () { return this }),
    json: vi.fn(),
  }
  await controller.import(req, res, err => { throw err })
  expect(res.status).toHaveBeenCalledExactlyOnceWith(423)
  expect(res.json).toHaveBeenCalledExactlyOnceWith({ code: 'locked' })
})


it('reports oversized directory listings with their own error code', async () => {
  browse.mockRejectedValue(new SyncError('listing-too-large', 'Paper'))
  const req = {
    session: {},
    query: { server: 'https://cloud.example.org', uid: 'alice', folder: 'Paper' },
  }
  const res = {
    set: vi.fn(),
    status: vi.fn(function () { return this }),
    json: vi.fn(),
  }
  await controller.browse(req, res, err => { throw err })
  expect(res.status).toHaveBeenCalledExactlyOnceWith(413)
  expect(res.json).toHaveBeenCalledExactlyOnceWith({ code: 'listing-too-large' })
})
