import assert from 'node:assert/strict'
import { test } from 'node:test'
import { assertWorkerAccount, SyncError } from '@overleaf/nextcloud-sync/protocol'
import { createWorkerGuard } from '../app/WorkerGuard.mjs'

const job = { linkId: 'link', server: 'https://cloud.example.org' }
const account = { ...job, credentialId: 'original' }

test('a worker can continue only with the credential ID captured at startup', () => {
  assert.doesNotThrow(() => assertWorkerAccount(account, job, 'original'))
  assert.throws(() => assertWorkerAccount({ ...account, credentialId: 'new' }, job, 'original'), { code: 'changed' })
  assert.doesNotThrow(() => assertWorkerAccount({ ...account, credentialId: 'new' }, job, 'new'))
  assert.throws(() => assertWorkerAccount(account, job, undefined), { code: 'changed' })
})

test('a rejected credential is distinguished from a replaced credential', () => {
  assert.throws(() => assertWorkerAccount({ ...account, authError: true }, job, 'original'), { code: 'auth' })
  assert.throws(() => assertWorkerAccount({ ...account, credentialId: 'new', authError: true }, job, 'original'), { code: 'changed' })
})

test('a worker cannot continue after unlink, suspension or a different account link', () => {
  for (const current of [null, { ...account, suspended: true }, { ...account, linkId: 'other' }, { ...account, server: 'https://other.example.org' }]) {
    assert.throws(() => assertWorkerAccount(current, job, 'original'), { code: 'inactive' })
  }
})

test('worker guard reuses recent read checks but always revalidates mutations', async () => {
  let time = 0
  let checks = 0
  const guard = createWorkerGuard(async () => { checks++ }, () => {}, () => time)
  await guard(false)
  time = 4999
  await guard(false)
  assert.equal(checks, 0)
  time = 5000
  await guard(false)
  assert.equal(checks, 1)
  await guard(false)
  assert.equal(checks, 1)
  await guard()
  await guard()
  assert.equal(checks, 3)
})

test('worker guard does not hide stop or failed heartbeat behind a cached read check', async () => {
  let stopped = false
  const guard = createWorkerGuard(async () => assert.fail('cached check should not run'), () => {
    if (stopped) throw new SyncError('stopped')
  })
  await guard(false)
  stopped = true
  await assert.rejects(guard(false), { code: 'stopped' })
})

test('worker guard does not cache a failed full validation', async () => {
  let time = 0
  let checks = 0
  const guard = createWorkerGuard(async () => {
    checks++
    throw new SyncError('changed')
  }, () => {}, () => time)
  time = 1
  await assert.rejects(guard(), { code: 'changed' })
  await assert.rejects(guard(false), { code: 'changed' })
  assert.equal(checks, 2)
})
