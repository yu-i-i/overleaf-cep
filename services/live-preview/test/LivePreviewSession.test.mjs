import test from 'node:test'
import assert from 'node:assert/strict'
import { PassThrough } from 'node:stream'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {
  closeTraces,
  sanitizeTraceFields,
} from '../../clsi/app/js/live-preview/LivePreviewTrace.mjs'
import { fnv1a32 } from '../../clsi/app/js/live-preview/LivePreviewProtocol.mjs'
import { createLivePreviewManager } from '../../clsi/app/js/live-preview/LivePreviewManager.mjs'
import {
  LivePreviewSession,
  engineResources,
  resourceHostConfig,
  _resetCpuFallbackForTests,
  isSvgSafe,
  sanitizeSvgXml,
  svgLooksWellFormed,
  normalizePath,
  buildTar,
  utf8OffsetOf,
  pageEtag,
  isCpuUnsupportedError,
  LIMITS,
} from '../../clsi/app/js/live-preview/LivePreviewSession.mjs'

const png = Buffer.concat([
  Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
  Buffer.from('x'),
])
const svg = Buffer.from(
  '<?xml version="1.0"?><svg xmlns="http://www.w3.org/2000/svg"><path d="M0 0"/></svg>'
)
const ids = { userId: 'u', projectId: 'p', sessionId: 's' }
// every reply carries the session incarnation: check it is there, compare the rest
const noInc = ({ incarnation, ...rest }) => (
  assert.equal(typeof incarnation, 'string'),
  rest
)

// A fake engine: `pages` pages, revision bumps on every barrier.
function mockDocker({
  pages = 3,
  mime = 'image/svg+xml',
  body = svg,
  hold = new Set(),
} = {}) {
  const baseMime = mime
  const baseBody = body
  const calls = {
    allOptions: [],
    volumes: [],
    removedVolumes: [],
    archives: [],
    engine: [],
    helpers: 0,
    removed: [],
  }
  let revision = 0
  const client = {
    calls,
    createVolume: async o => calls.volumes.push(o.Name),
    getVolume: name => ({
      remove: async () => calls.removedVolumes.push(name),
    }),
    createContainer: async options => {
      if (!options.OpenStdin) {
        calls.helpers++
        return {
          putArchive: async (tar, o) => {
            if (client.failArchive) throw new Error('partial archive')
            calls.archives.push({ tar, path: o.path })
          },
          remove: async () => {},
        }
      }
      if (
        client.rejectCpu &&
        (options.HostConfig.NanoCpus || options.HostConfig.CpuShares)
      )
        throw new Error('crun: the cpu controller is not available (cgroup)')
      calls.options = options
      calls.allOptions.push(options)
      const stream = new PassThrough()
      const emit = (m, raw) =>
        stream.emit('data', Buffer.from(raw ?? `${JSON.stringify(m)}\n`))
      const image = (id, page, rev, seq, extra = {}, cmd) => {
        let mime = cmd === 'preview-render' ? 'image/png' : baseMime
        let body = cmd === 'preview-render' ? png : baseBody
        // a faulty engine: override(cmd) -> { mime?, body?, header? }
        const faulty = client.imageOverride?.(cmd)
        if (faulty) {
          mime = faulty.mime ?? mime
          body = faulty.body ?? body
          extra = { ...extra, ...faulty.header }
        }
        const header = Buffer.from(
          `${JSON.stringify([
            'preview-image',
            {
              requestId: id,
              revision: rev,
              sequence: seq,
              page,
              bounds: [0, 0, 612, 792],
              textBounds: [50, 50, 500, 700],
              width: 1,
              height: 1,
              mime,
              byteLength: body.length,
              annotations: {
                links: [
                  { bounds: [1, 2, 3, 4], uri: 'https://x.org' },
                  { bounds: [1, 2, 3, 4], uri: 'javascript:alert(1)' },
                ],
              },
              ...extra,
            },
          ])}\n`
        )
        stream.emit('data', Buffer.concat([header, body]))
      }
      let known = 0
      const container = {
        removed: false,
        attach: async () => stream,
        start: async () => {},
        stats: async () => ({ pids_stats: { current: client.pids ?? 5 } }),
        remove: async () => {
          container.removed = true
          calls.removed.push(1)
        },
      }
      stream.write = (data, done) => {
        // an engine that stopped reading: nothing is processed, the write never completes, write() says false
        if (client.stdinHold) {
          // reads nothing and never completes a write, but never says "full" either
          client.stalledBytes = (client.stalledBytes ?? 0) + data.length
          return true
        }
        if (client.stdinStalled === stream) {
          client.stalledBytes = (client.stalledBytes ?? 0) + data.length
          return false
        }
        const cmd = JSON.parse(String(data).trim())
        calls.engine.push(cmd)
        // a slow reader: write() says false, the write completes late and 'drain' follows
        const slow = client.stdinSlow
        if (slow)
          setTimeout(() => {
            done?.()
            stream.emit('drain')
          }, slow)
        else queueMicrotask(() => done?.())
        // client.pageDelay: page renders answer late (page walks take time)
        const defer =
          client.pageDelay && /^preview-(auto|render|svg)$/.test(cmd[0])
            ? fn => setTimeout(fn, client.pageDelay)
            : queueMicrotask
        defer(() => {
          if (cmd[0] === 'preview-barrier') {
            revision++
            known = 0
            if (client.strictSynctex) client.typeset = new Set()
            // an engine that stops on a TeX error never reaches the barrier
            if (client.stopOnBarrier) return
            emit(['preview-state', revision, cmd[1], 0, false, 0])
          } else if (/^preview-(auto|render|svg)$/.test(cmd[0])) {
            const [, id, page, , rev, seq] = cmd
            if (hold.has(page)) return
            // like the real engine: only the first page past the end answers, farther ones never do
            if (client.hangPastEnd && page > pages) return
            ;(client.typeset ??= new Set()).add(page)
            if (page >= pages) {
              emit(['preview-error', id, 'document has not produced a page'])
              emit(['preview-state', rev, seq, pages, true, 0])
            } else {
              known = Math.max(known, page + 1)
              image(id, page, rev, seq, {}, cmd[0])
              emit(['preview-state', rev, seq, known, false, 0])
            }
          } else if (cmd[0] === 'preview-inverse-precise') {
            // a prepared (rewound) engine has no SyncTeX data until a page is rendered again
            const location =
              client.strictSynctex && !client.typeset?.has(cmd[4])
                ? null
                : { file: '/proj/main.tex', line: 7, column: -1, word: '' }
            emit([
              'preview-inverse-result',
              cmd[1],
              cmd[2],
              cmd[3],
              cmd[4],
              location,
            ])
          } else if (cmd[0] === 'preview-prepare') {
            if (client.prepareHold) return
            if (client.strictSynctex) client.typeset = new Set()
            emit([
              'preview-prepared',
              cmd[1],
              cmd[4],
              cmd[5],
              client.prepareStatus ?? 'ready',
            ])
          } else if (cmd[0] === 'preview-prepare-cancel') {
            // the real engine answers "cancelled" for the pending request (ignored by the session after a local cancel)
          } else if (cmd[0] === 'preview-search-precise') {
            emit([
              'preview-source-precise',
              cmd[1],
              1,
              cmd[4],
              0,
              10,
              20,
              [[1, 2, 3, 4]],
            ])
          }
        })
        return !slow
      }
      client.engineStream = stream
      client.hold = hold
      return container
    },
    modem: {
      demuxStream: (stream, stdout, stderr) => {
        stream.pipe(stdout)
        client.engineStderr = stderr
      },
    },
  }
  return client
}

const files = (extra = []) => [
  { path: 'main.tex', kind: 'doc', content: Buffer.from('hello') },
  { path: 'img/a.png', kind: 'binary', content: png },
  ...extra,
]
const make = (docker, extra = {}) =>
  createLivePreviewManager({
    dockerClient: docker,
    image: 'mock',
    timeoutMs: 500,
    ...extra,
  })

async function started(docker = mockDocker(), extra) {
  const manager = make(docker, extra)
  const events = []
  await manager.subscribe(ids, e => events.push(e))
  const put = await manager.putFiles(ids, { root: 'main.tex', files: files() })
  return { manager, docker, events, put }
}
const lastState = events => events.filter(e => e.event === 'state').at(-1).data

test('starts engine on a read-only volume and opens docs in the VFS', async () => {
  const { manager, docker, events, put } = await started()
  assert.deepEqual(docker.calls.options.Cmd, [
    '-headless',
    '-json',
    '-stream',
    '-texlive',
    '/proj/main.tex',
  ])
  assert.deepEqual(docker.calls.options.HostConfig.Binds, [
    `${docker.calls.volumes[0]}:/proj:ro`,
  ])
  assert.equal(docker.calls.options.HostConfig.NetworkMode, 'none')
  assert.equal(docker.calls.options.HostConfig.ReadonlyRootfs, true)
  assert.equal(docker.calls.archives.length, 1)
  assert.deepEqual(docker.calls.engine[0], ['open', '/proj/main.tex', 'hello'])
  assert.equal(put.sequence, 1)
  assert.deepEqual(events.map(e => e.event).slice(0, 2), ['ready', 'state'])
  await manager.close()
  assert.deepEqual(docker.calls.removedVolumes, docker.calls.volumes)
})

test('events and files may arrive in either order and share one session', async () => {
  const docker = mockDocker()
  const manager = make(docker)
  const [, put] = await Promise.all([
    manager.subscribe(ids, () => {}),
    manager.putFiles(ids, { root: 'main.tex', files: files() }),
  ])
  assert.equal(put.sequence, 1)
  assert.equal(docker.calls.volumes.length, 1)
  await manager.close()
})

test('edits: sequencing, change-range and 409 resync on gap', async () => {
  const { manager, docker, events, put } = await started()
  const edit = { from: [0, 1], to: [0, 2], text: 'E' }
  const r = await manager.applyEdits(ids, {
    doc: 'main.tex',
    baseSeq: put.sequence,
    edits: [edit],
  })
  assert.equal(r.sequence, put.sequence + 1)
  assert.deepEqual(
    docker.calls.engine.filter(c => c[0] === 'change-range').at(-1),
    ['change-range', '/proj/main.tex', 0, 1, 0, 2, 'E']
  )
  assert.ok(events.some(e => e.event === 'invalidated'))
  await new Promise(r => setTimeout(r, 10))
  assert.equal(lastState(events).sequence, r.sequence)
  await assert.rejects(
    manager.applyEdits(ids, {
      doc: 'main.tex',
      baseSeq: put.sequence,
      edits: [edit],
    }),
    e => e.status === 409 && e.extra.resync === true
  )
  await assert.rejects(
    manager.applyEdits(ids, {
      doc: 'nope.tex',
      baseSeq: r.sequence,
      edits: [edit],
    }),
    e => e.status === 409
  )
  await assert.rejects(
    manager.applyEdits(ids, {
      doc: 'main.tex',
      baseSeq: r.sequence,
      edits: [{ from: [1, 0], to: [0, 0], text: '' }],
    }),
    e => e.status === 400
  )
  const r2 = await manager.applyEdits(ids, {
    doc: 'main.tex',
    baseSeq: r.sequence,
    edits: [edit, edit],
  })
  assert.equal(r2.sequence, r.sequence + 1)
  await manager.close()
})

test('edits for an unknown session ask for a resync', async () => {
  const manager = make(mockDocker())
  await assert.rejects(
    manager.applyEdits(ids, { doc: 'main.tex', baseSeq: 0, edits: [] }),
    e => e.status === 409 && e.extra.resync
  )
  await manager.close()
})

test('pages: past the end is a fast 404 without asking the engine once the count is final', async () => {
  const docker = mockDocker({ pages: 2 })
  docker.hangPastEnd = true
  const { manager, events } = await started(docker)
  const rev = lastState(events).revision
  await manager.getPage(ids, { page: 0, rev, w: 800 })
  // typesetting still in progress (count 1, not final): the walk finds the end instead of hanging
  const t0 = Date.now()
  await assert.rejects(
    manager.getPage(ids, { page: 50, w: 800 }),
    e => e.status === 404 && e.code === 'no-page' && e.extra.pageCount === 2
  )
  assert.ok(Date.now() - t0 < 400, 'no engine timeout')
  assert.equal(lastState(events).complete, true)
  // final count: answered without any engine command
  const sent = docker.calls.engine.length
  await assert.rejects(
    manager.getPage(ids, { page: 50, w: 800 }),
    e => e.status === 404 && e.code === 'no-page'
  )
  await assert.rejects(
    manager.getPage(ids, { page: 2, w: 800 }),
    e => e.status === 404
  )
  assert.equal(docker.calls.engine.length, sent)
  // a page that exists is still served
  assert.equal(
    (await manager.getPage(ids, { page: 1, w: 800 })).mime,
    'image/svg+xml'
  )
  await manager.close()
})

test('pages: a page not typeset yet resolves once it appears', async () => {
  const docker = mockDocker({ pages: 4 })
  docker.hangPastEnd = true
  const { manager, events } = await started(docker)
  const rev = lastState(events).revision
  await manager.getPage(ids, { page: 0, rev, w: 800 })
  const page = await manager.getPage(ids, { page: 3, w: 800 })
  assert.equal(page.mime, 'image/svg+xml')
  await manager.close()
})

test('pages: serves svg, filters links, stale rev is 409, discovery completes the count', async () => {
  const { manager, events } = await started()
  const rev = lastState(events).revision
  const page = await manager.getPage(ids, {
    page: 0,
    rev,
    w: 1200,
    discover: true,
  })
  assert.equal(page.mime, 'image/svg+xml')
  assert.deepEqual(page.links, [{ bounds: [1, 2, 3, 4], uri: 'https://x.org' }])
  assert.deepEqual(page.bounds, [0, 0, 612, 792])
  await assert.rejects(
    manager.getPage(ids, { page: 0, rev: rev + 5, w: 1200 }),
    e => e.status === 409 && e.extra.currentRevision === rev
  )
  await new Promise(r => setTimeout(r, 400))
  const state = lastState(events)
  assert.equal(state.complete, true)
  assert.equal(state.pageCount, 3)
  await assert.rejects(
    manager.getPage(ids, { page: 9, w: 800 }),
    e => e.status === 404
  )
  await assert.rejects(
    manager.getPage(ids, { page: 0, w: 0 }),
    e => e.status === 400
  )
  await manager.close()
})

test('an edit makes the previous revision superseded: answered with the newest', async () => {
  const { manager, events, put } = await started()
  const rev = lastState(events).revision
  await manager.applyEdits(ids, {
    doc: 'main.tex',
    baseSeq: put.sequence,
    edits: [{ from: [0, 0], to: [0, 0], text: 'x' }],
  })
  const old = await manager.getPage(ids, { page: 0, rev, w: 800 })
  assert.equal(
    old.revision,
    rev + 1,
    'older revision request gets the newest page'
  )
  const fresh = await manager.getPage(ids, { page: 0, rev: rev + 1, w: 800 })
  assert.equal(fresh.revision, rev + 1)
  await manager.close()
})

test('a newer request for another page preempts the pending one', async () => {
  const docker = mockDocker({ hold: new Set([1]) })
  const { manager, events } = await started(docker)
  const rev = lastState(events).revision
  const slow = manager.getPage(ids, { page: 1, rev, w: 800 })
  slow.catch(() => {})
  await new Promise(r => setTimeout(r, 20))
  const fast = await manager.getPage(ids, { page: 0, rev, w: 800 })
  assert.equal(fast.mime, 'image/svg+xml')
  await assert.rejects(slow, e => e.status === 409 && e.code === 'superseded')
  await manager.close()
})

