import test from 'node:test'
import assert from 'node:assert/strict'
import { PassThrough } from 'node:stream'
import {
  StartLimiter,
  createLivePreviewManager,
} from '../../clsi/app/js/live-preview/LivePreviewManager.mjs'

const png = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10, 1])

function mockDocker({ onCommand } = {}) {
  const containers = []
  const client = {
    containers,
    createOptions: [],
    createContainer: async options => {
      client.createOptions.push(options)
      const stream = new PassThrough()
      const container = {
        removed: false,
        attach: async () => stream,
        start: async () => {},
        remove: async () => {
          container.removed = true
        },
      }
      containers.push(container)
      stream.write = (
        write =>
        (data, ...args) => {
          const result = write.call(stream, data, ...args)
          const command = JSON.parse(String(data).trim())
          queueMicrotask(() => onCommand?.({ stream, command, containers }))
          return result
        }
      )(stream.write)
      return container
    },
    modem: { demuxStream: (stream, stdout) => stream.pipe(stdout) },
  }
  return client
}

function sendState(stream, sequence, pageCount = 1, revision = sequence) {
  stream.emit(
    'data',
    Buffer.from(
      `${JSON.stringify(['preview-state', revision, sequence, pageCount, true, 0])}\n`
    )
  )
}

function sendImage(
  stream,
  requestId,
  page = 0,
  body = png,
  revision = 1,
  sequence = 1
) {
  const header = Buffer.from(
    `${JSON.stringify(['preview-image', { requestId, revision, sequence, page, width: 1, height: 1, mime: 'image/png', byteLength: body.length }])}\n`
  )
  stream.emit('data', Buffer.concat([header, body]))
}

test('passes explicit entrypoint and command to the container', async () => {
  const docker = mockDocker({
    onCommand: ({ stream, command }) => {
      if (command[0] === 'preview-barrier') sendState(stream, command[1], 1)
      if (command[0] === 'preview-render')
        sendImage(stream, command[1], command[2], png, command[4], command[5])
    },
  })
  const manager = createLivePreviewManager({
    dockerClient: docker,
    image: 'mock',
    timeoutMs: 200,
  })
  await manager.renderPreview({
    userId: 'u',
    projectId: 'p',
    sessionId: 's',
    page: 0,
    source: 'one',
  })
  const [options] = docker.createOptions
  assert.deepEqual(options.Entrypoint, ['/usr/local/bin/texpresso'])
  assert.deepEqual(options.Cmd, [
    '-headless',
    '-json',
    '-stream',
    '-texlive',
    'main.tex',
  ])
})

test('keeps a session for two source updates and returns page metadata', async () => {
  const docker = mockDocker({
    onCommand: ({ stream, command }) => {
      if (command[0] === 'preview-barrier') sendState(stream, command[1], 2)
      if (command[0] === 'preview-render')
        sendImage(stream, command[1], command[2], png, command[4], command[5])
    },
  })
  const manager = createLivePreviewManager({
    dockerClient: docker,
    image: 'mock',
    timeoutMs: 200,
  })
  const args = { userId: 'u', projectId: 'p', sessionId: 's', page: 0 }
  assert.deepEqual(await manager.renderPreview({ ...args, source: 'one' }), {
    png: png.toString('base64'),
    page: 0,
    pageCount: 2,
  })
  assert.deepEqual(await manager.renderPreview({ ...args, source: 'two' }), {
    png: png.toString('base64'),
    page: 0,
    pageCount: 2,
  })
  assert.equal(docker.containers.length, 1)
  await manager.close()
})

test('retries a matching preview-retry with the latest sequence', async () => {
  let first = true
  const docker = mockDocker({
    onCommand: ({ stream, command }) => {
      if (command[0] === 'preview-barrier') sendState(stream, command[1])
      if (command[0] === 'preview-render' && first) {
        first = false
        stream.emit(
          'data',
          Buffer.from(`${JSON.stringify(['preview-retry', command[1]])}\n`)
        )
      } else if (command[0] === 'preview-render')
        sendImage(stream, command[1], command[2], png, command[4], command[5])
    },
  })
  const manager = createLivePreviewManager({
    dockerClient: docker,
    image: 'mock',
    timeoutMs: 200,
  })
  const result = await manager.renderPreview({
    userId: 'u',
    projectId: 'p',
    sessionId: 's',
    source: 'x',
    page: 0,
  })
  assert.equal(result.page, 0)
  assert.equal(docker.containers.length, 1)
  await manager.close()
})

