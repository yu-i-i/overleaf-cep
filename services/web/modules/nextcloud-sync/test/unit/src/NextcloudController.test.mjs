import { beforeEach, expect, it, vi } from 'vitest'
import Settings from '@overleaf/settings'

const { account, beginLogin, finishLogin, link, emitToRoom } = vi.hoisted(() => ({
  account: vi.fn(), beginLogin: vi.fn(), finishLogin: vi.fn(), link: vi.fn(),
  emitToRoom: vi.fn(),
}))
vi.mock('@overleaf/settings', () => ({
  default: {
    maxEntitiesPerProject: 100,
    nextcloudSync: {
      servers: ['https://gateway.example.org'],
      grantedServers: { 'https://gateway.example.org': ['https://child.example.org', 'https://other.example.org'] },
      connectionServers: [
        'https://gateway.example.org', 'https://child.example.org', 'https://other.example.org',
      ],
      serverNames: {},
    },
  },
}))
vi.mock('../../../../../app/src/Features/Authentication/SessionManager.mjs', () => ({
  default: { getLoggedInUserId: () => '507f1f77bcf86cd799439011' },
}))
vi.mock('../../../../../app/src/Features/User/UserAuditLogHandler.mjs', () => ({
  default: { addEntryInBackground: vi.fn() },
}))
vi.mock('../../../../../app/src/Features/Editor/EditorRealTimeController.mjs', () => ({
  default: { emitToRoom },
}))
vi.mock('../../../app/src/NextcloudAuth.mjs', () => ({ beginLogin, finishLogin }))
vi.mock('../../../app/src/NextcloudStore.mjs', () => ({ store: { account } }))
vi.mock('../../../app/src/NextcloudAccount.mjs', () => ({ link, unlink: vi.fn() }))
vi.mock('../../../app/src/ProjectAccess.mjs', () => ({ access: vi.fn() }))

import controller from '../../../app/src/NextcloudController.mjs'

const gateway = 'https://gateway.example.org'
const child = 'https://child.example.org'
const userId = '507f1f77bcf86cd799439011'
const credentials = { loginName: 'alice', appPassword: 'password' }
const linkedAccount = { server: child, loginServer: gateway, linkId: 'link', authError: true, uid: 'alice' }
const fail = err => { throw err }

function response() {
  return {
    json: vi.fn(), sendStatus: vi.fn(),
    set: vi.fn(function () { return this }),
    status: vi.fn(function () { return this }),
  }
}

beforeEach(() => {
  vi.resetAllMocks()
  account.mockResolvedValue(null)
  beginLogin.mockResolvedValue({
    login: gateway + '/index.php/login/v2/flow/token',
    endpoint: gateway + '/index.php/login/v2/poll',
    token: 'token',
  })
  finishLogin.mockResolvedValue({ server: child, ...credentials })
})

async function start(server) {
  const session = {}
  const res = response()
  await controller.login({ body: { server }, session }, res, fail)
  return { session, res }
}

async function poll(session) {
  const res = response()
  await controller.poll({ body: { id: session.nextcloudFlow.id }, session }, res, fail)
  return res
}

it('does not allow initiating login on a granted-only server', async () => {
  const { res } = await start(child)
  expect(res.sendStatus).toHaveBeenCalledWith(400)
  expect(beginLogin).not.toHaveBeenCalled()
})

it('links the granted server but keeps it out of the server selector', async () => {
  const { session } = await start(gateway)
  const res = await poll(session)
  expect(finishLogin).toHaveBeenCalledExactlyOnceWith(gateway, expect.any(Object), Settings.nextcloudSync)
  expect(link).toHaveBeenCalledExactlyOnceWith(userId, child, credentials, undefined, gateway)
  expect(res.json).toHaveBeenCalledWith({ linked: true })
  account.mockResolvedValue(linkedAccount)
  const status = response()
  await controller.status({ session }, status, fail)
  expect(status.json).toHaveBeenCalledWith(expect.objectContaining({
    servers: [gateway], server: child, serverUnavailable: false,
  }))
})

it.each([child, 'https://other.example.org'])('reauthenticates via the original gateway: %s', async server => {
  account.mockResolvedValue(linkedAccount)
  finishLogin.mockResolvedValue({ server, ...credentials })
  const { session } = await start(child)
  expect(beginLogin).toHaveBeenCalledExactlyOnceWith(gateway)
  const res = await poll(session)
  if (server === child) {
    expect(link).toHaveBeenCalledExactlyOnceWith(userId, child, credentials, 'link', gateway)
  } else {
    expect(link).not.toHaveBeenCalled()
    expect(res.status).toHaveBeenCalledWith(409)
    expect(res.json).toHaveBeenCalledWith({ reason: 'different-account' })
  }
})

it('notifies the user in the affected project', async () => {
  const projectId = '507f1f77bcf86cd799439012'
  const res = response()
  await controller.statusChanged({
    params: { project_id: projectId },
    body: { userId },
  }, res, fail)
  expect(emitToRoom).toHaveBeenCalledExactlyOnceWith(projectId, 'nextcloudSyncStatusChangedForUser', userId)
  expect(res.sendStatus).toHaveBeenCalledWith(204)
})