test('unsafe SVG falls back to PNG rendering', async () => {
  const bad = Buffer.from(
    '<svg xmlns="http://www.w3.org/2000/svg"><script>1</script></svg>'
  )
  const docker = mockDocker({ body: bad })
  const { manager, events } = await started(docker)
  const result = await manager.getPage(ids, {
    page: 0,
    rev: lastState(events).revision,
    w: 800,
  })
  assert.equal(result.mime, 'image/png')
  assert.ok(
    docker.calls.engine.some(
      c => c[0] === 'preview-render' && c[2] === 0 && c[3] === 800
    )
  )
  await manager.close()
})

test('svg sanitizer', () => {
  assert.equal(isSvgSafe(svg), true)
  assert.equal(
    isSvgSafe(
      '<svg><use href="#a"/><image href="data:image/png;base64,AAAA"/></svg>'
    ),
    true
  )
  assert.equal(isSvgSafe('<svg><script>x</script></svg>'), false)
  assert.equal(isSvgSafe('<svg><foreignObject/></svg>'), false)
  assert.equal(isSvgSafe('<svg onload="x()"></svg>'), false)
  assert.equal(isSvgSafe('<svg><rect onclick = "x"/></svg>'), false)
  assert.equal(isSvgSafe('<svg><image href="http://evil/x.png"/></svg>'), false)
  assert.equal(
    isSvgSafe('<svg><image xlink:href="file:///etc/passwd"/></svg>'),
    false
  )
  assert.equal(isSvgSafe('<svg><image href=//evil/x.png /></svg>'), false)
  assert.equal(
    isSvgSafe('<svg><rect style="fill:url(http://x/y)"/></svg>'),
    false
  )
  assert.equal(isSvgSafe('<!DOCTYPE svg [<!ENTITY a "b">]><svg/>'), false)
  assert.equal(isSvgSafe('<html></html>'), false)
})

test('synctex: inverse strips the mount, rejects clicks outside the text', async () => {
  const { manager, events } = await started()
  const rev = lastState(events).revision
  await manager.getPage(ids, { page: 0, rev, w: 800 })
  assert.deepEqual(
    noInc(await manager.inverse(ids, { rev, page: 0, x: 100, y: 100 })),
    { file: 'main.tex', line: 7, generation: 1 }
  )
  await assert.rejects(
    manager.inverse(ids, { rev, page: 0, x: 5, y: 5 }),
    e => e.status === 404 && e.code === 'outside-text'
  )
  await assert.rejects(
    manager.inverse(ids, { rev: rev + 1, page: 0, x: 100, y: 100 }),
    e => e.status === 409
  )
  const f = await manager.forward(ids, { file: 'main.tex', line: 3, column: 4 })
  assert.deepEqual(noInc(f), {
    generation: 1,
    page: 0,
    x: 10,
    y: 20,
    rects: [[1, 2, 3, 4]],
  })
  await assert.rejects(
    manager.forward(ids, { file: 'other.tex', line: 3 }),
    e => e.status === 404
  )
  await manager.close()
})

test('file limits and path validation', async () => {
  const manager = make(mockDocker())
  const put = f => manager.putFiles(ids, { root: 'main.tex', files: f })
  for (const bad of [
    '../x.tex',
    '/abs.tex',
    'a//b.tex',
    'a/../b',
    '',
    'a\\b',
    './',
    'x\0y',
  ])
    await assert.rejects(
      put(files([{ path: bad, kind: 'doc', content: Buffer.from('') }])),
      e => e.status === 400,
      bad
    )
  await assert.rejects(
    put([{ path: 'main.tex', kind: 'binary', content: Buffer.alloc(1) }]),
    e => e.status === 400
  )
  await assert.rejects(
    put(
      files([
        {
          path: 'big',
          kind: 'binary',
          content: Buffer.alloc(20 * 1024 * 1024 + 1),
        },
      ])
    ),
    e => e.status === 413
  )
  const many = Array.from({ length: 501 }, (_, i) => ({
    path: `f${i}`,
    kind: 'doc',
    content: Buffer.from(''),
  }))
  await assert.rejects(put(many), e => e.status === 413)
  const chunks = Array.from({ length: 3 }, (_, i) => ({
    path: `b${i}`,
    kind: 'binary',
    content: Buffer.alloc(18 * 1024 * 1024),
  }))
  await assert.rejects(put(files(chunks)), e => e.status === 413)
  await assert.rejects(
    manager.putFiles(ids, { root: 'missing.tex', files: files() }),
    e => e.status === 400
  )
  await assert.rejects(
    put(files([{ path: 'main.tex', kind: 'doc', content: Buffer.from('') }])),
    e => e.status === 400
  )
  assert.equal(normalizePath('./a/b.tex'), 'a/b.tex')
  await manager.close()
})

test('resync PUT: changed doc is reopened, new binary written and rescanned, root change restarts', async () => {
  const { manager, docker, put } = await started()
  const next = files([{ path: 'new.png', kind: 'binary', content: png }])
  next[0] = { path: 'main.tex', kind: 'doc', content: Buffer.from('changed') }
  const r = await manager.putFiles(ids, { root: 'main.tex', files: next })
  assert.equal(r.sequence, put.sequence + 1)
  assert.equal(r.restarted, false)
  assert.deepEqual(docker.calls.engine.filter(c => c[0] === 'open').at(-1), [
    'open',
    '/proj/main.tex',
    'changed',
  ])
  assert.ok(docker.calls.engine.some(c => c[0] === 'rescan'))
  assert.equal(docker.calls.archives.length, 2)
  const other = [{ path: 'other.tex', kind: 'doc', content: Buffer.from('z') }]
  const r2 = await manager.putFiles(ids, { root: 'other.tex', files: other })
  assert.equal(r2.restarted, true)
  assert.equal(docker.calls.volumes.length, 2)
  assert.equal(docker.calls.removedVolumes.length, 1)
  await manager.close()
})

test('closing disposes the engine and volume; subscribers get closed', async () => {
  const { manager, docker, events } = await started()
  await manager.closeSession(ids)
  assert.equal(events.at(-1).event, 'closed')
  assert.equal(docker.calls.removed.length, 1)
  assert.deepEqual(docker.calls.removedVolumes, docker.calls.volumes)
  await assert.rejects(
    manager.getPage(ids, { page: 0, w: 800 }),
    e => e.status === 410
  )
  await manager.close()
})

test('one session per project; replaced session is closed', async () => {
  const docker = mockDocker()
  const manager = make(docker)
  const a = []
  await manager.subscribe(ids, e => a.push(e))
  await manager.subscribe({ ...ids, sessionId: 's2' }, () => {})
  assert.equal(a.at(-1).event, 'closed')
  assert.equal(a.at(-1).data.reason, 'replaced')
  await manager.close()
})

test('capacity limit', async () => {
  const manager = make(mockDocker(), { maxSessions: 1 })
  await manager.subscribe(ids, () => {})
  await assert.rejects(
    manager.subscribe({ ...ids, projectId: 'other' }, () => {}),
    e => e.status === 429
  )
  await manager.close()
})

const settle = ms => new Promise(r => setTimeout(r, ms))

test('engine exit after start restarts the engine in place with the edited text', async () => {
  const { manager, docker, events, put } = await started()
  const edit = { from: [0, 0], to: [0, 5], text: 'bye' }
  await manager.applyEdits(ids, {
    doc: 'main.tex',
    baseSeq: put.sequence,
    edits: [edit],
  })
  const before = events.length
  docker.engineStream.emit('end')
  await settle(60)
  assert.deepEqual(
    events
      .slice(before)
      .map(e => e.event)
      .slice(0, 3),
    ['invalidated', 'ready', 'state']
  )
  assert.equal(docker.calls.volumes.length, 2)
  assert.deepEqual(docker.calls.engine.filter(c => c[0] === 'open').at(-1), [
    'open',
    '/proj/main.tex',
    'bye',
  ])
  assert.ok(!events.some(e => e.event === 'closed'))
  await manager.close()
})

test('engine recoveries count as engine starts: an exhausted start budget ends the session', async () => {
  // one token for the creation of the session, one for the first recovery
  const { manager, docker, events } = await started(mockDocker(), {
    startsPerMinute: 2,
    globalStartsPerMinute: 0,
  })
  docker.engineStream.emit('end')
  await settle(60)
  assert.equal(docker.calls.volumes.length, 2, 'the first recovery restarted')
  assert.ok(!events.some(e => e.event === 'closed'))
  docker.engineStream.emit('end')
  await settle(60)
  assert.equal(docker.calls.volumes.length, 2, 'no engine was started again')
  assert.deepEqual(
    events.slice(-2).map(e => e.event),
    ['error', 'closed']
  )
  await manager.close()
})

test('repeated engine exits end the session with error and closed', async () => {
  const { manager, docker, events } = await started()
  for (let i = 0; i < 4; i++) {
    docker.engineStream.emit('end')
    await settle(60)
  }
  assert.deepEqual(
    events.slice(-2).map(e => e.event),
    ['error', 'closed']
  )
  await manager.close()
})

test('a fork failure on engine stderr restarts the engine', async () => {
  const { manager, docker, events } = await started()
  const before = events.length
  docker.engineStderr.write(
    'exec_xelatex vfork: Resource temporarily unavailable\n'
  )
  await settle(60)
  assert.equal(docker.calls.volumes.length, 2)
  assert.deepEqual(
    events
      .slice(before)
      .map(e => e.event)
      .slice(0, 3),
    ['invalidated', 'ready', 'state']
  )
  // the new engine works
  const page = await manager.getPage(ids, { page: 0, w: 600 })
  assert.equal(page.mime, 'image/svg+xml')
  await manager.close()
})

test('an engine near its pid limit is recycled after edits; a low pid count is left alone', async () => {
  const docker = mockDocker()
  const session = new LivePreviewSession({
    ids,
    getClient: async () => docker,
    image: 'mock',
    timeoutMs: 500,
  })
  await session.putFiles(files(), 'main.tex')
  docker.pids = 7000
  await session._probePids() // no edits since start: not probed
  assert.equal(docker.calls.volumes.length, 1)
  session.editedSincePidsProbe = true
  docker.pids = 100
  await session._probePids()
  await settle(40)
  assert.equal(docker.calls.volumes.length, 1)
  session.editedSincePidsProbe = true
  docker.pids = 7000 // 75% of 8192 is 6144
  await session._probePids()
  await settle(60)
  assert.equal(docker.calls.volumes.length, 2)
  assert.equal(session.started, true)
  await session.dispose()
})

test('engine limits: defaults, env overrides, cpu fields omitted when disabled', async () => {
  const d = engineResources({})
  assert.deepEqual(d, {
    pidsLimit: 8192,
    memoryBytes: 1024 ** 3,
    cpus: 4,
    cpuShares: 2048,
    cpuFallback: true,
  })
  assert.deepEqual(resourceHostConfig(d), {
    Memory: 1024 ** 3,
    MemorySwap: 1024 ** 3,
    PidsLimit: 8192,
    NanoCpus: 4e9,
    CpuShares: 2048,
  })
  const e = engineResources({
    OVERLEAF_TEXPRESSO_PIDS_LIMIT: '0',
    OVERLEAF_TEXPRESSO_MEMORY_MB: '2048',
    OVERLEAF_TEXPRESSO_CPUS: '0',
    OVERLEAF_TEXPRESSO_CPU_SHARES: '0',
  })
  assert.deepEqual(resourceHostConfig(e), {
    Memory: 2 * 1024 ** 3,
    MemorySwap: 2 * 1024 ** 3,
    PidsLimit: -1,
  })
  assert.equal(engineResources({ OVERLEAF_TEXPRESSO_CPUS: 'abc' }).cpus, 4)
  const { manager, docker } = await started()
  const hc = docker.calls.options.HostConfig
  assert.equal(hc.PidsLimit, 8192)
  assert.equal(hc.NanoCpus, 4e9)
  assert.equal(hc.CpuShares, 2048)
  await manager.close()
})

test('a runtime that rejects CPU limits gets engines without them (once, then remembered)', async () => {
  _resetCpuFallbackForTests()
  const docker = mockDocker()
  docker.rejectCpu = true
  const warnings = []
  const warn = console.warn
  console.warn = m => warnings.push(String(m))
  try {
    const { manager } = await started(docker)
    assert.equal(docker.calls.options.HostConfig.NanoCpus, undefined)
    assert.equal(docker.calls.options.HostConfig.CpuShares, undefined)
    assert.equal(docker.calls.options.HostConfig.PidsLimit, 8192)
    assert.equal(warnings.filter(m => /rejected CPU limits/.test(m)).length, 1)
    await manager.close()
  } finally {
    console.warn = warn
    _resetCpuFallbackForTests()
  }
})

test('tar builder produces 512-byte aligned archive with directories', () => {
  const tar = buildTar([{ path: 'a/b/c.txt', content: Buffer.from('hi') }])
  assert.equal(tar.length % 512, 0)
  assert.equal(tar.subarray(0, 2).toString(), 'a/')
  assert.ok(tar.includes(Buffer.from('hi')))
})

test('an open event stream is not activity: idle sessions close with reason idle, commands keep them alive', async () => {
  const docker = mockDocker()
  const manager = make(docker, { idleMs: 1500, evictGraceMs: 0 })
  const events = []
  const unsubscribe = await manager.subscribe(ids, e => events.push(e))
  const put = await manager.putFiles(ids, { root: 'main.tex', files: files() })
  // real commands (a page request here) restart the idle clock even though the stream is open
  await new Promise(r => setTimeout(r, 1100))
  await manager.getPage(ids, {
    page: 0,
    rev: lastState(events).revision,
    w: 800,
  })
  await new Promise(r => setTimeout(r, 1100))
  assert.equal(
    events.some(e => e.event === 'closed'),
    false,
    'a command within idleMs keeps the session'
  )
  // ... but a subscribed, silent session expires
  await new Promise(r => setTimeout(r, 2600))
  const closed = events.filter(e => e.event === 'closed')
  assert.equal(closed.length, 1)
  assert.equal(closed[0].data.reason, 'idle')
  assert.equal(docker.calls.removed.length, 1, 'engine removed after idle')
  unsubscribe()
  unsubscribe() // idempotent
  // the client may reopen on demand: a new session (needs a PUT) starts cleanly
  await assert.rejects(
    manager.applyEdits(ids, {
      doc: 'main.tex',
      baseSeq: put.sequence,
      edits: [],
    }),
    e => e.status === 409
  )
  await manager.close()
})

const badSvg = Buffer.from(
  '<?xml version="1.0"?>\n<svg xmlns="http://www.w3.org/2000/svg"><g data-text="a&#x0016;b&#x0001;c&#x001b;d&#9;e&#x41;&#22;"><path d="M0 0"/></g>\u0003</svg>\n'
)

test('svg sanitizer drops illegal XML character references and raw controls', () => {
  assert.equal(svgLooksWellFormed(badSvg), false)
  const clean = sanitizeSvgXml(badSvg)
  assert.equal(svgLooksWellFormed(clean), true)
  assert.match(clean.toString(), /data-text="abcd&#9;e&#x41;"/)
  assert.equal(svgLooksWellFormed('<svg>&amp; &lt;</svg>'), true)
  assert.equal(svgLooksWellFormed('<svg>a & b</svg>'), false)
  assert.equal(svgLooksWellFormed('<svg><g></svg'), false)
  assert.equal(isSvgSafe(clean), true)
})

test('pages: invalid SVG from the engine is cleaned and served well-formed', async () => {
  const { manager, events } = await started(mockDocker({ body: badSvg }))
  const rev = lastState(events).revision
  const page = await manager.getPage(ids, { page: 0, rev, w: 1200 })
  assert.equal(page.mime, 'image/svg+xml')
  assert.equal(svgLooksWellFormed(page.bytes), true)
  await manager.close()
})