test('fails on preview-error and rejects concurrent requests for the same key', async () => {
  let releaseState
  const stateGate = new Promise(resolve => {
    releaseState = resolve
  })
  const docker = mockDocker({
    onCommand: async ({ stream, command }) => {
      if (command[0] === 'preview-barrier') {
        await stateGate
        sendState(stream, command[1])
      }
      if (command[0] === 'preview-render')
        stream.emit(
          'data',
          Buffer.from(
            `${JSON.stringify(['preview-error', command[1], 'bad TeX'])}\n`
          )
        )
    },
  })
  const manager = createLivePreviewManager({
    dockerClient: docker,
    image: 'mock',
    timeoutMs: 200,
  })
  const args = {
    userId: 'u',
    projectId: 'p',
    sessionId: 's',
    source: 'x',
    page: 0,
  }
  const first = manager.renderPreview(args)
  await new Promise(resolve => setImmediate(resolve))
  await assert.rejects(manager.renderPreview(args), { status: 429 })
  releaseState()
  await assert.rejects(first, /bad TeX/)
  assert.equal(docker.containers[0].removed, true)
})

test('rejects malformed image headers and bounds page metadata', async () => {
  const docker = mockDocker({
    onCommand: ({ stream, command }) => {
      if (command[0] === 'preview-barrier') sendState(stream, command[1], 1)
      if (command[0] === 'preview-render')
        sendImage(
          stream,
          command[1],
          command[2],
          Buffer.from('not png'),
          command[4],
          command[5]
        )
    },
  })
  const manager = createLivePreviewManager({
    dockerClient: docker,
    image: 'mock',
    timeoutMs: 200,
  })
  await assert.rejects(
    manager.renderPreview({
      userId: 'u',
      projectId: 'p',
      sessionId: 's',
      source: 'x',
      page: 0,
    }),
    /Invalid texpresso image/
  )
  assert.equal(docker.containers[0].removed, true)
})

function respondingDocker(extra = {}) {
  return mockDocker({
    onCommand: ({ stream, command }) => {
      if (command[0] === 'preview-barrier') sendState(stream, command[1], 1)
      if (command[0] === 'preview-render')
        sendImage(stream, command[1], command[2], png, command[4], command[5])
    },
    ...extra,
  })
}
const base = { userId: 'u', projectId: 'p', page: 0, source: 'x' }

test('a new sessionId for the same user and project replaces the old container', async () => {
  const docker = respondingDocker()
  const manager = createLivePreviewManager({
    dockerClient: docker,
    image: 'mock',
    timeoutMs: 200,
    maxSessions: 8,
  })
  await manager.renderPreview({ ...base, sessionId: 'a' })
  await manager.renderPreview({ ...base, sessionId: 'b' })
  assert.equal(docker.containers.length, 2)
  assert.equal(docker.containers[0].removed, true)
  assert.equal(docker.containers[1].removed, false)
  // a different project is independent
  await manager.renderPreview({ ...base, projectId: 'q', sessionId: 'c' })
  assert.equal(docker.containers[1].removed, false)
  await manager.close()
})

test('many reloads never exhaust the session cap', async () => {
  const docker = respondingDocker()
  const manager = createLivePreviewManager({
    dockerClient: docker,
    image: 'mock',
    timeoutMs: 200,
    maxSessions: 2,
    startsPerMinute: 0,
  })
  for (let i = 0; i < 10; i++)
    await manager.renderPreview({ ...base, sessionId: `s${i}` })
  assert.equal(docker.containers.filter(c => !c.removed).length, 1)
  await manager.close()
})

test('a busy old session is disposed after its request completes', async () => {
  let release
  const gate = new Promise(resolve => {
    release = resolve
  })
  const docker = respondingDocker({
    onCommand: async ({ stream, command, containers }) => {
      if (command[0] === 'preview-barrier') {
        if (containers.length === 1) await gate
        sendState(stream, command[1], 1)
      }
      if (command[0] === 'preview-render')
        sendImage(stream, command[1], command[2], png, command[4], command[5])
    },
  })
  const manager = createLivePreviewManager({
    dockerClient: docker,
    image: 'mock',
    timeoutMs: 500,
  })
  const first = manager.renderPreview({ ...base, sessionId: 'a' })
  await new Promise(resolve => setImmediate(resolve))
  await manager.renderPreview({ ...base, sessionId: 'b' })
  assert.equal(docker.containers[0].removed, false)
  release()
  await first
  assert.equal(docker.containers[0].removed, true)
  assert.equal(docker.containers[1].removed, false)
  await manager.close()
})

test('concurrent first requests for one key share a single creation', async () => {
  const docker = respondingDocker()
  const manager = createLivePreviewManager({
    dockerClient: docker,
    image: 'mock',
    timeoutMs: 200,
  })
  const results = await Promise.allSettled([
    manager.renderPreview({ ...base, sessionId: 's' }),
    manager.renderPreview({ ...base, sessionId: 's' }),
  ])
  assert.equal(docker.containers.length, 1)
  assert.equal(results[0].status, 'fulfilled')
  // the second one never fails with "capacity"; at worst it is told to retry
  if (results[1].status === 'rejected') {
    assert.equal(results[1].reason.status, 429)
    assert.equal(results[1].reason.code, 'busy')
  }
  await manager.close()
})

