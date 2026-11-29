import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { test } from 'node:test'
import Settings from '@overleaf/settings'
import { blobHash } from '../app/BlobHash.mjs'
import { SyncError } from '@overleaf/nextcloud-sync/protocol'
import { applyRoutes } from '../app/Router.mjs'
import { OverleafProject } from '../app/overleaf/OverleafProject.mjs'

const require = createRequire(import.meta.url)

test('worker concurrency is validated when service settings are initialized', () => {
  const name = 'NEXTCLOUD_SYNC_WORKER_CONCURRENCY'
  const previous = process.env[name]
  const configPath = require.resolve('../config/settings.defaults.cjs')
  const readConcurrency = value => {
    if (value === undefined) delete process.env[name]
    else process.env[name] = value
    delete require.cache[configPath]
    return require(configPath).internal.nextcloudSync.workerConcurrency
  }
  try {
    assert.equal(readConcurrency(undefined), 4)
    assert.equal(readConcurrency('1'), 1)
    assert.equal(readConcurrency('4'), 4)
    assert.equal(readConcurrency('32'), 32)
    for (const value of ['', '0', '-1', '1.5', '33', 'abc', 'Infinity']) {
      assert.throws(() => readConcurrency(value), {
        message: 'NEXTCLOUD_SYNC_WORKER_CONCURRENCY must be a whole number between 1 and 32',
      })
    }
  } finally {
    if (previous === undefined) delete process.env[name]
    else process.env[name] = previous
    delete require.cache[configPath]
  }
})

const projectId = '507f1f77bcf86cd799439011'
const linkId = '660f24c2-0227-45ec-9587-541e9230ff01'
const lease = 'ffb642db-e9c3-465a-b85e-001ad46fe21a'
const credentialId = 'a1800c72-41bb-48c5-b69c-14acc66b2c45'

test('a manual request is accepted only after authentication and durable enqueue', async () => {
  let route
  const app = {
    get() {},
    post(path, ...handlers) {
      if (path === '/project/:projectId/sync') route = { path, handlers }
    },
  }
  const requests = []
  const store = {
    async queue(...args) {
      requests.push(args)
      if (args[2] === 'resume') throw new SyncError('changed')
    },
  }
  applyRoutes(app, store, { user: 'web', pass: 'test' })
  assert.equal(route.path, '/project/:projectId/sync')
  const [auth, , queue] = route.handlers
  const res = {
    sendStatus(code) {
      this.status = code
    },
  }
  const req = {
    get: () => undefined,
    params: { projectId },
    body: { linkId, action: 'sync' },
  }
  auth(req, res, assert.fail)
  assert.equal(res.status, 401)
  assert.equal(requests.length, 0)
  req.get = () => 'Basic ' + Buffer.from('web:test').toString('base64')
  let passed = false
  auth(req, res, () => {
    passed = true
  })
  assert.ok(passed)
  await queue(req, res, assert.fail)
  assert.equal(res.status, 202)
  assert.deepEqual(requests, [[{ linkId }, projectId, 'sync', undefined]])
  req.body.action = 'resume'
  await queue(req, res, assert.fail)
  assert.equal(res.status, 409)
  req.body.action = 'unknown'
  await queue(req, res, assert.fail)
  assert.equal(res.status, 400)
  assert.equal(requests.length, 2)
  req.body.action = 'overwrite-folder'
  await queue(req, res, assert.fail)
  assert.equal(res.status, 400)
  req.body.folderConflictId = 'a'.repeat(64)
  await queue(req, res, assert.fail)
  assert.equal(res.status, 202)
  assert.deepEqual(requests[2], [{ linkId }, projectId, 'overwrite-folder', 'a'.repeat(64)])
  req.body.action = 'rename-folder'
  await queue(req, res, assert.fail)
  assert.equal(res.status, 202)
  assert.deepEqual(requests[3], [{ linkId }, projectId, 'rename-folder', 'a'.repeat(64)])
})

test('imports send raw file contents with separate revision metadata', async (t) => {
  const project = new OverleafProject({ projectId, linkId, lease }, credentialId)
  project.maxTextBytes = 1024
  const path = 'текст/main.tex'
  const fileId = '507f1f77bcf86cd799439012'
  const revision = 'a'.repeat(40)
  const uploads = []
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    assert.equal(
      url.href,
      new URL(
        `project/${projectId}/nextcloud/worker/apply`,
        Settings.apis.web.url + '/'
      ).href
    )
    assert.equal(options.method, 'PUT')
    assert.equal(options.headers['Content-Type'], 'application/octet-stream')
    assert.equal(options.headers['X-Nextcloud-Link'], linkId)
    assert.equal(options.headers['X-Nextcloud-Lease'], lease)
    assert.equal(options.headers['X-Nextcloud-Credential'], credentialId)
    const metadata = JSON.parse(
      Buffer.from(options.headers['X-Nextcloud-Change'], 'base64url')
    )
    assert.equal(metadata.path, path)
    assert.equal(metadata.expected, revision)
    assert.equal(metadata.expectedId, fileId)
    uploads.push({ metadata, bytes: options.body })
    return Response.json(metadata.hashes?.binary ?? null)
  })

  const input = Buffer.from('a\r\nb\r')
  const guard = async () => {}
  assert.equal(
    await project.apply(path, revision, input, guard, fileId),
    blobHash(input)
  )
  assert.equal(uploads[0].bytes, input)
  assert.equal(uploads[0].metadata.hashes.doc, blobHash('a\nb\n'))
  assert.equal(
    await project.apply(path, revision, Buffer.alloc(0), guard, fileId),
    blobHash('')
  )
  assert.equal(await project.apply(path, revision, null, guard, fileId), null)
  assert.equal(uploads[2].metadata.hashes, null)
  await assert.rejects(
    project.apply(
      path,
      revision,
      input,
      () => {
        throw new SyncError('stopped')
      },
      fileId
    )
  )
  assert.equal(uploads.length, 3)
})

test('the client restores a wire snapshot and propagates a rejected revision', async (t) => {
  const project = new OverleafProject({ projectId, linkId, lease }, credentialId)
  const metadata = {
    id: projectId,
    hash: 'a'.repeat(40),
    doc: true,
    linked: false,
  }
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    if (url.pathname.endsWith('/snapshot')) {
      assert.deepEqual(JSON.parse(options.body), { version: 12 })
      return Response.json({
        files: [['src/main.tex', metadata]],
        dirs: ['src'],
      })
    }
    return Response.json(
      { code: 'changed', path: 'src/main.tex' },
      { status: 409 }
    )
  })
  const tree = await project.snapshot(12)
  assert.deepEqual(tree.files.get('src/main.tex'), metadata)
  assert.ok(tree.dirs.has('src'))
  await assert.rejects(
    project.confirmFile('src/main.tex', metadata),
    (err) =>
      err instanceof SyncError &&
      err.code === 'changed' &&
      err.path === 'src/main.tex'
  )
})


test('the read-only project import API requires private API authentication', () => {
  let handlers
  const app = {
    get() {},
    post(path, ...routeHandlers) {
      if (path === '/import/:operation') handlers = routeHandlers
    },
  }
  applyRoutes(app, {}, { user: 'web', pass: 'test' })
  assert.ok(handlers)
  const [auth] = handlers
  const res = { sendStatus(code) { this.status = code } }
  auth({ get: () => undefined }, res, assert.fail)
  assert.equal(res.status, 401)
  let passed = false
  auth({ get: () => 'Basic ' + Buffer.from('web:test').toString('base64') }, res, () => { passed = true })
  assert.ok(passed)
})