test('pages: an SVG that cannot be repaired falls back to PNG; format=png forces PNG', async () => {
  const broken = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><g>')
  const { manager, events } = await started(mockDocker({ body: broken }))
  const rev = lastState(events).revision
  assert.equal(
    (await manager.getPage(ids, { page: 0, rev, w: 1200 })).mime,
    'image/png'
  )
  await manager.close()
  const second = await started()
  const r2 = lastState(second.events).revision
  assert.equal(
    (await second.manager.getPage(ids, { page: 0, rev: r2, w: 1200 })).mime,
    'image/svg+xml'
  )
  assert.equal(
    (
      await second.manager.getPage(ids, {
        page: 0,
        rev: r2,
        w: 1200,
        format: 'png',
      })
    ).mime,
    'image/png'
  )
  await second.manager.close()
})

// ---------------------------------------------------------------- aux files

// names of the files inside an archive built by buildTar
function tarNames(tar) {
  const names = []
  for (let off = 0; off + 512 <= tar.length; ) {
    const name = tar
      .subarray(off, off + 100)
      .toString()
      .replace(/\0.*$/, '')
    if (!name) break
    const size = parseInt(
      tar
        .subarray(off + 124, off + 136)
        .toString()
        .replace(/\0.*$/, '')
        .trim() || '0',
      8
    )
    if (tar[off + 156] === 48 || tar[off + 156] === 0) names.push(name)
    off += 512 + Math.ceil(size / 512) * 512
  }
  return names.map(n => n.replace(/^\.?\/?/, ''))
}
const bbl = Buffer.from('\\begin{thebibliography}{1}\\end{thebibliography}')
const auxPayload = (extra = {}) => ({
  files: {
    bbl: bbl.toString('base64'),
    aux: Buffer.from('\\relax').toString('base64'),
    ...extra,
  },
})

test('engine start sends (rerun t) after resume', async () => {
  const { manager, docker } = await started()
  const names = docker.calls.engine.map(c => c[0])
  assert.ok(names.indexOf('rerun') > names.indexOf('resume'))
  assert.deepEqual(
    docker.calls.engine.find(c => c[0] === 'rerun'),
    ['rerun', true]
  )
  await manager.close()
})

test('an engine restarted with project aux files does not get (rerun t) (extra passes delay edit renders)', async () => {
  const { manager, docker } = await started()
  const before = docker.calls.engine.length
  await manager.refreshAux(ids, auxPayload())
  const names = docker.calls.engine.slice(before).map(c => c[0])
  assert.ok(names.includes('resume'), names.join())
  assert.ok(!names.includes('rerun'), names.join())
  await manager.close()
})

test('refreshAux restarts the engine with .bbl/.aux next to the root and announces invalidated then ready', async () => {
  const { manager, docker, events } = await started()
  const before = events.length
  const r = await manager.refreshAux(ids, auxPayload())
  assert.equal(r.restarted, true)
  assert.ok(Number.isSafeInteger(r.sequence))
  assert.equal(docker.calls.volumes.length, 2)
  assert.equal(docker.calls.removedVolumes.length, 1)
  const names = tarNames(docker.calls.archives.at(-1).tar)
  assert.ok(
    names.includes('main.bbl') && names.includes('main.aux'),
    names.join()
  )
  assert.ok(names.includes('main.tex') && names.includes('img/a.png'))
  const sequence = events.slice(before).map(e => e.event)
  assert.deepEqual(sequence.slice(0, 3), ['invalidated', 'ready', 'state'])
  // the new engine got the project docs again
  assert.deepEqual(docker.calls.engine.filter(c => c[0] === 'open').at(-1), [
    'open',
    '/proj/main.tex',
    'hello',
  ])
  await manager.close()
})

test('refreshAux with unchanged aux does no engine work', async () => {
  const { manager, docker } = await started()
  await manager.refreshAux(ids, auxPayload())
  const volumes = docker.calls.volumes.length
  const sent = docker.calls.engine.length
  const again = await manager.refreshAux(ids, auxPayload())
  assert.deepEqual(noInc(again), { restarted: false })
  assert.equal(docker.calls.volumes.length, volumes)
  assert.equal(docker.calls.engine.length, sent)
  const changed = await manager.refreshAux(
    ids,
    auxPayload({ aux: Buffer.from('\\relax x').toString('base64') })
  )
  assert.equal(changed.restarted, true)
  await manager.close()
})

test('aux survives later restarts and keeps unsaved edits; root change with another stem drops it', async () => {
  const { manager, docker, put } = await started()
  await manager.refreshAux(ids, auxPayload())
  const edit = { from: [0, 0], to: [0, 5], text: 'bye' }
  const seq = (
    await manager.putFiles(ids, { root: 'main.tex', files: files() })
  ).sequence
  await manager.applyEdits(ids, {
    doc: 'main.tex',
    baseSeq: seq,
    edits: [edit],
  })
  // removing a binary forces a full restart: aux is written again, edited text reopened
  const r = await manager.putFiles(ids, {
    root: 'main.tex',
    files: [{ path: 'main.tex', kind: 'doc', content: Buffer.from('bye') }],
  })
  assert.equal(r.restarted, true)
  const names = tarNames(docker.calls.archives.at(-1).tar)
  assert.ok(
    names.includes('main.bbl') && names.includes('main.aux'),
    names.join()
  )
  // a pure aux restart replays edits typed since the last put
  const seq2 = r.sequence
  await manager.applyEdits(ids, {
    doc: 'main.tex',
    baseSeq: seq2,
    edits: [{ from: [0, 3], to: [0, 3], text: '!' }],
  })
  const again = await manager.refreshAux(
    ids,
    auxPayload({ aux: Buffer.from('other').toString('base64') })
  )
  assert.equal(again.restarted, true)
  assert.deepEqual(docker.calls.engine.filter(c => c[0] === 'open').at(-1), [
    'open',
    '/proj/main.tex',
    'bye!',
  ])
  // root with a different stem: aux dropped
  const moved = await manager.putFiles(ids, {
    root: 'other.tex',
    files: [{ path: 'other.tex', kind: 'doc', content: Buffer.from('z') }],
  })
  assert.equal(moved.restarted, true)
  assert.deepEqual(tarNames(docker.calls.archives.at(-1).tar), ['other.tex'])
  void put
  await manager.close()
})

test('aux names follow a root in a subdirectory and a project file of that name wins', async () => {
  const docker = mockDocker()
  const manager = make(docker)
  await manager.subscribe(ids, () => {})
  await manager.putFiles(ids, {
    root: 'sub/paper.tex',
    files: [
      { path: 'sub/paper.tex', kind: 'doc', content: Buffer.from('x') },
      { path: 'sub/paper.bbl', kind: 'binary', content: Buffer.from('mine') },
    ],
  })
  const r = await manager.refreshAux(ids, auxPayload())
  // the .bbl is a project file, only the .aux is new
  assert.equal(r.restarted, true)
  const tar = docker.calls.archives.at(-1).tar
  const names = tarNames(tar)
  assert.ok(names.includes('sub/paper.aux'), names.join())
  assert.equal(names.filter(n => n === 'sub/paper.bbl').length, 1)
  assert.ok(tar.includes(Buffer.from('mine')) && !tar.includes(bbl))
  // only a shadowed file offered: nothing effective changed
  const none = await manager.refreshAux(ids, {
    files: { bbl: bbl.toString('base64') },
  })
  assert.equal(none.restarted, true) // aux file removed
  const same = await manager.refreshAux(ids, {
    files: { bbl: Buffer.from('zzz').toString('base64') },
  })
  assert.deepEqual(noInc(same), { restarted: false })
  await manager.close()
})

test('refreshAux errors: no session is 410, bad payload 400, not started 409', async () => {
  const manager = make(mockDocker())
  await assert.rejects(
    manager.refreshAux(ids, auxPayload()),
    e => e.status === 410
  )
  await manager.subscribe(ids, () => {})
  await manager.putFiles(ids, { root: 'main.tex', files: files() })
  await assert.rejects(manager.refreshAux(ids, {}), e => e.status === 400)
  await assert.rejects(
    manager.refreshAux(ids, { files: { bbl: 12 } }),
    e => e.status === 400
  )
  await manager.close()
})

// ------------------------------------------------------ edit prewarming and lazy discovery

const sleepMs = ms => new Promise(r => setTimeout(r, ms))
const verbs = (docker, name) => docker.calls.engine.filter(c => c[0] === name)

async function startedWith(doc, docker = mockDocker(), extra) {
  const manager = make(docker, extra)
  const events = []
  await manager.subscribe(ids, e => events.push(e))
  const put = await manager.putFiles(ids, {
    root: 'main.tex',
    files: [
      { path: 'main.tex', kind: 'doc', content: Buffer.from(doc) },
      { path: 'img/a.png', kind: 'binary', content: png },
    ],
  })
  return { manager, docker, events, put }
}

test('utf8OffsetOf: UTF-16 columns to UTF-8 bytes, clamped like applyRange', () => {
  const text = 'aé\n😀b\nlast'
  assert.equal(utf8OffsetOf(text, 0, 0), 0)
  assert.equal(utf8OffsetOf(text, 0, 2), 3) // é is 2 bytes
  assert.equal(utf8OffsetOf(text, 1, 0), 4)
  assert.equal(utf8OffsetOf(text, 1, 2), 8) // 😀 is 2 UTF-16 units, 4 bytes
  assert.equal(utf8OffsetOf(text, 1, 99), 9) // clamps to the end of the line
  assert.equal(utf8OffsetOf(text, 9, 0), Buffer.byteLength(text))
})

test('prepare: sends preview-prepare with the absolute path, UTF-8 offset, revision and sequence', async () => {
  const { manager, docker, events, put } =
    await startedWith('é\n😀 hello world')
  const state = lastState(events)
  const r = await manager.prepare(ids, {
    doc: 'main.tex',
    line: 1,
    column: 3,
    baseSeq: put.sequence,
  })
  assert.deepEqual(noInc(r), { status: 'ready', offset: 8 })
  const cmd = verbs(docker, 'preview-prepare')
  assert.equal(cmd.length, 1)
  assert.deepEqual(cmd[0].slice(2), [
    '/proj/main.tex',
    8,
    state.revision,
    state.sequence,
  ])
  assert.ok(Number.isSafeInteger(cmd[0][1]) && cmd[0][1] > 0)
  await manager.close()
})

test('synctex: inverse renders the page first when the engine has no SyncTeX data for it', async () => {
  const { manager, docker, events, put } = await startedWith(
    `hello world${'x'.repeat(300)}\ny`
  )
  docker.strictSynctex = true
  const rev = lastState(events).revision
  const renders = () => verbs(docker, 'preview-render').length
  // the page was shown before (preview-auto), so the engine has its data: no extra render
  await manager.getPage(ids, { page: 0, rev, w: 800 })
  const before = renders()
  assert.deepEqual(
    noInc(await manager.inverse(ids, { rev, page: 0, x: 100, y: 100 })),
    { file: 'main.tex', line: 7, generation: 1 }
  )
  assert.equal(renders(), before)
  // a preview-prepare (even a skipped one) may rewind the engine: the next inverse search typesets the page again
  docker.prepareStatus = 'skipped'
  await manager.prepare(ids, {
    doc: 'main.tex',
    line: 1,
    column: 0,
    baseSeq: put.sequence,
  })
  assert.equal(docker.typeset.size, 0)
  assert.deepEqual(
    noInc(await manager.inverse(ids, { rev, page: 0, x: 100, y: 100 })),
    { file: 'main.tex', line: 7, generation: 1 }
  )
  assert.equal(renders(), before + 1)
  // restored now: no further render per inverse search
  await manager.inverse(ids, { rev, page: 0, x: 100, y: 100 })
  assert.equal(renders(), before + 1)
  // a page nobody rendered since the rewind is restored on its own
  await manager.inverse(ids, { rev, page: 1, x: 100, y: 100 })
  assert.equal(renders(), before + 2)
  await manager.close()
})

test('prepare: same 64-byte bucket is cached, another bucket and a new sequence are not', async () => {
  const long = `${'x'.repeat(300)}\n${'y'.repeat(300)}`
  const { manager, docker, put } = await startedWith(long)
  const prep = (line, column) =>
    manager.prepare(ids, { doc: 'main.tex', line, column })
  assert.equal((await prep(0, 70)).status, 'ready')
  assert.equal((await prep(0, 100)).status, 'cached') // bucket 1 again
  assert.equal(verbs(docker, 'preview-prepare').length, 1)
  assert.equal((await prep(0, 200)).status, 'ready')
  assert.equal(verbs(docker, 'preview-prepare').length, 2)
  const e = await manager.applyEdits(ids, {
    doc: 'main.tex',
    baseSeq: put.sequence,
    edits: [{ from: [1, 0], to: [1, 0], text: 'z' }],
  })
  await sleepMs(10)
  assert.equal(
    (
      await manager.prepare(ids, {
        doc: 'main.tex',
        line: 0,
        column: 70,
        baseSeq: e.sequence,
      })
    ).status,
    'ready'
  )
  assert.equal(verbs(docker, 'preview-prepare').length, 3)
  // the edited text (tracked by the session) is what offsets are computed on
  assert.equal((await prep(1, 1)).offset, 301 + 1)
  await manager.close()
})

test('prepare: skipped statuses of the engine are reported and not cached', async () => {
  const docker = mockDocker()
  docker.prepareStatus = 'skipped'
  const { manager } = await startedWith('hello world', docker)
  assert.equal(
    (await manager.prepare(ids, { doc: 'main.tex', line: 0, column: 3 }))
      .status,
    'skipped'
  )
  docker.prepareStatus = 'ready'
  assert.equal(
    (await manager.prepare(ids, { doc: 'main.tex', line: 0, column: 3 }))
      .status,
    'ready'
  )
  await manager.close()
})

test('prepare: stale baseSeq, bad input, unknown doc and rate limit', async () => {
  const { manager, docker, put } = await startedWith('hello')
  assert.equal(
    (
      await manager.prepare(ids, {
        doc: 'main.tex',
        line: 0,
        column: 1,
        baseSeq: put.sequence + 3,
      })
    ).status,
    'stale'
  )
  await assert.rejects(
    manager.prepare(ids, { doc: 'main.tex', line: -1, column: 1 }),
    e => e.status === 400
  )
  await assert.rejects(
    manager.prepare(ids, { doc: '../x', line: 0, column: 1 }),
    e => e.status === 400
  )
  await assert.rejects(
    manager.prepare(ids, { doc: 'nope.tex', line: 0, column: 1 }),
    e => e.status === 404
  )
  assert.equal(verbs(docker, 'preview-prepare').length, 0)
  let limited = 0
  for (let i = 0; i < 40; i++)
    if (
      (await manager.prepare(ids, { doc: 'main.tex', line: 0, column: i % 5 }))
        .status === 'rate-limited'
    )
      limited++
  assert.ok(limited > 0, 'bucket of 20 refilled at 5/s')
  await manager.close()
})