test('a busy session reports code busy', async () => {
  let release
  const gate = new Promise(resolve => {
    release = resolve
  })
  const docker = respondingDocker({
    onCommand: async ({ stream, command }) => {
      if (command[0] === 'preview-barrier') {
        await gate
        sendState(stream, command[1], 1)
      }
      if (command[0] === 'preview-render')
        sendImage(stream, command[1], command[2], png, command[4], command[5])
    },
  })
  const manager = createLivePreviewManager({
    dockerClient: docker,
    image: 'mock',
    timeoutMs: 500,
  })
  const first = manager.renderPreview({ ...base, sessionId: 's' })
  await new Promise(resolve => setImmediate(resolve))
  await assert.rejects(manager.renderPreview({ ...base, sessionId: 's' }), {
    status: 429,
    code: 'busy',
  })
  release()
  await first
  await manager.close()
})

test('at capacity, idle sessions past the grace period are evicted LRU', async () => {
  const docker = respondingDocker()
  const manager = createLivePreviewManager({
    dockerClient: docker,
    image: 'mock',
    timeoutMs: 200,
    maxSessions: 2,
    maxSessionsPerUser: 0,
    evictGraceMs: 30,
  })
  await manager.renderPreview({ ...base, projectId: 'p1', sessionId: 'a' })
  await new Promise(resolve => setTimeout(resolve, 15))
  await manager.renderPreview({ ...base, projectId: 'p2', sessionId: 'b' })
  // within the grace period nothing is evictable
  await assert.rejects(
    manager.renderPreview({ ...base, projectId: 'p3', sessionId: 'c' }),
    { status: 429, code: 'capacity' }
  )
  await new Promise(resolve => setTimeout(resolve, 40))
  await manager.renderPreview({ ...base, projectId: 'p3', sessionId: 'c' })
  assert.equal(docker.containers.length, 3)
  assert.equal(docker.containers[0].removed, true, 'LRU evicted')
  assert.equal(docker.containers[1].removed, false)
  assert.equal(docker.containers[2].removed, false)
  await manager.close()
})

test('closePreview removes the container and is idempotent', async () => {
  const docker = respondingDocker()
  const manager = createLivePreviewManager({
    dockerClient: docker,
    image: 'mock',
    timeoutMs: 200,
  })
  await manager.renderPreview({ ...base, sessionId: 's' })
  await manager.closePreview({ userId: 'u', projectId: 'p', sessionId: 's' })
  assert.equal(docker.containers[0].removed, true)
  await manager.closePreview({ userId: 'u', projectId: 'p', sessionId: 's' })
  await manager.closePreview({ userId: 'u', projectId: 'p', sessionId: 'zz' })
  await manager.close()
})

test(
  'real texpresso image keeps a session across source updates',
  {
    skip: !process.env.OVERLEAF_TEXPRESSO_IMAGE || !process.env.DOCKER_HOST,
  },
  async () => {
    const { renderPreview, close } = createLivePreviewManager({
      timeoutMs: 10_000,
    })
    const args = {
      userId: 'integration',
      projectId: 'fixture',
      sessionId: 'two-updates',
      page: 0,
    }
    const source =
      '\\documentclass{article}\\begin{document}First\\newpage Second\\end{document}'
    try {
      const first = await renderPreview({
        ...args,
        source,
      })
      assert.ok(
        first.pageCount >= 2,
        `expected at least 2 pages, got ${first.pageCount}`
      )
      const second = await renderPreview({
        ...args,
        source,
        page: 1,
      })
      const third = await renderPreview({
        ...args,
        source:
          '\\documentclass{article}\\begin{document}Changed\\end{document}',
      })
      assert.equal(first.page, 0)
      assert.equal(second.page, 1)
      assert.ok(first.png.length > 0)
      assert.ok(second.png.length > 0)
      assert.equal(third.pageCount, 1)
      assert.notEqual(second.png, third.png)
      assert.notEqual(first.png, second.png)
    } finally {
      await close()
    }
  }
)

// ---------------------------------------------------------------- streaming API

function streamDocker({ removeGate, createGate, render = false } = {}) {
  const engines = []
  const client = {
    engines,
    createVolume: async () => {},
    getVolume: () => ({ remove: async () => {} }),
    createContainer: async options => {
      if (!options.OpenStdin)
        return { putArchive: async () => {}, remove: async () => {} }
      const stream = new PassThrough()
      const engine = { removed: false, stream }
      engines.push(engine)
      // a deferred container start (Docker answers late)
      if (createGate) await createGate
      stream.write = (data, done) => {
        const cmd = JSON.parse(String(data).trim())
        queueMicrotask(() => done?.())
        queueMicrotask(() => {
          if (cmd[0] === 'preview-barrier')
            stream.emit(
              'data',
              Buffer.from(
                `${JSON.stringify(['preview-state', 1, cmd[1], 1, true, 0])}\n`
              )
            )
          if (render && cmd[0] === 'preview-render')
            sendImage(stream, cmd[1], cmd[2], png, cmd[4], cmd[5])
        })
        return true
      }
      return {
        attach: async () => stream,
        start: async () => {},
        stats: async () => ({ pids_stats: { current: 5 } }),
        remove: async () => {
          if (removeGate && engines.length === 1) await removeGate
          engine.removed = true
        },
      }
    },
    modem: { demuxStream: (stream, stdout) => stream.pipe(stdout) },
  }
  return client
}

