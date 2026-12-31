// Real-engine integration test. Skipped unless OVERLEAF_TEXPRESSO_IMAGE and
// DOCKER_HOST are set. dockerode is loaded from services/clsi (optional
// override: DOCKERODE_FROM=<path to a package.json>). Under Yarn PnP:
//
//   NODE_OPTIONS="--require $PWD/.pnp.cjs --experimental-loader $PWD/.pnp.loader.mjs --no-warnings" \
//   DOCKER_HOST=unix:///run/user/1000/podman/podman.sock \
//   OVERLEAF_TEXPRESSO_IMAGE=localhost/overleaf-texpresso:latest \
//   node --test services/live-preview/test/LivePreviewSession.integration.test.mjs
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'
import { createLivePreviewManager } from '../../clsi/app/js/live-preview/LivePreviewManager.mjs'

const image = process.env.OVERLEAF_TEXPRESSO_IMAGE
const skip = !image || !process.env.DOCKER_HOST
const here = path.dirname(fileURLToPath(import.meta.url))
const example = path.resolve(
  here,
  '../../web/app/templates/project_files/example-project'
)

function docker() {
  // Resolved the way clsi resolves it (its own dependency), so it works under the repo's PnP loader.
  const from =
    process.env.DOCKERODE_FROM ||
    fileURLToPath(new URL('../../clsi/package.json', import.meta.url))
  const Docker = createRequire(from)('dockerode')
  return new Docker({
    socketPath: process.env.DOCKER_HOST.replace(/^unix:\/\//, ''),
  })
}

const read = name => fs.readFileSync(path.join(example, name))
const projectFiles = ({ withImage = true } = {}) => {
  let main = read('main.tex').toString('utf8')
  if (!withImage) main = main.replace(/\\includegraphics[^\n]*/g, '')
  return [
    { path: 'main.tex', kind: 'doc', content: Buffer.from(main) },
    { path: 'sample.bib', kind: 'doc', content: read('sample.bib') },
    { path: 'frog.jpg', kind: 'binary', content: read('frog.jpg') },
  ]
}

async function discoverPages(manager, ids, events) {
  // wait for complete:true, requesting page 0 first (the viewer does the same)
  let rev
  const waitComplete = () =>
    new Promise((resolve, reject) => {
      const t = setTimeout(() => reject(new Error('no complete state')), 20000)
      const check = () => {
        const s = events.state
        if (s?.complete) {
          clearTimeout(t)
          resolve(s)
        } else setTimeout(check, 20)
      }
      check()
    })
  const state = events.state
  rev = state.revision
  const first = await manager.getPage(ids, { page: 0, rev, w: 1200 })
  const done = await waitComplete()
  return { first, done }
}

test(
  'real engine: pages, images, edits, synctex',
  { skip, timeout: 180000 },
  async t => {
    const manager = createLivePreviewManager({
      dockerClient: docker(),
      image,
      timeoutMs: 60000,
    })
    const ids = {
      userId: 'it-user',
      projectId: 'it-project',
      sessionId: 'it-session',
    }
    const events = { log: [], state: null }
    t.after(async () => {
      await manager.closeSession(ids).catch(() => {})
      await manager.close()
    })
    await manager.subscribe(ids, ({ event, data }) => {
      events.log.push({ event, data, at: performance.now() })
      if (event === 'state') events.state = data
    })
    const t0 = performance.now()
    const put = await manager.putFiles(ids, {
      root: 'main.tex',
      files: projectFiles(),
    })
    console.log(
      `# putFiles -> ready ${Math.round(performance.now() - t0)} ms`,
      put
    )
    assert.ok(events.log.some(e => e.event === 'ready'))
    assert.ok(events.state)

    const { first, done } = await discoverPages(manager, ids, events)
    console.log('# page 0', first.mime, first.bytes.length, 'complete', done)
    assert.equal(done.pageCount, 3, 'example project has 3 pages')
    assert.ok(first.links.length >= 1, 'page 0 has links')
    const pages = []
    for (let n = 0; n < 3; n++)
      pages.push(
        await manager.getPage(ids, {
          page: n,
          rev: events.state.revision,
          w: 1200,
        })
      )
    console.log(
      '# mimes',
      pages.map(p => `${p.mime}:${p.bytes.length}`).join(' ')
    )

    // the frog renders: compare with the same project without the image file
    const frogSize = pages[0].bytes.length
    const asText =
      pages[0].mime === 'image/svg+xml' ? pages[0].bytes.toString() : ''
    if (asText)
      assert.ok(asText.includes('<image'), 'SVG page contains <image>')

    // stale rev -> 409
    await assert.rejects(
      manager.getPage(ids, {
        page: 0,
        rev: events.state.revision + 100,
        w: 800,
      }),
      e => e.status === 409
    )
    await assert.rejects(
      manager.getPage(ids, { page: 50, w: 800 }),
      e => e.status === 404
    )

    // edit: new revision within 1 s
    const revBefore = events.state.revision
    const mark = events.log.length
    const tEdit = performance.now()
    const text = read('main.tex').toString('utf8').split('\n')
    const line = text.findIndex(l => l.includes('Your introduction goes here'))
    assert.ok(line > 0)
    const edit = await manager.applyEdits(ids, {
      doc: 'main.tex',
      baseSeq: put.sequence,
      edits: [
        {
          from: [line, 0],
          to: [line, 0],
          text: 'Live edited sentence zebra. ',
        },
      ],
    })
    await assert.rejects(
      manager.applyEdits(ids, {
        doc: 'main.tex',
        baseSeq: put.sequence,
        edits: [],
      }),
      e => e.status === 409 && e.extra.resync
    )
    let newState
    for (;;) {
      newState = events.log
        .slice(mark)
        .find(e => e.event === 'state' && e.data.sequence >= edit.sequence)
      if (newState) break
      if (performance.now() - tEdit > 1000)
        assert.fail('no new state within 1s')
      await new Promise(r => setTimeout(r, 5))
    }
    const editToState = Math.round(newState.at - tEdit)
    assert.ok(newState.data.revision !== revBefore, 'revision changed')
    const tPage = performance.now()
    const edited = await manager.getPage(ids, {
      page: 0,
      rev: newState.data.revision,
      w: 1200,
    })
    const editToPage = Math.round(performance.now() - tEdit)
    console.log(
      `# edit -> state ${editToState} ms, edit -> page 0 ${editToPage} ms (page fetch ${Math.round(performance.now() - tPage)} ms)`
    )
    assert.ok(
      !edited.bytes.equals(pages[0].bytes),
      'page 0 changed after the edit'
    )

    // synctex
    const tb = edited.meta.textBounds
    assert.ok(tb, 'textBounds present')
    const inv = await manager.inverse(ids, {
      rev: edited.revision,
      page: 0,
      x: tb[0] + 30,
      y: tb[1] + 8,
    })
    console.log('# inverse', inv)
    assert.equal(inv.file, 'main.tex')
    await assert.rejects(
      manager.inverse(ids, { rev: edited.revision, page: 0, x: 2, y: 2 }),
      e => e.status === 404
    )
    const fwd = await manager.forward(ids, { file: 'main.tex', line: line + 1 })
    console.log('# forward', fwd.page, fwd.x, fwd.y, fwd.rects.length)
    assert.equal(fwd.page, 0)
    assert.ok(fwd.rects.length > 0)

    // the frog: without the image file the page differs
    const m2 = createLivePreviewManager({
      dockerClient: docker(),
      image,
      timeoutMs: 60000,
    })
    const ids2 = {
      userId: 'it-user2',
      projectId: 'it-project2',
      sessionId: 'it-session2',
    }
    t.after(async () => {
      await m2.closeSession(ids2).catch(() => {})
      await m2.close()
    })
    const ev2 = { state: null }
    await m2.subscribe(ids2, ({ event, data }) => {
      if (event === 'state') ev2.state = data
    })
    const noImage = projectFiles().filter(f => f.path !== 'frog.jpg')
    await m2.putFiles(ids2, { root: 'main.tex', files: noImage })
    const bare = await m2.getPage(ids2, {
      page: 0,
      rev: ev2.state.revision,
      w: 1200,
    })
    console.log('# page 0 with frog', frogSize, 'without', bare.bytes.length)
    assert.notEqual(
      bare.bytes.length,
      frogSize,
      'frog.jpg changes the rendering'
    )
  }
)