test('prepare waits for a pending page request and is cancelled by foreground work', async () => {
  const docker = mockDocker({ hold: new Set([1]) })
  const { manager, events } = await startedWith('hello world', docker)
  const rev = lastState(events).revision
  // 1. a page request is outstanding: busy, nothing sent
  const slow = manager.getPage(ids, { page: 1, rev, w: 800 })
  slow.catch(() => {})
  await sleepMs(20)
  assert.equal(
    (await manager.prepare(ids, { doc: 'main.tex', line: 0, column: 2 }))
      .status,
    'busy'
  )
  assert.equal(verbs(docker, 'preview-prepare').length, 0)
  await manager.getPage(ids, { page: 0, rev, w: 800 })
  await assert.rejects(slow)
  // 2. an outstanding preparation is cancelled before the next render command
  docker.prepareHold = true
  const pending = manager.prepare(ids, { doc: 'main.tex', line: 0, column: 4 })
  await sleepMs(20)
  assert.equal(verbs(docker, 'preview-prepare').length, 1)
  const before = docker.calls.engine.length
  const page = manager.getPage(ids, { page: 0, rev, w: 801 })
  assert.equal((await pending).status, 'cancelled')
  await page
  const sent = docker.calls.engine.slice(before).map(c => c[0])
  assert.ok(
    sent.indexOf('preview-prepare-cancel') >= 0 &&
      sent.indexOf('preview-prepare-cancel') <
        sent.findIndex(
          v => v.startsWith('preview-auto') || v === 'preview-render'
        )
  )
  assert.equal(
    verbs(docker, 'preview-prepare-cancel')[0][1],
    verbs(docker, 'preview-prepare')[0][1]
  )
  await manager.close()
})

test('prepare is cancelled by an edit, and not sent while edits are queued', async () => {
  const docker = mockDocker()
  const { manager, put } = await startedWith('hello world', docker)
  docker.prepareHold = true
  const pending = manager.prepare(ids, { doc: 'main.tex', line: 0, column: 4 })
  await sleepMs(20)
  const edit = manager.applyEdits(ids, {
    doc: 'main.tex',
    baseSeq: put.sequence,
    edits: [{ from: [0, 0], to: [0, 0], text: 'x' }],
  })
  assert.equal((await pending).status, 'cancelled')
  // an edit is queued but not yet applied: busy
  docker.prepareHold = false
  assert.equal(
    (await manager.prepare(ids, { doc: 'main.tex', line: 0, column: 6 }))
      .status,
    'busy'
  )
  await edit
  const order = docker.calls.engine.map(c => c[0])
  assert.ok(
    order.lastIndexOf('preview-prepare-cancel') <
      order.lastIndexOf('change-range')
  )
  await manager.close()
})

test('prepare: watchdog cancels an engine that never answers', async () => {
  const docker = mockDocker()
  const session = new LivePreviewSession({
    ids,
    getClient: async () => docker,
    image: 'mock',
    timeoutMs: 500,
  })
  await session.putFiles(
    [{ path: 'main.tex', kind: 'doc', content: Buffer.from('hello') }],
    'main.tex'
  )
  docker.prepareHold = true
  const original = globalThis.setTimeout
  // shorten only the 5 s watchdog
  globalThis.setTimeout = (fn, ms, ...rest) =>
    original(fn, ms === 5000 ? 30 : ms, ...rest)
  try {
    const r = await session.prepare({ doc: 'main.tex', line: 0, column: 2 })
    assert.equal(r.status, 'timeout')
  } finally {
    globalThis.setTimeout = original
  }
  assert.equal(verbs(docker, 'preview-prepare-cancel').length, 1)
  assert.equal(session.preparing, null)
  assert.equal(session.requests.size, 0)
  await session.dispose()
})

test('page count discovery is lazy: not after every page or edit, only on request or after typing stops', async () => {
  const { manager, docker, events, put } = await started()
  const probes = () =>
    docker.calls.engine.filter(c => c[0] === 'preview-render' && c[3] === 32)
      .length
  let rev = lastState(events).revision
  await manager.getPage(ids, { page: 0, rev, w: 800 })
  await sleepMs(300)
  assert.equal(probes(), 0, 'no probe without discover')
  assert.equal(lastState(events).complete, false)
  // edits and page fetches in a burst: still nothing
  let seq = put.sequence
  for (let i = 0; i < 3; i++) {
    seq = (
      await manager.applyEdits(ids, {
        doc: 'main.tex',
        baseSeq: seq,
        edits: [{ from: [0, 0], to: [0, 0], text: 'x' }],
      })
    ).sequence
    await sleepMs(10)
    rev = lastState(events).revision
    await manager.getPage(ids, { page: 0, rev, w: 800 })
  }
  await sleepMs(300)
  assert.equal(probes(), 0)
  // explicit request (first load, near the end of the document)
  await manager.getPage(ids, {
    page: 0,
    rev: lastState(events).revision,
    w: 800,
    discover: true,
  })
  await sleepMs(400)
  assert.ok(probes() > 0)
  assert.equal(lastState(events).complete, true)
  assert.equal(lastState(events).pageCount, 3)
  // the same burst, once typing stops
  const before = probes()
  seq = (
    await manager.applyEdits(ids, {
      doc: 'main.tex',
      baseSeq: seq,
      edits: [{ from: [0, 0], to: [0, 0], text: 'y' }],
    })
  ).sequence
  await manager.getPage(ids, { page: 0, rev: undefined, w: 800 })
  await sleepMs(400)
  assert.equal(probes(), before, 'not 400 ms after the edit')
  await sleepMs(1400)
  assert.ok(probes() > before, 'idle discovery after the quiet period')
  assert.equal(lastState(events).complete, true)
  await manager.close()
})

test('pages: unchanged content is answered without a body when the client sends its etag', async () => {
  const { manager, events, put } = await started()
  const rev = lastState(events).revision
  const first = await manager.getPage(ids, { page: 0, rev, w: 800 })
  assert.match(first.etag, /^[A-Za-z0-9_-]{22}$/)
  assert.ok(first.bytes.length > 0 && !first.unchanged)
  await manager.applyEdits(ids, {
    doc: 'main.tex',
    baseSeq: put.sequence,
    edits: [{ from: [0, 0], to: [0, 0], text: 'x' }],
  })
  await sleepMs(10)
  const again = await manager.getPage(ids, {
    page: 0,
    w: 800,
    have: first.etag,
  })
  assert.equal(again.unchanged, true)
  assert.equal(again.bytes.length, 0)
  assert.equal(again.etag, first.etag)
  assert.equal(again.revision, first.revision + 1)
  assert.deepEqual(again.bounds, first.bounds)
  const other = await manager.getPage(ids, {
    page: 0,
    w: 800,
    have: 'AAAAAAAAAAAAAAAAAAAAAA',
  })
  assert.ok(!other.unchanged && other.bytes.length > 0)
  assert.notEqual(
    pageEtag({
      bytes: Buffer.from('a'),
      bounds: [0, 0, 1, 1],
      links: [],
      mime: 'image/png',
    }),
    pageEtag({
      bytes: Buffer.from('a'),
      bounds: [0, 0, 1, 1],
      links: [{ bounds: [0, 0, 1, 1], uri: 'https://a' }],
      mime: 'image/png',
    })
  )
  await manager.close()
})

// ------------------------------------------------------ edit limits and stale PUTs

const text = (docker, path = '/proj/main.tex') =>
  docker.calls.engine.filter(c => c[0] === 'open' && c[1] === path).at(-1)?.[2]
const changes = docker => verbs(docker, 'change-range')
const ins = (line, col, t) => ({ from: [line, col], to: [line, col], text: t })
async function withLimits(overrides, fn) {
  const saved = Object.fromEntries(
    Object.keys(overrides).map(k => [k, LIMITS[k]])
  )
  Object.assign(LIMITS, overrides)
  try {
    await fn()
  } finally {
    Object.assign(LIMITS, saved)
  }
}

test('edits: cumulative growth is rejected at the file limit, before any engine write', async () => {
  await withLimits({ fileBytes: 1000 }, async () => {
    const { manager, docker, put } = await started()
    let seq = put.sequence
    seq = (
      await manager.applyEdits(ids, {
        doc: 'main.tex',
        baseSeq: seq,
        edits: [ins(0, 5, 'a'.repeat(600))],
      })
    ).sequence
    const sent = changes(docker).length
    await assert.rejects(
      manager.applyEdits(ids, {
        doc: 'main.tex',
        baseSeq: seq,
        edits: [ins(0, 0, 'b'.repeat(300)), ins(0, 0, 'c'.repeat(300))],
      }),
      e => e.status === 413 && e.code === 'file-too-large'
    )
    assert.equal(changes(docker).length, sent, 'no partial write')
    // the rejected batch changed nothing: the same sequence still works and shrinking is fine
    const r = await manager.applyEdits(ids, {
      doc: 'main.tex',
      baseSeq: seq,
      edits: [
        { from: [0, 0], to: [0, 500], text: '' },
        ins(0, 0, 'z'.repeat(800)),
      ],
    })
    assert.equal(r.sequence, seq + 1)
    await manager.close()
  })
})

test('edits: the project total counts edits made in other docs', async () => {
  const docker = mockDocker()
  const manager = make(docker)
  await manager.subscribe(ids, () => {})
  const list = [
    { path: 'main.tex', kind: 'doc', content: Buffer.from('m') },
    { path: 'b.tex', kind: 'doc', content: Buffer.from('b') },
  ]
  const put = await manager.putFiles(ids, { root: 'main.tex', files: list })
  await withLimits({ totalBytes: 100 }, async () => {
    let seq = (
      await manager.applyEdits(ids, {
        doc: 'main.tex',
        baseSeq: put.sequence,
        edits: [ins(0, 1, 'x'.repeat(60))],
      })
    ).sequence
    await assert.rejects(
      manager.applyEdits(ids, {
        doc: 'b.tex',
        baseSeq: seq,
        edits: [ins(0, 1, 'y'.repeat(60))],
      }),
      e => e.status === 413 && e.code === 'project-too-large'
    )
    seq = (
      await manager.applyEdits(ids, {
        doc: 'b.tex',
        baseSeq: seq,
        edits: [ins(0, 1, 'y'.repeat(30))],
      })
    ).sequence
    assert.ok(seq)
  })
  await manager.close()
})

test('edits: out-of-bounds positions are rejected, never clamped; nothing is written for a bad batch', async () => {
  const { manager, docker, put } = await startedWith('ab\ncd')
  const seq = put.sequence
  const bad = [
    [ins(2, 0, 'x')], // no line 2
    [ins(0, 3, 'x')], // line 0 has 2 columns
    [{ from: [0, 0], to: [1, 3], text: '' }],
    [ins(0, 0, 'ok'), ins(5, 0, 'x')], // the first is fine, the second is not
  ]
  for (const edits of bad)
    await assert.rejects(
      manager.applyEdits(ids, { doc: 'main.tex', baseSeq: seq, edits }),
      e => e.status === 400 && e.code === 'bad-position'
    )
  assert.equal(changes(docker).length, 0)
  // sequential semantics: a newline typed first makes line 1 (new) addressable by the next edit
  const r = await manager.applyEdits(ids, {
    doc: 'main.tex',
    baseSeq: seq,
    edits: [
      ins(0, 2, '\nX'),
      ins(1, 1, 'Y'),
      { from: [1, 0], to: [2, 1], text: '' },
    ],
  })
  assert.equal(r.sequence, seq + 1)
  assert.equal(changes(docker).length, 3)
  await manager.close()
})

test('edits: batch text, work and queued bytes are bounded', async () => {
  await withLimits({ batchTextBytes: 100 }, async () => {
    const { manager, docker, put } = await started()
    await assert.rejects(
      manager.applyEdits(ids, {
        doc: 'main.tex',
        baseSeq: put.sequence,
        edits: [ins(0, 0, 'a'.repeat(60)), ins(0, 0, 'b'.repeat(60))],
      }),
      e => e.status === 413
    )
    assert.equal(changes(docker).length, 0)
    await manager.close()
  })
  await withLimits({ batchWork: 500 }, async () => {
    const { manager, docker, put } = await started()
    const edits = Array.from({ length: 20 }, () => ins(0, 0, 'a'.repeat(40)))
    await assert.rejects(
      manager.applyEdits(ids, {
        doc: 'main.tex',
        baseSeq: put.sequence,
        edits,
      }),
      e => e.status === 413 && e.code === 'edits-too-expensive'
    )
    assert.equal(changes(docker).length, 0)
    await manager.close()
  })
  await withLimits({ queuedEditBytes: 100 }, async () => {
    const { manager, put } = await started()
    const first = manager.applyEdits(ids, {
      doc: 'main.tex',
      baseSeq: put.sequence,
      edits: [ins(0, 0, 'a'.repeat(80))],
    })
    await assert.rejects(
      manager.applyEdits(ids, {
        doc: 'main.tex',
        baseSeq: put.sequence,
        edits: [ins(0, 0, 'b'.repeat(80))],
      }),
      e => e.status === 429
    )
    await first
    await manager.close()
  })
})

test('edits: a 1000 edit batch on a large document is not quadratic', async () => {
  const big = Array.from({ length: 200_000 }, (_, i) => `line ${i}`).join('\n')
  const { manager, docker, put } = await startedWith(big)
  const edits = Array.from({ length: 1000 }, (_, i) =>
    ins(199_999 - (i % 50), 0, 'x')
  )
  const t = performance.now()
  await manager.applyEdits(ids, {
    doc: 'main.tex',
    baseSeq: put.sequence,
    edits,
  })
  assert.ok(performance.now() - t < 1500, `took ${performance.now() - t} ms`)
  assert.equal(changes(docker).length, 1000)
  await manager.close()
})

test('a delayed PUT of the original content does not roll back accepted edits, even across a restart', async () => {
  const { manager, docker, put } = await startedWith('A')
  await manager.applyEdits(ids, {
    doc: 'main.tex',
    baseSeq: put.sequence,
    edits: [ins(0, 1, 'B')],
  })
  const opens = verbs(docker, 'open').length
  // the PUT collected before the edit arrives after it
  const stale = await manager.putFiles(ids, {
    root: 'main.tex',
    files: [
      { path: 'main.tex', kind: 'doc', content: Buffer.from('A') },
      { path: 'img/a.png', kind: 'binary', content: png },
    ],
  })
  assert.equal(stale.restarted, false)
  assert.equal(
    verbs(docker, 'open').length,
    opens,
    'engine VFS keeps AB: no second open'
  )
  await manager.applyEdits(ids, {
    doc: 'main.tex',
    baseSeq: stale.sequence,
    edits: [ins(0, 2, 'C')],
  })
  // a real restart (aux) must start from the edited text
  await manager.refreshAux(ids, auxPayload())
  assert.equal(text(docker), 'ABC')
  // content the editor really has now (differs from both) wins and is opened
  await manager.putFiles(ids, {
    root: 'main.tex',
    files: [
      { path: 'main.tex', kind: 'doc', content: Buffer.from('Z') },
      { path: 'img/a.png', kind: 'binary', content: png },
    ],
  })
  assert.deepEqual(verbs(docker, 'open').at(-1), [
    'open',
    '/proj/main.tex',
    'Z',
  ])
  await manager.refreshAux(
    ids,
    auxPayload({ aux: Buffer.from('other').toString('base64') })
  )
  assert.equal(text(docker), 'Z')
  await manager.close()
})

test('a PUT equal to the edited content, and a stale PUT with a root change, keep the edits', async () => {
  const { manager, docker, put } = await startedWith('A')
  await manager.applyEdits(ids, {
    doc: 'main.tex',
    baseSeq: put.sequence,
    edits: [ins(0, 1, 'B')],
  })
  const opens = verbs(docker, 'open').length
  const same = await manager.putFiles(ids, {
    root: 'main.tex',
    files: [
      { path: 'main.tex', kind: 'doc', content: Buffer.from('AB') },
      { path: 'img/a.png', kind: 'binary', content: png },
    ],
  })
  assert.equal(verbs(docker, 'open').length, opens)
  assert.equal(same.restarted, false)
  await manager.applyEdits(ids, {
    doc: 'main.tex',
    baseSeq: same.sequence,
    edits: [ins(0, 2, 'C')],
  })
  // stale PUT (original AB predates ABC) that also removes the binary: restart, with ABC
  await manager.putFiles(ids, {
    root: 'main.tex',
    files: [{ path: 'main.tex', kind: 'doc', content: Buffer.from('AB') }],
  })
  assert.equal(text(docker), 'ABC')
  await manager.close()
})