const sids = n => ({ userId: 'u', projectId: 'p', sessionId: `s${n}` })
const doc = [{ path: 'main.tex', kind: 'doc', content: Buffer.from('hi') }]
const put = (manager, ids, reservation) =>
  manager.putFiles(ids, { root: 'main.tex', files: doc, reservation })
const mk = (docker, extra = {}) =>
  createLivePreviewManager({
    dockerClient: docker,
    image: 'mock',
    timeoutMs: 500,
    ...extra,
  })
const tick = (ms = 10) => new Promise(resolve => setTimeout(resolve, ms))

test('replacement while the old session is still being disposed leaves exactly one session', async () => {
  let release
  const docker = streamDocker({ removeGate: new Promise(r => (release = r)) })
  const manager = mk(docker)
  const events = { 1: [], 2: [], 3: [] }
  await manager.subscribe(sids(1), e => events[1].push(e))
  await put(manager, sids(1))
  const b = manager.admitFiles(sids(2))
  await tick()
  const c = manager.admitFiles(sids(3)) // arrives while B still waits for A's disposal
  await tick()
  assert.equal(docker.engines.length, 1)
  release()
  const [gb, gc] = await Promise.all([b, c])
  const results = await Promise.allSettled([
    put(manager, sids(2), gb.reservation),
    put(manager, sids(3), gc.reservation),
  ])
  assert.equal(results[0].status, 'rejected', 'B was replaced by C')
  assert.equal(results[0].reason.status, 410)
  assert.equal(results[1].status, 'fulfilled')
  await tick()
  assert.equal(
    docker.engines.filter(e => !e.removed).length,
    1,
    'one engine alive'
  )
  assert.equal(events[1].at(-1).event, 'closed')
  assert.equal(events[1].at(-1).data.reason, 'replaced')
  await assert.rejects(manager.checkSession(sids(2)), e => e.status === 410)
  assert.equal((await manager.checkSession(sids(3))).ready, true)
  await manager.close()
})

test('a PUT that finishes after close does not recreate the session', async () => {
  const docker = streamDocker()
  const manager = mk(docker)
  const { reservation } = await manager.admitFiles(sids(1)) // collection starts here
  await manager.closeSession(sids(1)) // user leaves / closes meanwhile
  await assert.rejects(
    put(manager, sids(1), reservation),
    e => e.status === 410 && e.code === 'no-session'
  )
  assert.equal(docker.engines.length, 0, 'no engine was started')
  await assert.rejects(manager.checkSession(sids(1)), e => e.status === 410)
  await manager.close()
})

test('a delayed PUT of a replaced session cannot evict or replace its successor', async () => {
  const docker = streamDocker()
  const manager = mk(docker)
  const a = await manager.admitFiles(sids(1))
  const b = await manager.admitFiles(sids(2)) // replaces A while A's collection is still running
  await put(manager, sids(2), b.reservation)
  await assert.rejects(
    put(manager, sids(1), a.reservation),
    e => e.status === 410
  )
  assert.equal(docker.engines.length, 1)
  assert.equal(docker.engines[0].removed, false, 'B keeps its engine')
  assert.equal((await manager.checkSession(sids(2))).ready, true)
  // a PUT carrying an old reservation of the same id is refused too
  await manager.closeSession(sids(2))
  const again = await manager.admitFiles(sids(2))
  assert.notEqual(again.reservation, b.reservation)
  await assert.rejects(
    put(manager, sids(2), b.reservation),
    e => e.status === 410
  )
  await manager.close()
})

test('checkSession: unknown sessions are 410, sessions without files are 409 not-ready', async () => {
  const manager = mk(streamDocker())
  await assert.rejects(manager.checkSession(sids(1)), e => e.status === 410)
  await manager.admitFiles(sids(1))
  await assert.rejects(
    manager.checkSession(sids(1)),
    e => e.status === 409 && e.code === 'not-ready'
  )
  await manager.close()
})

test('idle accounting: heartbeats of an open stream do not count, commands do', async () => {
  const docker = streamDocker()
  const manager = mk(docker, { idleMs: 1200, evictGraceMs: 0 })
  const events = []
  await manager.subscribe(sids(1), e => events.push(e))
  await put(manager, sids(1))
  await tick(700)
  await manager.checkSession(sids(1)) // a command
  await tick(700)
  manager.cleanupIdle()
  assert.equal(
    events.some(e => e.event === 'closed'),
    false
  )
  await tick(700)
  manager.cleanupIdle()
  await tick()
  assert.equal(events.at(-1).event, 'closed')
  assert.equal(events.at(-1).data.reason, 'idle')
  assert.equal(docker.engines[0].removed, true)
  await manager.close()
})