test('generation: starts at 1, is in every event and bumps on each restart; page/inverse/forward carry it', async () => {
  const { manager, docker, events } = await started()
  assert.ok(
    events.every(e => e.data.generation === 1),
    JSON.stringify(events)
  )
  const rev = lastState(events).revision
  const page = await manager.getPage(ids, { page: 0, rev, w: 800, gen: 1 })
  assert.equal(page.generation, 1)
  assert.equal(
    (await manager.getPageMeta(ids, { page: 0, rev, gen: 1 })).generation,
    1
  )
  assert.equal(
    (await manager.inverse(ids, { rev, page: 0, x: 100, y: 100, gen: 1 }))
      .generation,
    1
  )
  assert.equal(
    (await manager.forward(ids, { file: 'main.tex', line: 3, gen: 1 }))
      .generation,
    1
  )
  const before = events.length
  await manager.refreshAux(ids, auxPayload()) // aux restart
  let fresh = events.slice(before)
  assert.deepEqual(fresh.map(e => e.event).slice(0, 3), [
    'invalidated',
    'ready',
    'state',
  ])
  assert.ok(
    fresh.every(e => e.data.generation === 2),
    'the invalidation already carries the new generation'
  )
  assert.equal(fresh.find(e => e.event === 'ready').data.generation, 2)
  // an older generation is refused with the current one, whatever the revision
  for (const call of [
    () => manager.getPage(ids, { page: 0, w: 800, gen: 1 }),
    () => manager.getPageMeta(ids, { page: 0, gen: 1 }),
    () => manager.inverse(ids, { page: 0, x: 100, y: 100, gen: 1 }),
    () => manager.forward(ids, { file: 'main.tex', line: 3, gen: 1 }),
  ])
    await assert.rejects(
      call(),
      e => e.status === 409 && e.code === 'stale' && e.extra.generation === 2
    )
  assert.equal(
    (await manager.getPage(ids, { page: 0, w: 800, gen: 2 })).generation,
    2
  )
  assert.equal(
    (await manager.getPage(ids, { page: 0, w: 800 })).generation,
    2,
    'gen is optional'
  )
  await assert.rejects(
    manager.getPage(ids, { page: 0, w: 800, gen: 'x' }),
    e => e.status === 400
  )
  // crash recovery bumps it, too
  const mark = events.length
  docker.engineStream.emit('end')
  await settle(80)
  assert.ok(
    events.slice(mark).some(e => e.event === 'ready' && e.data.generation === 3)
  )
  assert.equal(lastState(events).generation, 3)
  // a late subscriber is replayed the generation
  const late = []
  await manager.subscribe({ ...ids }, e => late.push(e))
  assert.ok(
    late.every(e => e.data.generation === 3),
    JSON.stringify(late)
  )
  const closed = []
  const unsub = await manager.subscribe(ids, e => closed.push(e))
  void unsub
  await manager.close()
  assert.ok(closed.some(e => e.event === 'closed' && e.data.generation === 3))
})

test('generation: a restart while an image is on its way never serves it', async () => {
  const docker = mockDocker({ hold: new Set([0]) })
  const { manager, events } = await started(docker)
  const rev = lastState(events).revision
  const pending = manager.getPage(ids, { page: 0, rev, w: 800, gen: 1 })
  await settle(20)
  const restart = manager.refreshAux(ids, auxPayload())
  await assert.rejects(pending, e => e.status === 409)
  await restart
  docker.hold.clear()
  await assert.rejects(
    manager.getPage(ids, { page: 0, rev, w: 800, gen: 1 }),
    e => e.code === 'stale' && e.extra.generation === 2
  )
  await manager.close()
})

test('pages: an engine that answers a PNG command with SVG, or the wrong revision, is never served', async () => {
  const docker = mockDocker()
  const { manager, events } = await started(docker)
  const rev = lastState(events).revision
  // format=png answered with SVG (valid SVG, but the wrong kind)
  docker.imageOverride = cmd =>
    cmd === 'preview-render' ? { mime: 'image/svg+xml', body: svg } : null
  await assert.rejects(
    manager.getPage(ids, { page: 0, rev, w: 800, format: 'png' }),
    e => e.status === 502 && e.code === 'bad-image'
  )
  // unsafe SVG from preview-auto, then the PNG fallback answers SVG again
  docker.imageOverride = cmd => ({
    mime: 'image/svg+xml',
    body: Buffer.from(
      '<svg xmlns="http://www.w3.org/2000/svg"><script>1</script></svg>'
    ),
  })
  await assert.rejects(
    manager.getPage(ids, { page: 0, rev, w: 800 }),
    e => e.status === 502 && e.code === 'bad-image'
  )
  // PNG without signature
  docker.imageOverride = () => ({
    mime: 'image/png',
    body: Buffer.from('not a png'),
  })
  await assert.rejects(
    manager.getPage(ids, { page: 0, rev, w: 800, format: 'png' }),
    e => e.code === 'bad-image'
  )
  // echoed revision / sequence / page do not match
  for (const header of [
    { revision: rev + 40 },
    { sequence: 999 },
    { page: 1 },
  ]) {
    docker.imageOverride = () => ({ header })
    await assert.rejects(
      manager.getPage(ids, { page: 0, rev, w: 800 }),
      e => e.code === 'bad-image',
      JSON.stringify(header)
    )
  }
  // none of them counts as rendered: the inverse search renders the page again
  docker.imageOverride = null
  const renders = verbs(docker, 'preview-render').length
  await manager.inverse(ids, { rev, page: 0, x: 100, y: 100 })
  assert.equal(verbs(docker, 'preview-render').length, renders + 1)
  // and a healthy engine still serves svg (sanitised) and png
  assert.equal(
    (await manager.getPage(ids, { page: 0, rev, w: 800 })).mime,
    'image/svg+xml'
  )
  await manager.close()
})

test('cpu fallback: only for unsupported-controller errors, per runtime, not sticky on transient ones', async () => {
  const warn = console.warn
  const warnings = []
  console.warn = m => warnings.push(String(m))
  try {
    _resetCpuFallbackForTests()
    const transient = mockDocker()
    transient.createFailures = 1
    const orig = transient.createContainer
    transient.createContainer = async o => {
      if (
        o.OpenStdin &&
        o.HostConfig.NanoCpus &&
        transient.createFailures-- > 0
      )
        throw new Error(
          'cgroup: failed to write cpu.max: resource busy (transient)'
        )
      return orig(o)
    }
    const a = make(transient)
    await a.subscribe(ids, () => {})
    await assert.rejects(
      a.putFiles(ids, { root: 'main.tex', files: files() }),
      /transient/
    )
    await a.close()
    // the next engine of the same runtime still gets its quota
    const b = make(transient)
    await b.subscribe(ids, () => {})
    await b.putFiles(ids, { root: 'main.tex', files: files() })
    assert.equal(transient.calls.options.HostConfig.NanoCpus, 4e9)
    assert.equal(warnings.filter(m => /CPU limits/.test(m)).length, 0)
    await b.close()
    // an unsupported controller on ANOTHER runtime does not leak into this one
    const unsupported = mockDocker()
    unsupported.rejectCpu = true
    const c = make(unsupported)
    await c.subscribe(ids, () => {})
    await c.putFiles(ids, { root: 'main.tex', files: files() })
    assert.equal(unsupported.calls.options.HostConfig.NanoCpus, undefined)
    assert.equal(warnings.filter(m => /rejected CPU limits/.test(m)).length, 1)
    await c.close()
    const d = make(transient)
    await d.subscribe(ids, () => {})
    await d.putFiles(ids, { root: 'main.tex', files: files() })
    assert.equal(transient.calls.options.HostConfig.NanoCpus, 4e9)
    await d.close()
    // opt-out: fail closed
    _resetCpuFallbackForTests()
    const strict = mockDocker()
    strict.rejectCpu = true
    process.env.OVERLEAF_TEXPRESSO_CPU_FALLBACK = '0'
    try {
      const e = make(strict)
      await e.subscribe(ids, () => {})
      await assert.rejects(
        e.putFiles(ids, { root: 'main.tex', files: files() }),
        /cpu controller/
      )
      await e.close()
    } finally {
      delete process.env.OVERLEAF_TEXPRESSO_CPU_FALLBACK
    }
  } finally {
    console.warn = warn
    _resetCpuFallbackForTests()
  }
})

test('cpu fallback: known unsupported messages match, generic cgroup errors do not', () => {
  for (const m of [
    'crun: the cpu controller is not available (cgroup)',
    'OCI runtime error: the requested cgroup controller `cpu` is not available',
    'Your kernel does not support CPU cfs period/quota or the cgroup is not mounted',
    'NanoCPUs can not be set, as your kernel does not support CPU CFS scheduler or the cgroup is not mounted',
  ])
    assert.equal(isCpuUnsupportedError(new Error(m)), true, m)
  for (const m of [
    'cgroup: resource busy',
    'cannot create cgroup: no space left',
    'cpu: timeout',
    'quota exceeded',
    'No such image',
  ])
    assert.equal(isCpuUnsupportedError(new Error(m)), false, m)
})

test('engine limits: empty and whitespace mean the default, invalid values are ignored, memory cannot be zero', () => {
  const logs = []
  const log = m => logs.push(m)
  const r = env => engineResources(env, log)
  assert.equal(r({ OVERLEAF_TEXPRESSO_MEMORY_MB: '' }).memoryBytes, 1024 ** 3)
  assert.equal(
    r({ OVERLEAF_TEXPRESSO_MEMORY_MB: '   ' }).memoryBytes,
    1024 ** 3
  )
  assert.equal(logs.length, 0, 'empty is not an error')
  for (const bad of ['0', '-5', 'abc', '1e3', '1.5', '0x10'])
    assert.equal(
      r({ OVERLEAF_TEXPRESSO_MEMORY_MB: bad }).memoryBytes,
      1024 ** 3,
      bad
    )
  assert.equal(logs.length, 6)
  assert.equal(
    r({ OVERLEAF_TEXPRESSO_MEMORY_MB: ' 512 ' }).memoryBytes,
    512 * 1024 ** 2
  )
  assert.equal(r({ OVERLEAF_TEXPRESSO_PIDS_LIMIT: '  ' }).pidsLimit, 8192)
  assert.equal(r({ OVERLEAF_TEXPRESSO_PIDS_LIMIT: '0' }).pidsLimit, 0) // documented: unlimited
  assert.equal(r({ OVERLEAF_TEXPRESSO_PIDS_LIMIT: '-1' }).pidsLimit, 8192)
  assert.equal(r({ OVERLEAF_TEXPRESSO_CPUS: '' }).cpus, 4)
  assert.equal(r({ OVERLEAF_TEXPRESSO_CPUS: '0.5' }).cpus, 0.5)
  assert.equal(r({ OVERLEAF_TEXPRESSO_CPUS: '0' }).cpus, 0)
  assert.equal(r({ OVERLEAF_TEXPRESSO_CPU_SHARES: ' ' }).cpuShares, 2048)
  assert.equal(r({ OVERLEAF_TEXPRESSO_CPU_SHARES: '0' }).cpuShares, 0)
  // a session never takes a zero memory override
  const s = new LivePreviewSession({
    ids,
    getClient: async () => ({}),
    image: 'x',
    memoryBytes: 0,
  })
  assert.equal(s.resources.memoryBytes, engineResources({}).memoryBytes)
})

test('dark theme survives engine restarts (aux and crash): replayed before the first pass', async () => {
  const docker = mockDocker()
  const { manager, events } = await started(docker)
  const rev = () => lastState(events).revision
  await manager.getPage(ids, { page: 0, rev: rev(), w: 800, dark: true })
  const themes = () => verbs(docker, 'theme').length
  assert.equal(themes(), 1)
  const firstBarrierAfter = from =>
    docker.calls.engine.slice(from).findIndex(c => c[0] === 'preview-barrier')
  for (const how of ['aux', 'crash']) {
    const from = docker.calls.engine.length
    if (how === 'aux')
      await manager.refreshAux(
        ids,
        auxPayload({ aux: Buffer.from(how).toString('base64') })
      )
    else {
      docker.engineStream.emit('end')
      await settle(80)
    }
    const after = docker.calls.engine.slice(from)
    const themeAt = after.findIndex(c => c[0] === 'theme')
    assert.ok(themeAt >= 0, `${how}: theme replayed`)
    assert.deepEqual(after[themeAt], [
      'theme',
      [0.11, 0.11, 0.12],
      [0.88, 0.88, 0.9],
    ])
    assert.ok(
      themeAt < firstBarrierAfter(from),
      `${how}: before the first barrier`
    )
    // the next dark request does not resend it
    const n = themes()
    await manager.getPage(ids, { page: 0, w: 800, dark: true })
    assert.equal(themes(), n)
  }
  // going back to light after a restart does send the light theme
  const n = themes()
  await manager.getPage(ids, { page: 0, w: 800, dark: false })
  assert.deepEqual(verbs(docker, 'theme').at(-1), [
    'theme',
    [1, 1, 1],
    [0, 0, 0],
  ])
  assert.equal(themes(), n + 1)
  // a light session restarts without any theme command
  const from = docker.calls.engine.length
  await manager.refreshAux(
    ids,
    auxPayload({ aux: Buffer.from('third').toString('base64') })
  )
  assert.ok(!docker.calls.engine.slice(from).some(c => c[0] === 'theme'))
  await manager.close()
})

// ------------------------------------------------------ incarnation and edit hashes

const snapshot = (main, { binary = true, extra = [] } = {}) => [
  { path: 'main.tex', kind: 'doc', content: Buffer.from(main) },
  ...(binary ? [{ path: 'img/a.png', kind: 'binary', content: png }] : []),
  ...extra,
]
const putSnap = (manager, main, admitted, opts) =>
  manager.putFiles(ids, {
    root: 'main.tex',
    files: snapshot(main, opts),
    ...admitted,
  })
const edit = (manager, base, t, at) =>
  manager.applyEdits(ids, {
    doc: 'main.tex',
    baseSeq: base,
    edits: [ins(0, at, t)],
  })

test('incarnation: fixed per session object, in every event and reply, distinct from the generation', async () => {
  const { manager, events, put } = await started()
  const inc = put.incarnation
  assert.match(inc, /^[0-9a-f-]{36}$/)
  assert.ok(
    events.every(e => e.data.incarnation === inc),
    JSON.stringify(events)
  )
  const rev = lastState(events).revision
  assert.equal(
    (await manager.getPage(ids, { page: 0, rev, w: 800 })).incarnation,
    inc
  )
  assert.equal(
    (await manager.getPageMeta(ids, { page: 0, rev })).incarnation,
    inc
  )
  assert.equal(
    (await manager.inverse(ids, { rev, page: 0, x: 100, y: 100 })).incarnation,
    inc
  )
  assert.equal(
    (await manager.forward(ids, { file: 'main.tex', line: 3 })).incarnation,
    inc
  )
  assert.equal(
    (await manager.prepare(ids, { doc: 'main.tex', line: 0, column: 1 }))
      .incarnation,
    inc
  )
  assert.equal((await edit(manager, put.sequence, 'x', 0)).incarnation, inc)
  const aux = await manager.refreshAux(ids, auxPayload())
  assert.equal(aux.incarnation, inc, 'a restart keeps the incarnation')
  assert.equal(lastState(events).generation, 2)
  assert.ok(events.slice(-3).every(e => e.data.incarnation === inc))
  await assert.rejects(
    manager.getPage(ids, { page: 0, w: 800, gen: 1 }),
    e => e.code === 'stale' && e.extra.incarnation === inc
  )
  assert.equal((await manager.admitFiles(ids)).incarnation, inc)
  assert.equal((await manager.checkSession(ids)).incarnation, inc)
  const late = []
  await manager.subscribe(ids, e => late.push(e))
  assert.ok(late.every(e => e.data.incarnation === inc))
  await manager.closeSession(ids)
  assert.equal(late.at(-1).data.incarnation, inc, 'closed carries it too')
  // a session recreated under the same ids is a different incarnation
  const second = await manager.putFiles(ids, {
    root: 'main.tex',
    files: snapshot('hello'),
  })
  assert.notEqual(second.incarnation, inc)
  await manager.close()
})

test('fnv1a32: vectors over UTF-16 code units, matching the client', () => {
  assert.equal(fnv1a32(''), '811c9dc5')
  assert.equal(fnv1a32('a'), 'e40c292c')
  assert.equal(fnv1a32('\\documentclass{article}'), '9a7217f6')
  assert.equal(fnv1a32('zażółć'), '3b59c0fa')
  assert.equal(fnv1a32('😀'), 'cb31c4b8') // two surrogate code units
  assert.equal(fnv1a32('é€😀\nb'), 'a15c4e25') // non-BMP and mixed text, as on the client
})

test('edit hashes: matching before applies (base sequence no longer matters), matching after is a duplicate, else 409 diverged', async () => {
  const { manager, docker, put } = await startedWith('A')
  const h = (before, after) => ({
    'main.tex': { before: fnv1a32(before), after: fnv1a32(after) },
  })
  // the sequence is stale, the content matches: applied
  const r = await manager.applyEdits(ids, {
    doc: 'main.tex',
    baseSeq: put.sequence + 40,
    edits: [ins(0, 1, 'B')],
    hashes: h('A', 'AB'),
  })
  assert.equal(r.duplicate, undefined)
  assert.equal(r.sequence, put.sequence + 1)
  assert.equal(r.incarnation, put.incarnation)
  const sent = changes(docker).length
  // the same batch again (a PUT already reflected it): nothing applied, still AB
  const dup = await manager.applyEdits(ids, {
    doc: 'main.tex',
    baseSeq: 0,
    edits: [ins(0, 1, 'B')],
    hashes: h('A', 'AB'),
  })
  assert.deepEqual(dup, {
    sequence: r.sequence,
    incarnation: put.incarnation,
    duplicate: true,
  })
  assert.equal(changes(docker).length, sent)
  await manager.refreshAux(ids, auxPayload())
  assert.equal(text(docker), 'AB', 'AB, not ABB')
  // neither before nor after
  await assert.rejects(
    manager.applyEdits(ids, {
      doc: 'main.tex',
      baseSeq: r.sequence,
      edits: [ins(0, 2, 'X')],
      hashes: h('Q', 'QX'),
    }),
    e =>
      e.status === 409 &&
      e.code === 'diverged' &&
      e.extra.paths.join() === 'main.tex' &&
      e.extra.incarnation === put.incarnation &&
      e.extra.generation === 2 &&
      Number.isSafeInteger(e.extra.sequence)
  )
  assert.equal(changes(docker).length, sent, 'nothing applied when diverged')
  // malformed hashes, and hashes without the doc
  for (const hashes of [
    {},
    [],
    { 'main.tex': { before: 'x', after: 'y' } },
    { 'other.tex': { before: fnv1a32(''), after: fnv1a32('') } },
  ])
    await assert.rejects(
      manager.applyEdits(ids, {
        doc: 'main.tex',
        baseSeq: 1,
        edits: [],
        hashes,
      }),
      e => e.status === 400
    )
  // without hashes the sequence rules as before
  await assert.rejects(
    edit(manager, 0, 'x', 0),
    e => e.status === 409 && e.code === 'resync'
  )
  await manager.close()
})

test('edit hashes: every touched doc must agree (mixed or unknown docs diverge with their paths)', async () => {
  const { manager, put } = await startedWith('A')
  const hashes = {
    'main.tex': { before: fnv1a32('A'), after: fnv1a32('AB') },
    'ghost.tex': { before: fnv1a32(''), after: fnv1a32('x') },
  }
  await assert.rejects(
    manager.applyEdits(ids, {
      doc: 'main.tex',
      baseSeq: put.sequence,
      edits: [ins(0, 1, 'B')],
      hashes,
    }),
    e =>
      e.status === 409 &&
      e.code === 'diverged' &&
      e.extra.paths.join() === 'ghost.tex'
  )
  await manager.close()
})

// The PUT that includes B is applied first; then the delayed POST that inserts B arrives.
test('edit hashes: a file snapshot that already holds the batch makes the delayed batch a duplicate', async () => {
  const { manager, docker, put } = await startedWith('A')
  const admitted = await manager.admitFiles(ids)
  await putSnap(manager, 'AB', admitted) // collected after the editor made B
  const late = await manager.applyEdits(ids, {
    doc: 'main.tex',
    baseSeq: put.sequence,
    edits: [ins(0, 1, 'B')],
    hashes: { 'main.tex': { before: fnv1a32('A'), after: fnv1a32('AB') } },
  })
  assert.equal(late.duplicate, true)
  await manager.refreshAux(ids, auxPayload())
  assert.equal(text(docker), 'AB')
  await manager.close()
})

// Load A, append B, append C; a PUT collected at AB finishes late.
for (const restart of [false, true]) {
  test(`stale PUT after accepted edits keeps ABC, also repeated (${restart ? 'forcing a restart' : 'in place'})`, async () => {
    const { manager, docker, events, put } = await startedWith('A')
    const rB = await edit(manager, put.sequence, 'B', 1)
    const admitted = await manager.admitFiles(ids) // the PUT is admitted, collected at AB
    await edit(manager, rB.sequence, 'C', 2)
    const opens = verbs(docker, 'open').length
    const generation = lastState(events).generation
    const first = await putSnap(manager, 'AB', admitted, { binary: !restart })
    assert.equal(first.restarted, restart)
    const second = await putSnap(manager, 'AB', admitted, { binary: !restart }) // an identical stale PUT
    assert.equal(second.restarted, false)
    if (restart) {
      assert.equal(lastState(events).generation, generation + 1)
      assert.equal(text(docker), 'ABC')
    } else {
      assert.equal(
        verbs(docker, 'open').length,
        opens,
        'engine VFS keeps ABC: no open'
      )
    }
    // edits keep going on top of ABC and a later restart still starts from the edited text
    await edit(manager, second.sequence, 'D', 3)
    await manager.refreshAux(
      ids,
      auxPayload({ aux: Buffer.from('q').toString('base64') })
    )
    assert.equal(text(docker), 'ABCD')
    // a PUT admitted after the last edit is a real new state and wins
    const fresh = await manager.admitFiles(ids)
    await putSnap(manager, 'Z', fresh, { binary: !restart })
    assert.deepEqual(verbs(docker, 'open').at(-1), [
      'open',
      '/proj/main.tex',
      'Z',
    ])
    await manager.close()
  })
}

test('PUT: docs without edits after admission adopt the snapshot, edited ones keep their text', async () => {
  const docker = mockDocker()
  const manager = make(docker)
  await manager.subscribe(ids, () => {})
  const two = (a, b) => [
    { path: 'main.tex', kind: 'doc', content: Buffer.from(a) },
    { path: 'b.tex', kind: 'doc', content: Buffer.from(b) },
  ]
  const put = await manager.putFiles(ids, {
    root: 'main.tex',
    files: two('A', 'b'),
  })
  const admitted = await manager.admitFiles(ids)
  await edit(manager, put.sequence, 'B', 1)
  await manager.putFiles(ids, {
    root: 'main.tex',
    files: two('A', 'b2'),
    ...admitted,
  })
  assert.deepEqual(
    verbs(docker, 'open').at(-1),
    ['open', '/proj/b.tex', 'b2'],
    'b.tex adopted'
  )
  assert.equal(
    verbs(docker, 'open').filter(c => c[1] === '/proj/main.tex').length,
    1,
    'main.tex kept'
  )
  await manager.refreshAux(ids, auxPayload())
  assert.equal(text(docker), 'AB')
  assert.equal(text(docker, '/proj/b.tex'), 'b2')
  await manager.close()
})

test('PUT: the combined size after reconciliation is rechecked before anything is written or restarted', async () => {
  await withLimits({ totalBytes: 7 }, async () => {
    const docker = mockDocker()
    const manager = make(docker)
    const events = []
    await manager.subscribe(ids, e => events.push(e))
    const bin = { path: 'img/a.png', kind: 'binary', content: Buffer.from('x') }
    const main = a => ({
      path: 'main.tex',
      kind: 'doc',
      content: Buffer.from(a),
    })
    const put = await manager.putFiles(ids, {
      root: 'main.tex',
      files: [main('AB'), bin],
    })
    const admitted = await manager.admitFiles(ids)
    const r = await edit(manager, put.sequence, 'EF', 2) // ABEF
    const before = {
      engine: docker.calls.engine.length,
      volumes: docker.calls.volumes.length,
      gen: lastState(events).generation,
    }
    const other = { path: 'b.tex', kind: 'doc', content: Buffer.from('cdef') }
    // each input passes on its own (2 + 4 + 1) but the reconciled project is 4 + 4 + 1 = 9
    for (const files of [
      [main('AB'), other, bin],
      [main('AB'), other] /* would restart: binary removed */,
    ])
      await assert.rejects(
        manager.putFiles(ids, { root: 'main.tex', files, ...admitted }),
        e => e.status === 413 && e.code === 'project-too-large'
      )
    assert.equal(docker.calls.engine.length, before.engine, 'no engine command')
    assert.equal(
      docker.calls.volumes.length,
      before.volumes,
      'no volume written'
    )
    assert.equal(lastState(events).generation, before.gen, 'no restart')
    // engine and snapshot unchanged: still ABEF, edits continue from there
    const next = await edit(manager, r.sequence, 'G', 4)
    assert.equal(next.sequence, r.sequence + 1)
    await manager.refreshAux(ids, auxPayload())
    assert.equal(text(docker), 'ABEFG')
    assert.equal(text(docker, '/proj/b.tex'), undefined)
    await manager.close()
  })
})

test('PUT overridden docs: the editor text wins over the snapshot and counts as an edit made now', async () => {
  const { manager, docker } = await startedWith('A')
  const early = await manager.admitFiles(ids)
  // no edit batch was accepted after the admission: the override applies
  const r = await manager.putFiles(ids, {
    root: 'main.tex',
    files: snapshot('Z'),
    ...early,
    overridden: ['main.tex'],
  })
  assert.deepEqual(r.overridden, ['main.tex'])
  assert.equal(r.rejectedOverrides, undefined)
  assert.deepEqual(verbs(docker, 'open').at(-1), [
    'open',
    '/proj/main.tex',
    'Z',
  ])
  // a stale snapshot admitted before it may not undo it
  const opens = verbs(docker, 'open').length
  await manager.putFiles(ids, {
    root: 'main.tex',
    files: snapshot('A'),
    ...early,
  })
  assert.equal(verbs(docker, 'open').length, opens)
  await manager.refreshAux(ids, auxPayload())
  assert.equal(text(docker), 'Z')
  // a snapshot admitted afterwards is newer again
  const late = await manager.admitFiles(ids)
  await putSnap(manager, 'Y', late)
  assert.deepEqual(verbs(docker, 'open').at(-1), [
    'open',
    '/proj/main.tex',
    'Y',
  ])
  await manager.close()
})

test('PUT overridden docs: an override older than an accepted edit is rejected (also as an ordinary tree sync)', async () => {
  const { manager, docker, put } = await startedWith('A')
  const early = await manager.admitFiles(ids)
  await edit(manager, put.sequence, 'B', 1) // AB, accepted after the admission
  const other = { path: 'b.tex', kind: 'doc', content: Buffer.from('b') }
  const opens = verbs(docker, 'open').length
  const r = await manager.putFiles(ids, {
    root: 'main.tex',
    files: [...snapshot('Z'), other],
    ...early,
    overridden: ['main.tex', 'b.tex'],
  })
  assert.deepEqual(r.rejectedOverrides, ['main.tex'])
  assert.deepEqual(
    r.overridden,
    ['b.tex'],
    'the rejected path is not confirmed'
  )
  // main.tex keeps its edited text (AB): the engine never gets Z
  assert.ok(
    !verbs(docker, 'open')
      .slice(opens)
      .some(c => c[2] === 'Z')
  )
  await manager.refreshAux(ids, auxPayload())
  assert.equal(text(docker), 'AB')
  // the client resends the editor text with a fresh admission: now it applies
  const fresh = await manager.admitFiles(ids)
  const again = await manager.putFiles(ids, {
    root: 'main.tex',
    files: snapshot('ABC'),
    ...fresh,
    overridden: ['main.tex'],
  })
  assert.deepEqual(again.overridden, ['main.tex'])
  assert.equal(again.rejectedOverrides, undefined)
  await manager.close()
})

test('PUT overridden docs: every override rejected still reports an empty overridden list', async () => {
  const { manager, put } = await startedWith('A')
  const early = await manager.admitFiles(ids)
  await edit(manager, put.sequence, 'B', 1)
  const r = await manager.putFiles(ids, {
    root: 'main.tex',
    files: snapshot('Z'),
    ...early,
    overridden: ['main.tex'],
  })
  assert.deepEqual(r.overridden, [])
  assert.deepEqual(r.rejectedOverrides, ['main.tex'])
  await manager.close()
})

test('PUT overridden docs: a restarting sync rejects stale overrides too', async () => {
  const { manager, docker, put } = await startedWith('A')
  const early = await manager.admitFiles(ids)
  await edit(manager, put.sequence, 'B', 1)
  // the binary is gone: the sync restarts the engine
  const r = await manager.putFiles(ids, {
    root: 'main.tex',
    files: [{ path: 'main.tex', kind: 'doc', content: Buffer.from('Z') }],
    ...early,
    overridden: ['main.tex'],
  })
  assert.equal(r.restarted, true)
  assert.deepEqual(r.rejectedOverrides, ['main.tex'])
  assert.deepEqual(r.overridden, [])
  assert.equal(text(docker), 'AB')
  await manager.close()
})

test('edit hashes: a result hash that does not match the computed text is 409 diverged and changes nothing', async () => {
  const { manager, docker, events, put } = await startedWith('A')
  const sent = changes(docker).length
  const state = lastState(events)
  // correct before, correct after for AB, but the edit inserts X
  await assert.rejects(
    manager.applyEdits(ids, {
      doc: 'main.tex',
      baseSeq: put.sequence,
      edits: [ins(0, 1, 'X')],
      hashes: { 'main.tex': { before: fnv1a32('A'), after: fnv1a32('AB') } },
    }),
    e =>
      e.status === 409 &&
      e.code === 'diverged' &&
      e.extra.paths.join() === 'main.tex' &&
      e.extra.sequence === put.sequence &&
      e.extra.incarnation === put.incarnation
  )
  assert.equal(changes(docker).length, sent, 'no engine command')
  assert.equal(lastState(events), state, 'no invalidation')
  // docText and sequence unchanged: the same batch with the right hash applies from the same base
  const ok = await manager.applyEdits(ids, {
    doc: 'main.tex',
    baseSeq: put.sequence,
    edits: [ins(0, 1, 'B')],
    hashes: { 'main.tex': { before: fnv1a32('A'), after: fnv1a32('AB') } },
  })
  assert.equal(ok.sequence, put.sequence + 1)
  await manager.refreshAux(ids, auxPayload())
  assert.equal(text(docker), 'AB')
  await manager.close()
})