test('contract: version 3 (2 + cancelRequest), admitFiles returns reservation, admittedSequence and incarnation', async () => {
  const { contractVersion } =
    await import('../../clsi/app/js/live-preview/LivePreviewManager.mjs')
  assert.equal(contractVersion, 3)
  const manager = mk(streamDocker())
  const a = await manager.admitFiles(sids(1))
  assert.equal(typeof a.reservation, 'string')
  assert.equal(a.admittedSequence, 0)
  assert.match(a.incarnation, /^[0-9a-f-]{36}$/)
  const first = await put(manager, sids(1), a.reservation)
  assert.equal(first.incarnation, a.incarnation)
  assert.equal(
    (await manager.admitFiles(sids(1))).admittedSequence,
    first.sequence
  )
  await manager.close()
})

test('checkSession with a reservation: valid before the first PUT, 410 after close or replacement', async () => {
  const manager = mk(streamDocker())
  const a = await manager.admitFiles(sids(1))
  assert.equal(
    (await manager.checkSession(sids(1), { reservation: a.reservation }))
      .incarnation,
    a.incarnation
  )
  await assert.rejects(
    manager.checkSession(sids(1)),
    e => e.status === 409 && e.code === 'not-ready'
  )
  await assert.rejects(
    manager.checkSession(sids(1), { reservation: 'other' }),
    e => e.status === 410
  )
  const b = await manager.admitFiles(sids(2)) // replaces session 1
  await assert.rejects(
    manager.checkSession(sids(1), { reservation: a.reservation }),
    e => e.status === 410
  )
  assert.ok(await manager.checkSession(sids(2), { reservation: b.reservation }))
  await manager.closeSession(sids(2))
  await assert.rejects(
    manager.checkSession(sids(2), { reservation: b.reservation }),
    e => e.status === 410
  )
  await manager.close()
})

// ------------------------------------------------------- shutdown and creation races

const deferred = () => {
  let resolve
  const promise = new Promise(r => (resolve = r))
  return { promise, resolve }
}
const legacyArgs = (sessionId, extra = {}) => ({
  userId: 'u',
  projectId: 'p',
  sessionId,
  page: 0,
  source: 'one',
  ...extra,
})

test('close() right after admitFiles: the admission is refused and the old reservation fails', async () => {
  const manager = mk(streamDocker())
  const admission = manager.admitFiles(sids(1))
  const closed = manager.close() // synchronous flag, then drain
  await assert.rejects(
    admission,
    e => e.status === 503 && e.code === 'shutting-down'
  )
  await closed
  await assert.rejects(
    manager.checkSession(sids(1), { reservation: 'any' }),
    e => e.status === 503
  )
})

test('after close() no new work is admitted (503 shutting-down)', async () => {
  const docker = streamDocker({ render: true })
  const manager = mk(docker)
  const { reservation } = await manager.admitFiles(sids(1))
  await manager.close()
  const refused = e => e.status === 503 && e.code === 'shutting-down'
  await assert.rejects(manager.admitFiles(sids(2)), refused)
  await assert.rejects(manager.renderPreview(legacyArgs('x')), refused)
  await assert.rejects(put(manager, sids(1), reservation), refused)
  await assert.rejects(
    manager.subscribe(sids(1), () => {}),
    refused
  )
  await assert.rejects(manager.checkSession(sids(1), { reservation }), refused)
  assert.equal(docker.engines.length, 0)
  await manager.close() // idempotent
})

test('an engine whose creation is still in flight during close() is disposed and not published', async () => {
  const gate = deferred()
  const docker = streamDocker({ createGate: gate.promise })
  const manager = mk(docker, { timeoutMs: 2000 })
  const { reservation } = await manager.admitFiles(sids(1))
  const pending = put(manager, sids(1), reservation).then(
    () => 'ok',
    e => e
  )
  await tick()
  assert.equal(docker.engines.length, 1, 'engine creation is in flight')
  const closed = manager.close()
  await tick()
  gate.resolve()
  await closed
  const outcome = await pending
  assert.notEqual(outcome, 'ok')
  await tick(30)
  assert.ok(
    docker.engines.every(e => e.removed),
    'every engine container was removed'
  )
  await assert.rejects(
    manager.checkSession(sids(1), { reservation }),
    e => e.status === 503
  )
})

test('a legacy creation in flight during close() is disposed, never published', async () => {
  const gate = deferred()
  const docker = streamDocker({ createGate: gate.promise, render: true })
  const manager = mk(docker, { timeoutMs: 2000 })
  const render = manager.renderPreview(legacyArgs('L')).then(
    () => 'ok',
    e => e
  )
  await tick()
  assert.equal(docker.engines.length, 1)
  const closed = manager.close()
  gate.resolve()
  await closed
  const outcome = await render
  assert.equal(outcome.status, 503)
  await tick(30)
  assert.ok(docker.engines.every(e => e.removed))
})