test('edits: a single paste above 1 MiB is a 413 edits-too-large the client can fall back from, nothing is sent', async () => {
  const { manager, docker, put } = await startedWith('A')
  const sent = changes(docker).length
  for (const pasted of [
    'x'.repeat(1024 * 1024 + 1),
    'é'.repeat(600 * 1024) /* 1.2 MiB in UTF-8, 600 K characters */,
  ]) {
    await assert.rejects(
      manager.applyEdits(ids, {
        doc: 'main.tex',
        baseSeq: put.sequence,
        edits: [ins(0, 1, pasted)],
      }),
      e => e.status === 413 && e.code === 'edits-too-large'
    )
  }
  assert.equal(changes(docker).length, sent)
  // exactly 1 MiB is still fine and the session is not in an error state
  const ok = await manager.applyEdits(ids, {
    doc: 'main.tex',
    baseSeq: put.sequence,
    edits: [ins(0, 1, 'x'.repeat(1024 * 1024))],
  })
  assert.equal(ok.sequence, put.sequence + 1)
  await manager.close()
})

test('refreshAux with a changed root is rejected as stale; a matching expectation applies', async () => {
  const { manager, docker, put } = await startedWith('A')
  const gen = docker.calls.engine.length
  const root = (await manager.checkSession(ids)).root
  assert.equal(root, 'main.tex')
  // a root that changed since the request was made
  await assert.rejects(
    manager.refreshAux(ids, {
      ...auxPayload(),
      expect: { incarnation: put.incarnation, root: 'other.tex' },
    }),
    e => e.status === 409 && e.code === 'stale'
  )
  assert.equal(docker.calls.engine.length, gen, 'nothing applied')
  const ok = await manager.refreshAux(ids, {
    ...auxPayload(),
    expect: { incarnation: put.incarnation, root },
  })
  assert.equal(ok.restarted, true)
  await manager.close()
})

test('refreshAux: the root changing while the work waits in the queue is caught at execution', async () => {
  const { manager, docker, put } = await startedWith('A')
  const before = docker.calls.engine.length
  const files = [{ path: 'other.tex', kind: 'doc', content: Buffer.from('B') }]
  // queued behind the root change: expectation made against main.tex
  const moved = manager.putFiles(ids, { root: 'other.tex', files })
  const late = manager.refreshAux(ids, {
    ...auxPayload(),
    expect: { incarnation: put.incarnation, root: 'main.tex' },
  })
  await moved
  await assert.rejects(late, e => e.status === 409 && e.code === 'stale')
  assert.ok(
    !docker.calls.engine
      .slice(before)
      .some(c => c[0] === 'open' && /bbl|aux/.test(String(c[1])))
  )
  await manager.close()
})

test('a session recreated under the same ids rejects the aux files of the old incarnation', async () => {
  const { manager, put } = await startedWith('A')
  const old = { incarnation: put.incarnation, root: 'main.tex' }
  await manager.closeSession(ids)
  const second = await manager.putFiles(ids, {
    root: 'main.tex',
    files: snapshot('hello'),
  })
  assert.notEqual(second.incarnation, old.incarnation)
  await assert.rejects(
    manager.refreshAux(ids, { ...auxPayload(), expect: old }),
    e =>
      e.status === 409 &&
      e.code === 'stale' &&
      e.extra.incarnation === second.incarnation
  )
  await manager.close()
})

test('PUT overridden docs: the reply lists only the paths whose text was applied', async () => {
  const { manager, put } = await startedWith('A')
  assert.equal(put.overridden, undefined)
  const two = [
    ...snapshot('Z'),
    { path: 'b.tex', kind: 'doc', content: Buffer.from('b') },
  ]
  const r = await manager.putFiles(ids, {
    root: 'main.tex',
    files: two,
    overridden: ['main.tex', 'ghost.tex', 'img/a.png'],
  })
  assert.deepEqual(r.overridden, ['main.tex'])
  // a restarting sync reports them too
  const restart = await manager.putFiles(ids, {
    root: 'main.tex',
    files: [two[0], two[2]],
    overridden: ['b.tex'],
  })
  assert.equal(restart.restarted, true)
  assert.deepEqual(restart.overridden, ['b.tex'])
  // a rejected PUT applies nothing
  await withLimits({ totalBytes: 1 }, async () => {
    await assert.rejects(
      manager.putFiles(ids, {
        root: 'main.tex',
        files: two,
        overridden: ['main.tex'],
      }),
      e => e.status === 413
    )
  })
  await manager.close()
})

// ------------------------------------------------------------------ tracing

async function withTrace(env, fn) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'lp-trace-test-'))
  const dir = path.join(root, 'traces')
  const saved = {}
  const vars = {
    LIVE_PREVIEW_TRACE: '1',
    LIVE_PREVIEW_TRACE_DIR: dir,
    ...env,
  }
  for (const [k, v] of Object.entries(vars)) {
    saved[k] = process.env[k]
    process.env[k] = v
  }
  try {
    await fn(dir)
  } finally {
    closeTraces()
    for (const [k, v] of Object.entries(saved))
      if (v === undefined) delete process.env[k]
      else process.env[k] = v
    fs.rmSync(root, { recursive: true, force: true })
  }
}

test('tracing: document text never reaches the trace, files are private and named unpredictably', async () => {
  await withTrace({}, async dir => {
    const marker = 'SECRET-MARKER-9f3a1c77'
    const docker = mockDocker()
    const manager = make(docker)
    await manager.subscribe(ids, () => {})
    const put = await manager.putFiles(ids, {
      root: 'main.tex',
      files: [
        {
          path: 'main.tex',
          kind: 'doc',
          content: Buffer.from(`\\documentclass{article} ${marker}`),
        },
        { path: 'img/a.png', kind: 'binary', content: png },
      ],
    })
    await manager.applyEdits(ids, {
      doc: 'main.tex',
      baseSeq: put.sequence,
      edits: [{ from: [0, 0], to: [0, 0], text: marker }],
    })
    await manager
      .getPage(ids, { page: 0, w: 100, format: 'png' })
      .catch(() => {})
    await manager.close()
    const names = fs.readdirSync(dir)
    assert.ok(names.length >= 1, 'trace was written')
    let written = ''
    for (const name of names) {
      const file = path.join(dir, name)
      assert.equal(fs.statSync(file).mode & 0o777, 0o600, `${name} mode`)
      assert.match(name, /^clsi-\d+-[0-9a-f]{16}\.jsonl$/)
      written += fs.readFileSync(file, 'utf8')
    }
    assert.equal(fs.statSync(dir).mode & 0o777, 0o700)
    assert.ok(written.includes('"engine.write"'), 'engine writes are traced')
    assert.ok(!written.includes(marker), 'document text must not be traced')
    assert.ok(!written.includes('documentclass'))
    assert.ok(!written.includes('main.tex'), 'no paths either')
    for (const line of written.trim().split('\n')) {
      const entry = JSON.parse(line)
      for (const [k, v] of Object.entries(entry))
        if (typeof v === 'string' && k !== 'ev')
          assert.match(v, /^[A-Za-z0-9._:-]{1,40}$/)
    }
  })
})

test('tracing: only allowlisted numeric and enum fields survive', () => {
  assert.deepEqual(
    sanitizeTraceFields({
      verb: 'open',
      bytes: 12,
      text: 'secret',
      a: ['x'],
      name: 'has space',
      rev: Number.NaN,
      seq: 3,
    }),
    { verb: 'open', bytes: 12, seq: 3 }
  )
})

test('tracing: a file is rotated at the size cap and only the newest files are kept', async () => {
  const { trace } =
    await import('../../clsi/app/js/live-preview/LivePreviewTrace.mjs')
  await withTrace(
    { LIVE_PREVIEW_TRACE_MAX_BYTES: '400', LIVE_PREVIEW_TRACE_KEEP: '3' },
    async dir => {
      for (let i = 0; i < 200; i++) trace('clsi', 'sess.test', { n: i })
      const names = fs.readdirSync(dir)
      assert.equal(names.length, 3)
      for (const name of names) {
        const stat = fs.statSync(path.join(dir, name))
        assert.ok(stat.size <= 400)
        assert.equal(stat.mode & 0o777, 0o600)
      }
    }
  )
})

test('tracing is off by default: nothing is written', async () => {
  await withTrace({ LIVE_PREVIEW_TRACE: '0' }, async dir => {
    const { manager } = await started()
    await manager.close()
    assert.equal(fs.existsSync(dir), false)
  })
})

// ------------------------------------------------- engine stdin backpressure

test('stdin: an engine that stopped reading keeps accepted bytes bounded, new batches get 429, a timed-out write restarts from the edited text', async () => {
  await withLimits({ engineStdinBytes: 50_000 }, async () => {
    const docker = mockDocker()
    const { manager, events, put } = await started(docker, {
      stdinTimeoutMs: 150,
    })
    docker.stdinStalled = docker.engineStream // that engine stops reading
    const big = 'x'.repeat(60_000)
    const first = manager.applyEdits(ids, {
      doc: 'main.tex',
      baseSeq: put.sequence,
      edits: [ins(0, 5, big)],
    })
    await settle(20)
    // the engine holds one batch; everything else is refused before a single byte of it is written
    const accepted = docker.stalledBytes
    assert.ok(accepted > 60_000 && accepted < 70_000, String(accepted))
    for (let i = 0; i < 20; i++)
      await assert.rejects(
        manager.applyEdits(ids, {
          doc: 'main.tex',
          baseSeq: put.sequence + 1,
          edits: [ins(0, 0, 'y'.repeat(30_000))],
        }),
        e => e.status === 429 && e.code === 'engine-busy'
      )
    assert.equal(docker.stalledBytes, accepted)
    const before = events.length
    // the write times out: the batch is part of the session, the engine is replaced with the edited text
    const result = await first
    assert.equal(result.sequence, put.sequence + 1)
    for (let i = 0; i < 50 && lastState(events).generation !== 2; i++)
      await settle(20)
    assert.equal(docker.calls.allOptions.length, 2)
    assert.equal(text(docker), `hello${big}`)
    assert.deepEqual(
      events
        .slice(before)
        .map(e => e.event)
        .slice(0, 3),
      ['invalidated', 'ready', 'state']
    )
    assert.ok(!events.some(e => e.event === 'closed'))
    // and edits flow again (the queued bytes of the failed batch were released)
    const next = await manager.applyEdits(ids, {
      doc: 'main.tex',
      baseSeq: lastState(events).sequence,
      edits: [ins(0, 0, 'ok')],
    })
    assert.ok(next.sequence > 0)
    await manager.close()
  })
})

test('stdin: queued edit bytes are held until the batch writes complete', async () => {
  const docker = mockDocker()
  const { manager, put } = await started(docker, { stdinTimeoutMs: 5000 })
  docker.stdinSlow = 60
  let session
  const original = LivePreviewSession.prototype.applyEdits
  LivePreviewSession.prototype.applyEdits = function (...args) {
    session = this
    return original.apply(this, args)
  }
  let done
  try {
    done = manager.applyEdits(ids, {
      doc: 'main.tex',
      baseSeq: put.sequence,
      edits: [ins(0, 0, 'abc')],
    })
    await settle(0)
  } finally {
    LivePreviewSession.prototype.applyEdits = original
  }
  await settle(20)
  assert.equal(
    session.queuedEditBytes,
    3,
    'still counted: the write is in flight'
  )
  assert.ok(session.stdinPending > 0)
  await done
  assert.equal(session.queuedEditBytes, 0)
  assert.equal(session.stdinPending, 0)
  await manager.close()
})

test('stdin: a slow reader (write() false, then drain) delays later batches but loses and reorders nothing', async () => {
  const docker = mockDocker()
  const { manager, put } = await started(docker, { stdinTimeoutMs: 5000 })
  docker.stdinSlow = 15
  const a = manager.applyEdits(ids, {
    doc: 'main.tex',
    baseSeq: put.sequence,
    edits: [ins(0, 0, 'A')],
  })
  const b = manager.applyEdits(ids, {
    doc: 'main.tex',
    baseSeq: put.sequence + 1,
    edits: [ins(0, 1, 'B')],
  })
  const [ra, rb] = await Promise.all([a, b])
  assert.equal(rb.sequence, ra.sequence + 1)
  assert.deepEqual(
    changes(docker).map(c => c[6]),
    ['A', 'B']
  )
  assert.equal(docker.calls.allOptions.length, 1)
  await manager.close()
})

test('stdin: a failed write callback restarts the engine too', async () => {
  const docker = mockDocker()
  const { manager, put } = await started(docker, { stdinTimeoutMs: 5000 })
  const original = docker.engineStream.write
  docker.engineStream.write = (data, done) => {
    docker.engineStream.write = original
    queueMicrotask(() => done(new Error('EPIPE')))
    return true
  }
  await manager.applyEdits(ids, {
    doc: 'main.tex',
    baseSeq: put.sequence,
    edits: [ins(0, 5, '!')],
  })
  await settle(60)
  assert.equal(docker.calls.allOptions.length, 2)
  assert.equal(text(docker), 'hello!')
  await manager.close()
})

// Records, for every command handed to the engine's stdin, the bytes outstanding before it and its size.
function watchWrites() {
  const log = []
  const original = LivePreviewSession.prototype._writeLine
  LivePreviewSession.prototype._writeLine = function (line) {
    log.push({ before: this.stdinPending, bytes: Buffer.byteLength(line) })
    return original.call(this, line)
  }
  return {
    log,
    stop: () => {
      LivePreviewSession.prototype._writeLine = original
    },
  }
}
const bigDoc = (name, size) => ({
  path: name,
  kind: 'doc',
  content: Buffer.from('a'.repeat(size)),
})

test('stdin: a stalled startup with a large project never exceeds the budget and fails as engine-stalled', async () => {
  await withLimits({ engineStdinBytes: 50_000 }, async () => {
    const docker = mockDocker()
    docker.stdinHold = true // every engine of this client stops reading, without back-pressure
    const manager = make(docker, { stdinTimeoutMs: 150 })
    const watch = watchWrites()
    try {
      const project = [
        { path: 'main.tex', kind: 'doc', content: Buffer.from('hello') },
        ...Array.from({ length: 30 }, (_, i) => bigDoc(`c${i}.tex`, 20_000)),
      ]
      await assert.rejects(
        manager.putFiles(ids, { root: 'main.tex', files: project }),
        e => e.status === 503 && e.code === 'engine-stalled'
      )
      // 600 KB of text, but at most the budget (plus the command that crossed it) was handed to the engine
      assert.ok(docker.stalledBytes <= 50_000 + 20_100, docker.stalledBytes)
      assert.ok(docker.stalledBytes > 0)
      for (const { before, bytes } of watch.log)
        assert.ok(before === 0 || before + bytes <= 50_000, 'budget exceeded')
    } finally {
      watch.stop()
    }
    await manager.close()
  })
})

test('stdin: a stalled engine that reports a full pipe blocks the startup after one command', async () => {
  await withLimits({ engineStdinBytes: 50_000 }, async () => {
    const docker = mockDocker()
    const create = docker.createContainer
    docker.createContainer = async o => {
      const c = await create(o)
      if (o.OpenStdin) docker.stdinStalled = docker.engineStream // write() says false from the first command on
      return c
    }
    const manager = make(docker, { stdinTimeoutMs: 150 })
    const project = Array.from({ length: 10 }, (_, i) =>
      bigDoc(i ? `c${i}.tex` : 'main.tex', 20_000)
    )
    await assert.rejects(
      manager.putFiles(ids, { root: 'main.tex', files: project }),
      e => e.status === 503 && e.code === 'engine-stalled'
    )
    assert.ok(docker.stalledBytes <= 20_100, docker.stalledBytes)
    await manager.close()
  })
})