test('a late legacy Docker start cannot win over a streaming session of the same owner', async () => {
  const gate = deferred()
  const docker = streamDocker({ createGate: gate.promise, render: true })
  const manager = mk(docker, { timeoutMs: 2000 })
  const legacy = manager.renderPreview(legacyArgs('L')).then(
    () => 'ok',
    e => e
  )
  await tick()
  // streaming admission for the same user+project while the legacy container is still starting
  const admission = manager.admitFiles(sids(1))
  await tick()
  gate.resolve()
  await legacy
  const { reservation } = await admission
  await tick(30)
  assert.ok(
    docker.engines.every(e => e.removed),
    'the displaced legacy session was disposed, not left published'
  )
  assert.ok(await manager.checkSession(sids(1), { reservation }))
  await manager.close()
})

test('concurrent legacy sessionIds of one owner leave exactly one container', async () => {
  const gate = deferred()
  const docker = streamDocker({ createGate: gate.promise, render: true })
  const manager = mk(docker, { timeoutMs: 2000 })
  const a = manager.renderPreview(legacyArgs('A')).catch(e => e)
  const b = manager.renderPreview(legacyArgs('B')).catch(e => e)
  await tick()
  gate.resolve()
  await Promise.all([a, b])
  await tick(30)
  assert.equal(
    docker.engines.filter(e => !e.removed).length,
    1,
    'only the newest session survives'
  )
  await manager.close()
  assert.ok(docker.engines.every(e => e.removed))
})

// ------------------------------------------------- per-user cap and start rates

const owned = (userId, n) => ({
  userId,
  projectId: `p${n}`,
  sessionId: `s-${userId}-${n}`,
})
// checkSession of a session that has no files yet: 409 while it exists, 410 once it is gone
const exists = async (manager, ids) =>
  manager.checkSession(ids).then(
    () => true,
    error => {
      if (error.status === 409) return true
      if (error.status === 410) return false
      throw error
    }
  )

test("per-user cap: the user's own least recently used idle session makes room", async () => {
  const manager = mk(streamDocker(), {
    maxSessionsPerUser: 2,
    evictGraceMs: 0,
  })
  await manager.admitFiles(owned('a', 1))
  await tick(5)
  await manager.admitFiles(owned('a', 2))
  await tick(5)
  await manager.admitFiles(owned('a', 3))
  assert.equal(await exists(manager, owned('a', 1)), false)
  assert.equal(await exists(manager, owned('a', 2)), true)
  assert.equal(await exists(manager, owned('a', 3)), true)
  await manager.close()
})

test('per-user cap: 429 user-capacity with a retry hint when nothing is idle', async () => {
  const manager = mk(streamDocker(), {
    maxSessionsPerUser: 2,
    evictGraceMs: 60_000,
  })
  await manager.admitFiles(owned('a', 1))
  await manager.admitFiles(owned('a', 2))
  await assert.rejects(manager.admitFiles(owned('a', 3)), error => {
    assert.equal(error.status, 429)
    assert.equal(error.code, 'user-capacity')
    assert.equal(error.retryAfter, 60)
    assert.equal(error.extra.retryAfter, 60)
    return true
  })
  // the rejected request evicted nothing
  assert.equal(await exists(manager, owned('a', 1)), true)
  assert.equal(await exists(manager, owned('a', 2)), true)
  await manager.close()
})

test('per-user cap: a busy session is never evicted for the cap', async () => {
  let release
  const gate = new Promise(r => (release = r))
  const manager = createLivePreviewManager({
    dockerClient: respondingDocker({
      onCommand: async ({ stream, command }) => {
        if (command[0] === 'preview-barrier') {
          await gate
          sendState(stream, command[1], 1)
        }
        if (command[0] === 'preview-render')
          sendImage(stream, command[1], command[2], png, command[4], command[5])
      },
    }),
    image: 'mock',
    timeoutMs: 1000,
    maxSessionsPerUser: 1,
    evictGraceMs: 0,
  })
  const first = manager.renderPreview({
    ...base,
    projectId: 'p1',
    sessionId: 'a',
  })
  await tick()
  await assert.rejects(
    manager.renderPreview({ ...base, projectId: 'p2', sessionId: 'b' }),
    { status: 429, code: 'user-capacity' }
  )
  release()
  await first
  await manager.close()
})

test('per-user cap: legacy and streaming sessions count together, other users are unaffected', async () => {
  const manager = mk(streamDocker({ render: true }), {
    maxSessionsPerUser: 2,
    maxSessions: 8,
    evictGraceMs: 60_000,
  })
  await manager.renderPreview({ ...base, projectId: 'p1', sessionId: 'l1' })
  await manager.admitFiles(owned('u', 2))
  await assert.rejects(manager.admitFiles(owned('u', 3)), {
    code: 'user-capacity',
  })
  await assert.rejects(
    manager.renderPreview({ ...base, projectId: 'p4', sessionId: 'l4' }),
    { code: 'user-capacity' }
  )
  // another user gets the full share, and reopening the same project replaces instead of adding
  await manager.admitFiles(owned('other', 1))
  await manager.admitFiles(owned('other', 2))
  await assert.rejects(manager.admitFiles(owned('other', 3)), {
    code: 'user-capacity',
  })
  await manager.admitFiles({ ...owned('u', 2), sessionId: 'again' })
  await manager.close()
})

test('per-user cap: concurrent creations by one user cannot overshoot', async () => {
  const gate = deferred()
  const docker = streamDocker({ createGate: gate.promise, render: true })
  const manager = mk(docker, {
    maxSessionsPerUser: 2,
    evictGraceMs: 60_000,
    timeoutMs: 2000,
  })
  const results = await Promise.allSettled([
    manager.admitFiles(owned('u', 1)),
    manager.admitFiles(owned('u', 2)),
    manager.admitFiles(owned('u', 3)),
    manager.admitFiles(owned('u', 4)),
    manager.renderPreview({ ...base, projectId: 'p5', sessionId: 'l5' }),
    manager.renderPreview({ ...base, projectId: 'p6', sessionId: 'l6' }),
  ])
  gate.resolve()
  await tick(20)
  const ok = results.filter(r => r.status === 'fulfilled').length
  assert.equal(ok, 2)
  for (const r of results.filter(r => r.status === 'rejected'))
    assert.equal(r.reason.code, 'user-capacity')
  await manager.close()
})

test('per-user cap: 0 disables it', async () => {
  const manager = mk(streamDocker(), {
    maxSessionsPerUser: 0,
    maxSessions: 8,
    startsPerMinute: 0,
  })
  for (let n = 1; n <= 6; n++) await manager.admitFiles(owned('u', n))
  await manager.close()
})

test("global cap: the requesting user's idle sessions go before other users' ones", async () => {
  const manager = mk(streamDocker(), {
    maxSessions: 2,
    maxSessionsPerUser: 2,
    evictGraceMs: 0,
  })
  const other = owned('b', 1)
  await manager.admitFiles(other) // oldest, idle
  await tick(5)
  await manager.admitFiles(owned('a', 1))
  await tick(5)
  await manager.admitFiles(owned('a', 2))
  assert.equal(await exists(manager, owned('a', 1)), false)
  assert.equal(await exists(manager, other), true)
  // a user without sessions of their own makes room by evicting the least recently used one of anyone
  await tick(5)
  await manager.admitFiles(owned('c', 1))
  assert.equal(await exists(manager, other), false)
  assert.equal(await exists(manager, owned('a', 2)), true)
  await manager.close()
})

test('global cap: a user at their cap never evicts another user', async () => {
  const manager = mk(streamDocker(), {
    maxSessions: 3,
    maxSessionsPerUser: 2,
    evictGraceMs: 60_000,
  })
  await manager.admitFiles(owned('b', 1))
  await manager.admitFiles(owned('a', 1))
  await manager.admitFiles(owned('a', 2))
  await assert.rejects(manager.admitFiles(owned('a', 3)), {
    code: 'user-capacity',
  })
  assert.equal(await exists(manager, owned('b', 1)), true)
  // with nothing idle, a user under their cap meets the plain global capacity error
  await assert.rejects(manager.admitFiles(owned('c', 1)), { code: 'capacity' })
  await manager.close()
})

function fakeClock(start = 1_000_000) {
  const clock = { at: start, now: () => clock.at }
  return clock
}

test('start rate: per-user bucket rejects with start-rate-limited and refills over time', async () => {
  const clock = fakeClock()
  const manager = mk(streamDocker(), {
    startsPerMinute: 3,
    globalStartsPerMinute: 0,
    maxSessionsPerUser: 0,
    maxSessions: 50,
    now: clock.now,
  })
  for (let n = 1; n <= 3; n++) await manager.admitFiles(owned('u', n))
  await assert.rejects(manager.admitFiles(owned('u', 4)), error => {
    assert.equal(error.status, 429)
    assert.equal(error.code, 'start-rate-limited')
    assert.equal(error.retryAfter, 20) // 3 per minute: one token per 20 s
    assert.equal(error.extra.retryAfter, 20)
    return true
  })
  // another user has a bucket of their own
  await manager.admitFiles(owned('v', 1))
  clock.at += 19_000
  await assert.rejects(manager.admitFiles(owned('u', 4)), {
    code: 'start-rate-limited',
  })
  clock.at += 1_000
  await manager.admitFiles(owned('u', 4))
  await assert.rejects(manager.admitFiles(owned('u', 5)), {
    code: 'start-rate-limited',
  })
  await manager.close()
})

test('start rate: a rejected start changes nothing (the old session of the project stays)', async () => {
  const clock = fakeClock()
  const manager = mk(streamDocker(), {
    startsPerMinute: 1,
    globalStartsPerMinute: 0,
    now: clock.now,
  })
  const first = owned('u', 1)
  const { reservation } = await manager.admitFiles(first)
  await assert.rejects(manager.admitFiles({ ...first, sessionId: 'reload' }), {
    code: 'start-rate-limited',
  })
  await manager.checkSession(first, { reservation })
  await manager.close()
})