test('stdin: repeated PUTs while stdin is stalled do not accumulate; the previous snapshot is what recovery replays', async () => {
  await withLimits({ engineStdinBytes: 50_000 }, async () => {
    const docker = mockDocker()
    const { manager, put } = await started(docker, { stdinTimeoutMs: 200 })
    const watch = watchWrites()
    try {
      docker.stdinStalled = docker.engineStream
      const next = n => [
        { path: 'main.tex', kind: 'doc', content: Buffer.from(`v${n}`) },
        bigDoc('big.tex', 40_000),
        bigDoc(`other${n}.tex`, 40_000),
        { path: 'img/a.png', kind: 'binary', content: png },
      ]
      const first = manager.putFiles(ids, { root: 'main.tex', files: next(1) })
      first.catch(() => {})
      await settle(30)
      const accepted = docker.stalledBytes
      assert.ok(accepted > 0 && accepted <= 50_000 + 40_100, String(accepted))
      for (let i = 2; i < 12; i++)
        await assert.rejects(
          manager.putFiles(ids, { root: 'main.tex', files: next(i) }),
          e => e.status === 429 && e.code === 'engine-busy'
        )
      assert.equal(docker.stalledBytes, accepted)
      // the watchdog fails the sync; the session keeps the previous project and the engine is replaced by it
      await assert.rejects(
        first,
        e => e.status === 503 && e.code === 'engine-stalled'
      )
      await settle(100)
      assert.equal(docker.calls.allOptions.length, 2)
      assert.equal(text(docker), 'hello')
      assert.equal(text(docker, '/proj/big.tex'), undefined)
      assert.equal(text(docker, '/proj/other1.tex'), undefined)
      for (const { before, bytes } of watch.log)
        assert.ok(before === 0 || before + bytes <= 50_000, 'budget exceeded')
      // the same snapshot can be put again afterwards
      const again = await manager.putFiles(ids, {
        root: 'main.tex',
        files: next(1),
      })
      assert.ok(again.sequence >= put.sequence)
      assert.equal(text(docker), 'v1')
    } finally {
      watch.stop()
    }
    await manager.close()
  })
})

test('stdin: a command failing half way through a sync leaves the previous snapshot as what recovery replays', async () => {
  const docker = mockDocker()
  const { manager } = await started(docker, { stdinTimeoutMs: 5000 })
  const original = docker.engineStream.write
  let n = 0
  docker.engineStream.write = (data, done) => {
    if (++n === 1) return original(data, done) // a.tex is opened
    queueMicrotask(() => done(new Error('EPIPE'))) // main.tex fails
    return true
  }
  await assert.rejects(
    manager.putFiles(ids, {
      root: 'main.tex',
      files: [
        { path: 'a.tex', kind: 'doc', content: Buffer.from('new a') },
        { path: 'main.tex', kind: 'doc', content: Buffer.from('new main') },
        { path: 'img/a.png', kind: 'binary', content: png },
      ],
    }),
    e => e.status === 503 && e.code === 'engine-stalled'
  )
  await settle(80)
  assert.equal(docker.calls.allOptions.length, 2)
  assert.equal(text(docker), 'hello')
  assert.equal(
    docker.calls.engine.filter(c => c[0] === 'open' && c[1] === '/proj/a.tex')
      .length,
    1,
    'the replacement engine is not given the half-applied snapshot'
  )
  await manager.close()
})

test('stdin: a command larger than the budget is written alone; above the hard cap it is refused', async () => {
  await withLimits({ engineStdinBytes: 50_000 }, async () => {
    const docker = mockDocker()
    docker.stdinSlow = 20
    const manager = make(docker, { stdinTimeoutMs: 5000 })
    const watch = watchWrites()
    try {
      const put = await manager.putFiles(ids, {
        root: 'main.tex',
        files: [
          { path: 'main.tex', kind: 'doc', content: Buffer.from('hello') },
          bigDoc('huge.tex', 60_000),
          bigDoc('after.tex', 10_000),
        ],
      })
      assert.ok(put.sequence > 0)
      const huge = watch.log.find(w => w.bytes > 50_000)
      assert.ok(huge)
      assert.equal(huge.before, 0, 'written alone')
      for (const { before, bytes } of watch.log)
        assert.ok(
          before === 0 || before + bytes <= 50_000,
          `outstanding ${before} + ${bytes}`
        )
      assert.equal(text(docker, '/proj/after.tex')?.length, 10_000)
    } finally {
      watch.stop()
    }
    await manager.close()
  })
  await withLimits(
    { engineStdinBytes: 1000, engineCommandBytes: 5000 },
    async () => {
      const docker = mockDocker()
      const manager = make(docker, { stdinTimeoutMs: 5000 })
      await assert.rejects(
        manager.putFiles(ids, {
          root: 'main.tex',
          files: [
            { path: 'main.tex', kind: 'doc', content: Buffer.from('hi') },
            bigDoc('huge.tex', 10_000),
          ],
        }),
        e => e.status === 413 && e.code === 'command-too-large'
      )
      assert.equal(docker.calls.allOptions.length, 1)
      assert.equal(docker.calls.removed.length, 1, 'no engine is left behind')
      await manager.close()
    }
  )
})

// -------------------------------------------------------- old engine output

test("an old engine's buffered output, delivered after its replacement, is ignored", async () => {
  const { manager, docker, events } = await started()
  const old = docker.engineStream
  docker.engineStream.emit('end')
  await settle(60)
  assert.equal(docker.calls.allOptions.length, 2)
  assert.notEqual(docker.engineStream, old)
  const state = lastState(events)
  const count = events.length
  for (const message of [
    ['preview-state', 99, 99, 9, true, 0],
    ['preview-invalidated', 98],
  ])
    old.emit('data', Buffer.from(`${JSON.stringify(message)}\n`))
  old.emit('end')
  await settle(40)
  assert.deepEqual(lastState(events), state)
  assert.equal(events.length, count)
  assert.ok(!events.some(e => e.event === 'closed' || e.event === 'error'))
  await manager.close()
})

// ------------------------------------------------------ engine stopped on a TeX error

const emitEngine = (docker, ...messages) => {
  for (const m of messages)
    docker.engineStream.emit('data', Buffer.from(`${JSON.stringify(m)}\n`))
}

test('an engine that stops on a TeX error before any page still starts and reports the error', async () => {
  const docker = mockDocker()
  docker.stopOnBarrier = true
  const manager = make(docker, { timeoutMs: 2000 })
  const events = []
  await manager.subscribe(ids, e => events.push(e))
  const putPromise = manager.putFiles(ids, { root: 'main.tex', files: files() })
  await settle(20)
  emitEngine(
    docker,
    ['append', 'out', 0, '(main.tex'],
    ['append', 'log', 0, '**\n(main.tex'],
    [
      'append',
      'log',
      12,
      "\n\n! LaTeX Error: File `revtex9-9.cls' not found.\n\nEnter file name: ",
    ],
    ['preview-stopped', 99, 0, 0]
  )
  await putPromise
  const state = lastState(events)
  assert.equal(state.stopped, true)
  assert.equal(state.pageCount, 0)
  assert.match(
    state.texError,
    /^! LaTeX Error: File `revtex9-9\.cls' not found/
  )
  assert.ok(events.some(e => e.event === 'ready'))
  // a late subscriber gets the error from the replay
  const late = []
  await manager.subscribe(ids, e => late.push(e))
  assert.equal(lastState(late).stopped, true)
  // the next state is a new run: the notice is gone
  emitEngine(docker, ['preview-state', 100, 1, 2, true, 0])
  await settle(20)
  const next = lastState(events)
  assert.equal(next.stopped, undefined)
  assert.equal(next.texError, undefined)
  assert.equal(next.pageCount, 2)
  await manager.close()
})

// ------------------------------------------------------ page walk cancellation

const renders = docker =>
  docker.calls.engine.filter(c => c[0] === 'preview-render' && c[3] === 32)

test('cancellation: an aborted far jump stops rendering intermediate pages', async () => {
  const docker = mockDocker({ pages: 20 })
  const { manager, events } = await started(docker)
  docker.pageDelay = 30
  const walk = manager.getPage(ids, { page: 15, w: 100, requestId: 'r1' })
  const outcome = walk.then(
    () => null,
    e => e
  )
  await settle(75)
  assert.deepEqual(await manager.cancelRequest(ids, { requestId: 'r1' }), {
    cancelled: true,
  })
  const error = await outcome
  assert.equal(error?.code, 'cancelled')
  const probed = renders(docker).length
  assert.ok(probed >= 1 && probed < 6, `probes: ${probed}`)
  await settle(200)
  assert.equal(renders(docker).length, probed, 'no further probes')
  await manager.close()
})

test('cancellation: a walk another caller still waits for continues', async () => {
  const docker = mockDocker({ pages: 20 })
  const { manager } = await started(docker)
  docker.pageDelay = 20
  const a = manager.getPage(ids, { page: 6, w: 100, requestId: 'a' })
  const b = manager.getPage(ids, { page: 6, w: 100, requestId: 'b' })
  const outcomeA = a.then(
    () => null,
    e => e
  )
  await settle(50)
  await manager.cancelRequest(ids, { requestId: 'a' })
  const [errorA, pageB] = await Promise.all([outcomeA, b])
  assert.equal(errorA?.code, 'cancelled')
  assert.equal(pageB.mime, 'image/svg+xml')
  assert.ok(renders(docker).length >= 6)
  await manager.close()
})

test('cancellation: unknown ids and gone sessions are harmless, a cancel that arrives early is remembered', async () => {
  const docker = mockDocker({ pages: 20 })
  const manager = make(docker)
  assert.deepEqual(await manager.cancelRequest(ids, { requestId: 'x' }), {
    cancelled: false,
  })
  await manager.subscribe(ids, () => {})
  const put = await manager.putFiles(ids, { root: 'main.tex', files: files() })
  assert.ok(put.sequence)
  await assert.rejects(
    manager.cancelRequest(ids, { requestId: '' }),
    e => e.status === 400
  )
  assert.deepEqual(await manager.cancelRequest(ids, { requestId: 'early' }), {
    cancelled: false,
  })
  await assert.rejects(
    manager.getPage(ids, { page: 9, w: 100, requestId: 'early' }),
    e => e.code === 'cancelled'
  )
  assert.equal(renders(docker).length, 0)
  await manager.close()
})

test('subscribers: a session accepts a bounded number of event streams', async () => {
  const manager = make(mockDocker())
  const off = []
  for (let i = 0; i < 8; i++) off.push(await manager.subscribe(ids, () => {}))
  await assert.rejects(
    manager.subscribe(ids, () => {}),
    e => e.status === 429 && e.code === 'too-many-subscribers'
  )
  off[0]()
  off.push(await manager.subscribe(ids, () => {}))
  await manager.close()
})

// ------------------------------------------------------ doc ids and binary write recovery

const idSnap = (main, id, { binary = png } = {}) => [
  {
    path: 'main.tex',
    kind: 'doc',
    ...(id ? { id } : {}),
    content: Buffer.from(main),
  },
  ...(binary ? [{ path: 'img/a.png', kind: 'binary', content: binary }] : []),
]
async function startedWithId(id, doc = 'A') {
  const docker = mockDocker()
  const manager = make(docker)
  await manager.subscribe(ids, () => {})
  const put = await manager.putFiles(ids, {
    root: 'main.tex',
    files: idSnap(doc, id),
  })
  return { manager, docker, put }
}

test('PUT: another doc replacing the edited one at the same path wins, edits are not carried over to it', async () => {
  const { manager, docker, put } = await startedWithId('docA')
  const admitted = await manager.admitFiles(ids)
  const accepted = await edit(manager, put.sequence, 'X', 1) // A -> AX
  await manager.putFiles(ids, {
    root: 'main.tex',
    files: idSnap('B', 'docB'),
    ...admitted,
  })
  assert.equal(text(docker), 'B', 'the engine holds B, not the edited A')
  // later edits meant for A do not apply to B
  await assert.rejects(
    manager.applyEdits(ids, {
      doc: 'main.tex',
      baseSeq: accepted.sequence,
      edits: [ins(0, 1, 'Y')],
    }),
    e => e.status === 409
  )
  assert.equal(
    changes(docker).length,
    1,
    'only the first edit reached the engine'
  )
  // recovery replay starts from B as well
  await manager.refreshAux(ids, auxPayload())
  assert.equal(text(docker), 'B')
  // and so does a later snapshot admitted at the same sequence
  await manager.putFiles(ids, {
    root: 'main.tex',
    files: idSnap('B', 'docB'),
    ...admitted,
  })
  assert.equal(text(docker), 'B')
  await manager.close()
})

test('PUT: an override of the replacing doc is not rejected because the replaced doc took an edit', async () => {
  const { manager, docker, put } = await startedWithId('docA')
  const admitted = await manager.admitFiles(ids)
  await edit(manager, put.sequence, 'X', 1)
  const r = await manager.putFiles(ids, {
    root: 'main.tex',
    files: idSnap('typed B', 'docB'),
    ...admitted,
    overridden: ['main.tex'],
  })
  assert.deepEqual(r.overridden, ['main.tex'])
  assert.equal(r.rejectedOverrides, undefined)
  assert.equal(text(docker), 'typed B')
  await manager.close()
})

test('PUT: the same doc id keeps carrying newer edits forward; files without ids reconcile as before', async () => {
  for (const [first, second] of [
    ['docA', 'docA'],
    [undefined, undefined],
    ['docA', undefined],
    [undefined, 'docA'],
  ]) {
    const { manager, docker, put } = await startedWithId(first)
    const admitted = await manager.admitFiles(ids)
    await edit(manager, put.sequence, 'X', 1)
    await manager.putFiles(ids, {
      root: 'main.tex',
      files: idSnap('A', second),
      ...admitted,
    })
    await manager.refreshAux(ids, auxPayload())
    assert.equal(text(docker), 'AX', `${first}/${second}`)
    await manager.close()
  }
})

test('putFiles: a file id must be a short string', async () => {
  const { manager } = await startedWithId('docA')
  for (const bad of [5, '', 'x'.repeat(65), {}])
    await assert.rejects(
      manager.putFiles(ids, {
        root: 'main.tex',
        files: idSnap('A', 'ok').map(f => ({ ...f, id: bad })),
      }),
      e => e.status === 400
    )
  await manager.close()
})

test('PUT: a binary archive failing half way recovers the volume and a revert rewrites the original bytes', async () => {
  const { manager, docker, put } = await startedWithId('docA')
  const edited = await edit(manager, put.sequence, 'X', 1)
  const changed = Buffer.concat([png, Buffer.from('changed')])
  const baseline = docker.calls.archives.length
  const baselineOptions = docker.calls.allOptions.length
  docker.failArchive = true
  await assert.rejects(
    manager.putFiles(ids, {
      root: 'main.tex',
      files: idSnap('A', 'docA', { binary: changed }),
    }),
    /partial archive/
  )
  docker.failArchive = false
  await settle(80)
  assert.ok(
    docker.calls.allOptions.length > baselineOptions,
    'recovery restarted the engine'
  )
  const written = docker.calls.archives.slice(baseline)
  assert.ok(written.length >= 1)
  const last = written.at(-1).tar
  assert.ok(last.includes(png) && !last.includes(Buffer.from('changed')))
  assert.equal(text(docker), 'AX', 'accepted edits survive')
  // a sync reverting to the previously accepted files leaves the original bytes on the volume
  const before = docker.calls.archives.length
  await manager.putFiles(ids, {
    root: 'main.tex',
    files: idSnap('A', 'docA'),
  })
  assert.equal(docker.calls.archives.length, before, 'volume already original')
  assert.ok(edited.sequence >= 0)
  await manager.close()
})