test('start rate: legacy creation is limited too, with a Retry-After hint', async () => {
  const clock = fakeClock()
  const manager = createLivePreviewManager({
    dockerClient: respondingDocker(),
    image: 'mock',
    timeoutMs: 200,
    startsPerMinute: 1,
    globalStartsPerMinute: 0,
    now: clock.now,
  })
  await manager.renderPreview({ ...base, sessionId: 'a' })
  await assert.rejects(
    manager.renderPreview({ ...base, projectId: 'q', sessionId: 'b' }),
    error => {
      assert.equal(error.status, 429)
      assert.equal(error.code, 'start-rate-limited')
      assert.equal(error.retryAfter, 60)
      return true
    }
  )
  await manager.close()
})

test('start rate: the global bucket limits all users together and does not charge the user it refuses', async () => {
  const clock = fakeClock()
  const manager = mk(streamDocker(), {
    startsPerMinute: 2,
    globalStartsPerMinute: 2,
    maxSessionsPerUser: 0,
    maxSessions: 50,
    now: clock.now,
  })
  await manager.admitFiles(owned('a', 1))
  await manager.admitFiles(owned('b', 1))
  await assert.rejects(manager.admitFiles(owned('c', 1)), error => {
    assert.equal(error.code, 'start-rate-limited')
    assert.equal(error.retryAfter, 30)
    return true
  })
  clock.at += 30_000
  // c still has its whole burst: two starts in a row (one global token per 30 s)
  await manager.admitFiles(owned('c', 1))
  await assert.rejects(manager.admitFiles(owned('c', 2)), {
    code: 'start-rate-limited',
  })
  clock.at += 30_000
  await manager.admitFiles(owned('c', 2))
  await manager.close()
})

test('start rate: 0 means unlimited', async () => {
  const manager = mk(streamDocker(), {
    startsPerMinute: 0,
    globalStartsPerMinute: 0,
    maxSessionsPerUser: 0,
    maxSessions: 100,
  })
  for (let n = 1; n <= 40; n++) await manager.admitFiles(owned('u', n))
  await manager.close()
})

test('StartLimiter forgets buckets that have refilled and stays bounded', () => {
  const clock = fakeClock()
  const limiter = new StartLimiter(6, clock.now)
  for (let n = 0; n < 3000; n++) limiter.take(`user${n}`)
  assert.ok(limiter.buckets.size <= 3000)
  assert.equal(limiter.waitMs('user1'), 0)
  clock.at += 61_000
  limiter.prune()
  assert.equal(limiter.buckets.size, 0)
  const tight = new StartLimiter(1, clock.now)
  tight.take('x')
  assert.equal(tight.waitMs('x'), 60_000)
  clock.at -= 5_000 // a clock that steps back never grants tokens
  assert.equal(tight.waitMs('x'), 60_000)
  assert.equal(new StartLimiter(0, clock.now).waitMs('x'), 0)
})

test('invalid env values are logged and fall back to the defaults', async () => {
  const logs = []
  const manager = mk(streamDocker(), {
    env: {
      OVERLEAF_TEXPRESSO_MAX_SESSIONS_PER_USER: 'many',
      OVERLEAF_TEXPRESSO_STARTS_PER_MINUTE: '-3',
      OVERLEAF_TEXPRESSO_GLOBAL_STARTS_PER_MINUTE: '1.5',
    },
    log: message => logs.push(message),
    evictGraceMs: 60_000,
    maxSessions: 50,
  })
  assert.equal(logs.length, 3)
  for (const name of [
    'OVERLEAF_TEXPRESSO_MAX_SESSIONS_PER_USER',
    'OVERLEAF_TEXPRESSO_STARTS_PER_MINUTE',
    'OVERLEAF_TEXPRESSO_GLOBAL_STARTS_PER_MINUTE',
  ])
    assert.ok(
      logs.some(l => l.includes(name)),
      name
    )
  // defaults: 2 sessions per user, 6 starts per minute
  await manager.admitFiles(owned('u', 1))
  await manager.admitFiles(owned('u', 2))
  await assert.rejects(manager.admitFiles(owned('u', 3)), {
    code: 'user-capacity',
  })
  await manager.close()
})

test('valid env values are applied', async () => {
  const manager = mk(streamDocker(), {
    env: {
      OVERLEAF_TEXPRESSO_MAX_SESSIONS_PER_USER: '0',
      OVERLEAF_TEXPRESSO_STARTS_PER_MINUTE: '2',
      OVERLEAF_TEXPRESSO_GLOBAL_STARTS_PER_MINUTE: '0',
    },
    maxSessions: 50,
  })
  await manager.admitFiles(owned('u', 1))
  await manager.admitFiles(owned('u', 2))
  await assert.rejects(manager.admitFiles(owned('u', 3)), {
    code: 'start-rate-limited',
  })
  await manager.close()
})
