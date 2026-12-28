import { expect } from 'chai'
import sinon from 'sinon'
import { Text } from '@codemirror/state'
import { isStaleError } from '../../../../frontend/js/components/texpresso-viewer/types'
import { fnv1a32 } from '../../../../frontend/js/components/texpresso-viewer/edits'
import { FakeEventSource } from '../../helpers/fake-event-source'
import {
  EDIT_RATE_LIMIT_RETRY_MS,
  MAX_EDITS_PER_BATCH,
  RESYNC_SETTLE_MS,
  BUSY_RETRY_DELAYS_MS,
  MIN_EDIT_GAP_MS,
  MAX_DIVERGENCES,
  DEGRADED_SNAPSHOT_MS,
  LIMIT_RETRY_MAX_MS,
  LIMIT_RETRY_MIN_MS,
  MAX_LIMIT_RETRIES,
  TexpressoSession,
  SessionStaleError,
  type SessionFile,
} from '../../../../frontend/js/components/texpresso-viewer/texpresso-session'

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  })

const sleep = (ms: number) => new Promise(r => setTimeout(r, ms))
const doc = Text.of(['hello'])

describe('TexpressoSession', function () {
  let fetchStub: sinon.SinonStub
  let files: SessionFile[]
  let session: TexpressoSession

  const calls = (suffix: string, method?: string) =>
    fetchStub.getCalls().filter(c => {
      const url = String(c.args[0])
      return (
        url.endsWith(suffix) &&
        (!method || (c.args[1]?.method ?? 'GET') === method)
      )
    })

  const edit = (text: string, col = 0) => ({
    from: [0, col] as [number, number],
    to: [0, col] as [number, number],
    text,
  })
  const bodies = () =>
    calls('/edits', 'POST').map(c => JSON.parse(c.args[1].body))
  const putBodies = () =>
    calls('/files', 'PUT').map(c => JSON.parse(c.args[1].body))

  // This sinon has no tickAsync: advance 1 ms at a time and let real
  // promise/IO callbacks (fetch stub, Response.json) run in between.
  let clock: sinon.SinonFakeTimers
  const settle = async () => {
    for (let i = 0; i < 8; i++) await new Promise(r => setImmediate(r))
  }
  const tick = async (ms: number) => {
    await settle()
    for (let i = 0; i < ms; i++) {
      clock.tick(1)
      await settle()
    }
  }

  beforeEach(function () {
    FakeEventSource.instances = []
    files = [{ path: 'main.tex', kind: 'doc' }]
    fetchStub = sinon.stub().callsFake(async (url: string, init: any) => {
      if (init?.method === 'POST' && url.endsWith('/edits'))
        return json({ sequence: 5 })
      return json({ need: [] })
    })
    session = new TexpressoSession({
      projectId: 'p1',
      csrfToken: 'csrf',
      sessionId: 's1',
      getFiles: () => files,
      fetchImpl: fetchStub as any,
      EventSourceImpl: FakeEventSource as any,
    })
  })
  afterEach(function () {
    session.close()
  })

  it('opens the event stream, PUTs the files and tracks state', async function () {
    session.start()
    const es = FakeEventSource.instances[0]
    expect(es.url).to.equal('/project/p1/live-preview/s1/events')
    await sleep(0)
    const [put] = calls('/files', 'PUT')
    expect(put.args[1].headers['X-CSRF-Token']).to.equal('csrf')
    expect(JSON.parse(put.args[1].body)).to.deep.equal({ files })
    es.emit('ready', { capabilities: {} })
    es.emit('state', {
      revision: 3,
      sequence: 1,
      pageCount: 2,
      complete: false,
      pageSizes: [[612, 792]],
    })
    expect(session.getState()).to.include({
      status: 'ready',
      revision: 3,
      pageCount: 2,
      complete: false,
    })
    es.emit('invalidated', { revision: 4 })
    expect(session.getState().invalidated).to.equal(true)
    expect(session.getState().revision).to.equal(4)
    // only one PUT: ready does not repeat a successful sync
    expect(calls('/files', 'PUT')).to.have.length(1)
  })

  it('keeps the page count while the engine re-discovers pages, then follows it when complete', async function () {
    session.start()
    const es = FakeEventSource.instances[0]
    es.emit('state', {
      revision: 3,
      pageCount: 3,
      complete: true,
      pageSizes: [
        [612, 792],
        [612, 792],
        [612, 792],
      ],
    })
    // restart / rerun pass / edit: 0, 1, 2 pages before complete
    for (const [revision, pageCount] of [
      [4, 0],
      [4, 1],
      [4, 2],
    ]) {
      es.emit('state', {
        revision,
        pageCount,
        complete: false,
        pageSizes: [[612, 792]],
      })
      expect(session.getState()).to.include({
        revision,
        pageCount: 3,
        complete: false,
      })
      expect(session.getState().pageSizes).to.have.length(3)
    }
    es.emit('state', { revision: 4, pageCount: 3, complete: false })
    expect(session.getState().pageCount).to.equal(3)
    // a growing document is followed immediately
    es.emit('state', { revision: 5, pageCount: 4, complete: false })
    expect(session.getState().pageCount).to.equal(4)
    // a shrunken document once complete
    es.emit('state', {
      revision: 5,
      pageCount: 2,
      complete: true,
      pageSizes: [
        [1, 1],
        [1, 1],
      ],
    })
    expect(session.getState()).to.include({ pageCount: 2, complete: true })
    expect(session.getState().pageSizes).to.have.length(2)
  })

  it('re-PUTs files after tree changes, but not when unchanged', async function () {
    session.start()
    await sleep(0)
    await session.syncFiles()
    expect(calls('/files', 'PUT')).to.have.length(1)
    files = [...files, { path: 'img/a.png', kind: 'binary', hash: 'h' }]
    await session.syncFiles()
    expect(calls('/files', 'PUT')).to.have.length(2)
  })

  describe('edit flushing', function () {
    /** edit POSTs wait on `gates` in order; once exhausted they answer at once */
    const gateEdits = (gates: Array<Promise<void>>, sequence = () => 5) => {
      let n = 0
      fetchStub.callsFake(async (url: string, init: any) => {
        if (init?.method === 'POST' && url.endsWith('/edits')) {
          const gate = gates[n++]
          if (gate) await gate
          return json({ sequence: sequence() })
        }
        return json({ need: [] })
      })
    }

    const open = async (sequence = 2) => {
      session.start()
      await tick(0)
      FakeEventSource.instances[0].emit('state', { revision: 1, sequence })
    }

    beforeEach(function () {
      clock = sinon.useFakeTimers({
        toFake: ['setTimeout', 'clearTimeout', 'Date'],
      })
    })
    afterEach(function () {
      clock.restore()
    })

    it('sends immediately (next microtask) when idle', async function () {
      await open()
      session.sendEdits('main.tex', [edit('a')], doc)
      expect(calls('/edits')).to.have.length(0)
      await tick(0)
      const sent = bodies()
      expect(sent).to.have.length(1)
      expect(sent[0].doc).to.equal('main.tex')
      expect(sent[0].baseSeq).to.equal(2)
      expect(sent[0].hash).to.equal(undefined)
      expect(session.getState().sequence).to.equal(5)
    })

    it('keeps the edits of one burst in a single POST', async function () {
      await open()
      session.sendEdits('main.tex', [edit('a')], doc)
      session.sendEdits('main.tex', [edit('b', 1)], doc)
      session.sendEdits('main.tex', [edit('c', 2)], doc)
      await tick(0)
      const sent = bodies()
      expect(sent).to.have.length(1)
      expect(sent[0].edits.map((e: any) => e.text)).to.deep.equal([
        'a',
        'b',
        'c',
      ])
    })

    it('coalesces edits while a POST is in flight and sends them when it completes', async function () {
      let release!: () => void
      gateEdits([new Promise<void>(r => (release = r))])
      await open()
      session.sendEdits('main.tex', [edit('a')], doc)
      await tick(0)
      for (const ch of 'bcdef') {
        session.sendEdits('main.tex', [edit(ch, 1)], doc)
        await tick(50)
      }
      expect(bodies()).to.have.length(1)
      release()
      await tick(0)
      const sent = bodies()
      expect(sent).to.have.length(2)
      expect(sent[1].edits.map((e: any) => e.text)).to.deep.equal([
        'b',
        'c',
        'd',
        'e',
        'f',
      ])
      // the follow-up carries the sequence returned by the first POST
      expect(sent[1].baseSeq).to.equal(5)
    })

    it('never has two edit POSTs in flight and chains baseSeq', async function () {
      let seq = 10
      let inFlight = 0
      let maxInFlight = 0
      fetchStub.callsFake(async (url: string, init: any) => {
        if (init?.method === 'POST' && url.endsWith('/edits')) {
          inFlight++
          maxInFlight = Math.max(maxInFlight, inFlight)
          await new Promise(r => setTimeout(r, 30))
          inFlight--
          return json({ sequence: ++seq })
        }
        return json({ need: [] })
      })
      await open(10)
      for (let i = 0; i < 20; i++) {
        session.sendEdits('main.tex', [edit('x', i)], doc)
        await tick(5)
      }
      await tick(200)
      expect(maxInFlight).to.equal(1)
      const sent = bodies()
      sent.forEach((b, i) => expect(b.baseSeq).to.equal(10 + i))
      const total = sent.reduce((n, b) => n + b.edits.length, 0)
      expect(total).to.equal(20)
      expect(sent.length).to.be.lessThan(20)
    })

    it('spaces POST starts by MIN_EDIT_GAP_MS and coalesces in between', async function () {
      const starts: number[] = []
      fetchStub.callsFake(async (url: string, init: any) => {
        if (init?.method === 'POST' && url.endsWith('/edits')) {
          starts.push(Date.now())
          return json({ sequence: 5 })
        }
        return json({ need: [] })
      })
      await open()
      // 1 keystroke per ms: instant responses, so only the gap limits the rate
      for (let i = 0; i < 100; i++) {
        session.sendEdits('main.tex', [edit('x', i)], doc)
        await tick(1)
      }
      await tick(50)
      expect(starts.length).to.be.greaterThan(1)
      expect(starts.length).to.be.at.most(Math.ceil(100 / MIN_EDIT_GAP_MS) + 2)
      for (let i = 1; i < starts.length; i++) {
        expect(starts[i] - starts[i - 1]).to.be.at.least(MIN_EDIT_GAP_MS)
      }
      const total = bodies().reduce((n, b) => n + b.edits.length, 0)
      expect(total).to.equal(100)
    })

    it('sends the content hashes before and after each batch when the text before is known', async function () {
      await open()
      const d0 = Text.of(['hello'])
      const d1 = Text.of(['hello!'])
      const d2 = Text.of(['hello!?'])
      session.sendEdits('main.tex', [edit('!', 5)], d1, d0)
      await tick(MIN_EDIT_GAP_MS + 1)
      session.sendEdits('main.tex', [edit('?', 6)], d2, d1)
      await tick(MIN_EDIT_GAP_MS + 1)
      const sent = bodies()
      expect(sent[0].hashes).to.deep.equal({
        'main.tex': { before: fnv1a32('hello'), after: fnv1a32('hello!') },
      })
      // the next batch starts where the previous one ended
      expect(sent[1].hashes['main.tex']).to.deep.equal({
        before: fnv1a32('hello!'),
        after: fnv1a32('hello!?'),
      })
      expect(sent[0].hash).to.equal(undefined)
    })

    it('hashes the document of a coalesced batch from the text before its first and after its last change', async function () {
      await open()
      const docs = ['ab', 'abc', 'abcd'].map(t => Text.of([t]))
      session.sendEdits('main.tex', [edit('b', 1)], docs[0], Text.of(['a']))
      session.sendEdits('main.tex', [edit('c', 2)], docs[1], docs[0])
      session.sendEdits('main.tex', [edit('d', 3)], docs[2], docs[1])
      await tick(0)
      const [body] = bodies()
      expect(body.edits).to.have.length(3)
      expect(body.hashes['main.tex']).to.deep.equal({
        before: fnv1a32('a'),
        after: fnv1a32('abcd'),
      })
    })

    it('drops a batch the server reports as duplicate and adopts its sequence', async function () {
      let n = 0
      fetchStub.callsFake(async (url: string) => {
        if (url.endsWith('/edits'))
          return json(
            ++n === 1 ? { duplicate: true, sequence: 9 } : { sequence: 10 }
          )
        return json({ sequence: 2 })
      })
      await open()
      session.sendEdits(
        'main.tex',
        [edit('a')],
        Text.of(['xa']),
        Text.of(['x'])
      )
      await tick(0)
      expect(session.getState().sequence).to.equal(9)
      expect(calls('/files', 'PUT')).to.have.length(1)
      session.sendEdits(
        'main.tex',
        [edit('b')],
        Text.of(['xab']),
        Text.of(['xa'])
      )
      await tick(MIN_EDIT_GAP_MS + 1)
      expect(bodies()).to.have.length(2)
      expect(bodies()[1].baseSeq).to.equal(9)
    })

    it('never replays a rejected batch against a newer sequence once the server verifies hashes', async function () {
      fetchStub.callsFake(async (url: string, init: any) => {
        if (url.endsWith('/edits'))
          return json(
            { code: 'resync', resync: true, sequence: 7, incarnation: 'A' },
            409
          )
        return json({ sequence: 2, incarnation: 'A' })
      })
      await open()
      session.sendEdits(
        'main.tex',
        [edit('a')],
        Text.of(['xa']),
        Text.of(['x'])
      )
      await tick(RESYNC_SETTLE_MS + 60)
      expect(bodies()).to.have.length(1)
      expect(calls('/files', 'PUT')).to.have.length(2)
    })

    it('answers `diverged` with a forced snapshot, dropping the batch only afterwards', async function () {
      let release!: () => void
      let puts = 0
      fetchStub.callsFake(async (url: string, init: any) => {
        if (url.endsWith('/edits'))
          return json({ code: 'diverged', paths: ['main.tex'] }, 409)
        if (init?.method === 'PUT' && ++puts === 2)
          await new Promise<void>(r => (release = r))
        return json({ sequence: 2 })
      })
      await open()
      session.sendEdits(
        'main.tex',
        [edit('a')],
        Text.of(['xa']),
        Text.of(['x'])
      )
      await tick(RESYNC_SETTLE_MS + 5)
      expect(calls('/files', 'PUT')).to.have.length(2) // forced, in flight
      session.sendEdits(
        'main.tex',
        [edit('b')],
        Text.of(['xab']),
        Text.of(['xa'])
      )
      release()
      await tick(RESYNC_SETTLE_MS * 4 + 20)
      // the edit typed during the snapshot got another snapshot after it, no batch was sent in between
      expect(calls('/files', 'PUT')).to.have.length(3)
      expect(bodies()).to.have.length(1)
    })

    describe('forced resync with docs', function () {
      /** edits diverge once; PUTs answer `overridden` for what they carried */
      const serve = (
        opts: { gate?: Promise<void>; confirm?: boolean } = {}
      ) => {
        let diverged = false
        let puts = 0
        fetchStub.callsFake(async (url: string, init: any) => {
          if (init?.method === 'POST' && url.endsWith('/edits')) {
            if (!diverged) {
              diverged = true
              return json({ code: 'diverged', paths: ['main.tex'] }, 409)
            }
            return json({ sequence: 7 })
          }
          if (init?.method === 'PUT') {
            puts++
            const body = JSON.parse(init.body)
            if (puts === 2 && opts.gate) await opts.gate
            return json({
              sequence: 6,
              ...(opts.confirm !== false && body.docs
                ? { overridden: Object.keys(body.docs) }
                : {}),
            })
          }
          return json({ need: [] })
        })
      }

      it('sends the editor text with the forced PUT and nothing more once it is acknowledged', async function () {
        serve()
        await open()
        expect(putBodies()[0]).to.deep.equal({ files })
        session.sendEdits(
          'main.tex',
          [edit('a')],
          Text.of(['xa']),
          Text.of(['x'])
        )
        await tick(RESYNC_SETTLE_MS + 5)
        const puts = putBodies()
        expect(puts).to.have.length(2)
        expect(puts[1]).to.deep.equal({ files, docs: { 'main.tex': 'xa' } })
        await tick(RESYNC_SETTLE_MS * 40 + DEGRADED_SNAPSHOT_MS)
        expect(calls('/files', 'PUT')).to.have.length(2)
        expect(bodies()).to.have.length(1) // only the rejected batch
      })

      it('keeps the bounded loop when the reply does not confirm the override', async function () {
        serve({ confirm: false })
        await open()
        session.sendEdits(
          'main.tex',
          [edit('a')],
          Text.of(['xa']),
          Text.of(['x'])
        )
        await tick(RESYNC_SETTLE_MS + 5)
        expect(putBodies()[1].docs).to.deep.equal({ 'main.tex': 'xa' })
        // an edit typed during the unconfirmed snapshot still gets another one after it
        expect(calls('/files', 'PUT')).to.have.length(2)
      })

      it('chains the batch typed during the PUT from the text that was sent', async function () {
        let release!: () => void
        serve({ gate: new Promise<void>(r => (release = r)) })
        await open()
        const sent = Text.of(['xa'])
        session.sendEdits('main.tex', [edit('a')], sent, Text.of(['x']))
        await tick(RESYNC_SETTLE_MS + 5)
        expect(calls('/files', 'PUT')).to.have.length(2) // in flight
        const typed = Text.of(['xab'])
        session.sendEdits('main.tex', [edit('b', 2)], typed, sent)
        release()
        await tick(RESYNC_SETTLE_MS * 4 + 20)
        expect(calls('/files', 'PUT')).to.have.length(2)
        const sentBodies = bodies()
        expect(sentBodies).to.have.length(2)
        expect(sentBodies[1].edits).to.deep.equal([edit('b', 2)])
        expect(sentBodies[1].hashes['main.tex']).to.deep.equal({
          before: fnv1a32('xa'),
          after: fnv1a32('xab'),
        })
      })

      it('leaves out a doc over the per-file limit', async function () {
        serve()
        session.start()
        await tick(0)
        FakeEventSource.instances[0].emit('ready', {
          limits: { fileBytes: 4, totalBytes: 1000 },
        })
        FakeEventSource.instances[0].emit('state', {
          revision: 1,
          sequence: 2,
        })
        session.sendEdits(
          'main.tex',
          [edit('a')],
          Text.of(['xaaaaaa']),
          Text.of(['xaaaaa'])
        )
        await tick(RESYNC_SETTLE_MS + 5)
        expect(putBodies()[1]).to.deep.equal({ files })
      })
    })

    it('bounds the diverge/snapshot loop: after MAX_DIVERGENCES only throttled snapshots, and converges when the server agrees', async function () {
      let diverge = true
      fetchStub.callsFake(async (url: string) => {
        if (url.endsWith('/edits'))
          return diverge
            ? json({ code: 'diverged' }, 409)
            : json({ sequence: 5 })
        return json({ sequence: 2 })
      })
      await open()
      let text = 'x'
      const type = async (ms: number) => {
        const next = text + 'a'
        session.sendEdits(
          'main.tex',
          [edit('a', text.length)],
          Text.of([next]),
          Text.of([text])
        )
        text = next
        await tick(ms)
      }
      for (let i = 0; i < 40; i++) await type(500)
      const posts = bodies().length
      const puts = calls('/files', 'PUT').length
      // 40 keystrokes over 20 s: the first MAX_DIVERGENCES batches are rejected, then one
      // snapshot per DEGRADED_SNAPSHOT_MS at most (plus one probing batch after each)
      const cycles = Math.ceil(20_000 / DEGRADED_SNAPSHOT_MS)
      expect(posts).to.be.at.most(MAX_DIVERGENCES + cycles)
      expect(posts).to.be.below(20)
      expect(puts).to.be.below(20)
      expect(session.getState().status).to.not.equal('error')
      // the server catches up (ShareJS delivered): batches work again and the streak ends
      diverge = false
      for (let i = 0; i < 6; i++) await type(DEGRADED_SNAPSHOT_MS + 200)
      await type(MIN_EDIT_GAP_MS + 1)
      const after = bodies().length
      await type(MIN_EDIT_GAP_MS + 1)
      expect(bodies().length).to.be.greaterThan(after)
    })

    describe('incarnation', function () {
      const sseState = (patch: any) =>
        FakeEventSource.instances[0].emit('state', patch)

      it('adopts a recreated session that restarted at generation 1 (lower generation, new incarnation)', async function () {
        let serverInc = 'A'
        fetchStub.callsFake(async (url: string) =>
          json({
            sequence: url.endsWith('/edits') ? 10 : 9,
            incarnation: serverInc,
          })
        )
        session.start()
        await tick(0)
        const es = FakeEventSource.instances[0]
        es.emit('ready', { incarnation: 'A', generation: 2 })
        es.emit('state', {
          incarnation: 'A',
          generation: 2,
          revision: 9,
          sequence: 9,
        })
        expect(session.getState()).to.include({ generation: 2, revision: 9 })
        const oldEpoch = session.getState().epoch
        serverInc = 'B'
        es.transportError(false)
        await tick(600)
        const es2 = FakeEventSource.instances[1]
        es2.open()
        await tick(0)
        // recreated server session: generation back to 1, revision 1
        es2.emit('ready', { incarnation: 'B', generation: 1 })
        es2.emit('state', {
          incarnation: 'B',
          generation: 1,
          revision: 1,
          sequence: 1,
        })
        const state = session.getState()
        expect(state.generation).to.equal(1)
        expect(state.sequence).to.equal(1)
        expect(state.revision).to.be.greaterThan(9)
        expect(state.epoch).to.not.equal(oldEpoch)
        expect(state.status).to.equal('ready')
        // pages are requested for the new generation
        fetchStub.callsFake(
          async () =>
            new Response(new Uint8Array([1]), {
              headers: {
                'X-TP-Bounds': '[0,0,1,1]',
                'X-TP-Generation': '1',
                'X-TP-Incarnation': 'B',
              },
            })
        )
        await session.requestPage(0, 100, {
          signal: new AbortController().signal,
          revision: state.revision,
          dark: false,
          epoch: state.epoch,
        })
        expect(String(fetchStub.lastCall.args[0])).to.include('gen=1')
      })

      it('treats a new incarnation with the same generation as a fresh session: sequence reset, forced snapshot, aux again', async function () {
        session.start()
        await tick(0)
        const es = FakeEventSource.instances[0]
        es.emit('state', {
          incarnation: 'A',
          generation: 1,
          revision: 3,
          sequence: 8,
        })
        session.refreshAux({ buildId: 'b1' })
        await tick(0)
        expect(calls('/aux')).to.have.length(1)
        expect(session.getState().sequence).to.be.at.least(8)
        const epoch = session.getState().epoch
        const puts = calls('/files', 'PUT').length
        es.emit('state', {
          incarnation: 'B',
          generation: 1,
          revision: 1,
          sequence: 1,
        })
        await tick(0)
        expect(session.getState().sequence).to.equal(1)
        expect(session.getState().epoch).to.not.equal(epoch)
        expect(calls('/files', 'PUT')).to.have.length(puts + 1)
        expect(calls('/aux')).to.have.length(2)
      })

      it('ignores events and answers of an incarnation it already left, and tolerates a missing one', async function () {
        session.start()
        await tick(0)
        const es = FakeEventSource.instances[0]
        es.emit('state', {
          incarnation: 'A',
          generation: 1,
          revision: 3,
          sequence: 4,
        })
        es.emit('state', {
          incarnation: 'B',
          generation: 1,
          revision: 1,
          sequence: 1,
        })
        es.emit('state', {
          incarnation: 'A',
          generation: 1,
          revision: 9,
          sequence: 20,
        })
        expect(session.getState().sequence).to.equal(1)
        // no incarnation: unchanged
        es.emit('state', { generation: 1, revision: 2, sequence: 2 })
        expect(session.getState().sequence).to.equal(2)
        expect(session.getState().epoch).to.include(':B:')
      })

      it('a late edit answer of the old incarnation neither errors nor moves the sequence', async function () {
        let release!: () => void
        let serverInc = 'A'
        const gate = new Promise<void>(r => (release = r))
        fetchStub.callsFake(async (url: string, init: any) => {
          if (url.endsWith('/edits')) {
            await gate
            return json({ sequence: 50, incarnation: 'A' })
          }
          return json({ sequence: 1, incarnation: serverInc })
        })
        await open(2)
        sseState({ incarnation: 'A', generation: 1, sequence: 2 })
        session.sendEdits(
          'main.tex',
          [edit('a')],
          Text.of(['xa']),
          Text.of(['x'])
        )
        await tick(0)
        serverInc = 'B'
        sseState({ incarnation: 'B', generation: 1, sequence: 1 })
        release()
        await tick(20)
        expect(session.getState().sequence).to.equal(1)
        expect(session.getState().status).to.not.equal('error')
      })
    })

    describe('suspension', function () {
      const suspend = async () => {
        session.start()
        await tick(0)
        FakeEventSource.instances[0].emit('state', {
          revision: 1,
          sequence: 1,
        })
        FakeEventSource.instances[0].emit('closed', { reason: 'evicted' })
      }

      it('a file tree or root change after eviction triggers no request until demand', async function () {
        await suspend()
        const before = fetchStub.callCount
        files = [...files, { path: 'a.tex', kind: 'doc' }]
        session.scheduleFilesSync()
        await session.syncFiles()
        session.refreshAux({ buildId: 'b9' })
        await tick(5000)
        expect(fetchStub.callCount).to.equal(before)
        // demand: one snapshot including the change
        session.demand()
        await tick(0)
        const put = calls('/files', 'PUT').at(-1)!
        expect(JSON.parse(put.args[1].body).files).to.have.length(2)
        expect(calls('/files', 'PUT')).to.have.length(2)
      })

      it('cancels a pending busy retry when the session is suspended', async function () {
        fetchStub.callsFake(async (_url: string, init: any) =>
          init?.method === 'PUT' ? json({ code: 'busy' }, 429) : json({})
        )
        session.start()
        await tick(0)
        expect(calls('/files', 'PUT')).to.have.length(1)
        FakeEventSource.instances[0].emit('closed', { reason: 'idle' })
        await tick(BUSY_RETRY_DELAYS_MS.reduce((a, b) => a + b, 0) + 100)
        expect(calls('/files', 'PUT')).to.have.length(1)
        expect(session.getState().status).to.equal('suspended')
      })
    })

    it('re-sends the batch in order after a 429 without an error state', async function () {
      let rejected = false
      fetchStub.callsFake(async (url: string, init: any) => {
        if (init?.method === 'POST' && url.endsWith('/edits')) {
          if (!rejected) {
            rejected = true
            return json({ message: 'Too many edit batches' }, 429)
          }
          return json({ sequence: 6 })
        }
        return json({ need: [] })
      })
      await open()
      session.sendEdits('main.tex', [edit('a')], doc)
      await tick(0)
      session.sendEdits('main.tex', [edit('b', 1)], doc)
      await tick(EDIT_RATE_LIMIT_RETRY_MS + 5)
      const sent = bodies()
      expect(sent).to.have.length(2)
      expect(sent[1].baseSeq).to.equal(2)
      expect(sent[1].edits.map((e: any) => e.text)).to.deep.equal(['a', 'b'])
      expect(session.getState().status).to.not.equal('error')
      expect(session.getState().sequence).to.equal(6)
    })

    it('re-syncs files on a 409 that offers no newer sequence', async function () {
      fetchStub.callsFake(async (url: string) =>
        url.endsWith('/edits') ? json({ resync: true }, 409) : json({})
      )
      await open()
      session.sendEdits('main.tex', [edit('a')], doc)
      await tick(RESYNC_SETTLE_MS + 60)
      expect(calls('/files', 'PUT')).to.have.length(2)
      expect(session.getState().status).to.not.equal('error')
    })

    it('starts a new session on 410 and drops the pending edits', async function () {
      fetchStub.callsFake(async (url: string, init: any) => {
        if (url.endsWith('/edits')) return json({ message: 'gone' }, 410)
        return json({ need: [] })
      })
      await open()
      const before = session.sessionId
      session.sendEdits('main.tex', [edit('a')], doc)
      await tick(0)
      expect(session.sessionId).to.not.equal(before)
      expect(session.getState().status).to.not.equal('error')
      expect(bodies()).to.have.length(1)
      await tick(100)
      // nothing is re-sent to the new session
      expect(bodies()).to.have.length(1)
    })

    it('does not send edits before the first file sync completed', async function () {
      let release!: () => void
      fetchStub.callsFake(
        (url: string) =>
          new Promise(resolve => {
            release = () => resolve(json({}))
          })
      )
      session.start()
      session.sendEdits('main.tex', [edit('a')], doc)
      await tick(50)
      expect(calls('/edits')).to.have.length(0)
      release()
    })
  })

  it('requests pages with revision, width and dark flag and parses headers', async function () {
    const bytes = new Uint8Array([1, 2, 3])
    fetchStub.callsFake(
      async () =>
        new Response(bytes, {
          headers: {
            'Content-Type': 'image/svg+xml; charset=utf-8',
            'X-TP-Bounds': '[0,0,612,792]',
            'X-TP-Links': JSON.stringify([{ bounds: [0, 0, 1, 1], uri: '#a' }]),
          },
        })
    )
    const controller = new AbortController()
    const page = await session.requestPage(2, 800, {
      signal: controller.signal,
      revision: 7,
      dark: true,
    })
    const [url, init] = fetchStub.firstCall.args
    expect(url).to.equal(
      '/project/p1/live-preview/s1/page/2?rev=7&gen=0&w=800&dark=1'
    )
    expect(init.signal).to.equal(controller.signal)
    expect(init.credentials).to.equal('same-origin')
    expect(page.mime).to.equal('image/svg+xml')
    expect(page.bounds).to.deep.equal([0, 0, 612, 792])
    expect(page.links).to.have.length(1)
    expect(new Uint8Array(page.bytes as ArrayBuffer)).to.deep.equal(bytes)
  })

  it('retries a 409 page request with the latest revision', async function () {
    session.start()
    await sleep(0)
    FakeEventSource.instances[0].emit('state', { revision: 9 })
    fetchStub.reset()
    fetchStub.onFirstCall().resolves(new Response(null, { status: 409 }))
    fetchStub.onSecondCall().resolves(
      new Response(new Uint8Array([1]), {
        headers: { 'Content-Type': 'image/png', 'X-TP-Bounds': '[0,0,1,1]' },
      })
    )
    const page = await session.requestPage(0, 100, {
      signal: new AbortController().signal,
      revision: 8,
      dark: false,
    })
    expect(String(fetchStub.secondCall.args[0])).to.contain('rev=9')
    expect(page.mime).to.equal('image/png')
  })

  it('posts inverse and forward requests', async function () {
    fetchStub.callsFake(async (url: string) =>
      url.endsWith('/inverse')
        ? json({ file: 'main.tex', line: 12 })
        : json({ page: 1, x: 10, y: 20, rects: [] })
    )
    session.start()
    await sleep(0)
    FakeEventSource.instances[0].emit('state', { revision: 4 })
    expect(await session.inverse(0, 1, 2)).to.deep.equal({
      file: 'main.tex',
      line: 12,
    })
    expect(JSON.parse(calls('/inverse')[0].args[1].body)).to.deep.equal({
      rev: 4,
      gen: 0,
      page: 0,
      x: 1,
      y: 2,
    })
    const forward = await session.forward('main.tex', 3, 1)
    expect(forward.page).to.equal(1)
  })

  it('reconnects with backoff when the stream is refused', async function () {
    const clock = sinon.useFakeTimers({
      toFake: ['setTimeout', 'clearTimeout'],
    })
    try {
      session.start()
      const first = FakeEventSource.instances[0]
      first.readyState = 2
      first.onerror?.()
      expect(FakeEventSource.instances).to.have.length(1)
      clock.tick(600)
      expect(FakeEventSource.instances).to.have.length(2)
    } finally {
      clock.restore()
    }
  })

  describe('limit refusals (429 on the event stream or PUT /files)', function () {
    let timers: sinon.SinonFakeTimers
    beforeEach(function () {
      timers = sinon.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    })
    afterEach(function () {
      timers.restore()
    })
    const refuse = async (
      es: FakeEventSource,
      code: string,
      retryAfter: number | null = null
    ) => {
      es.emit('closed', {
        reason: 'limit',
        code,
        retryAfter,
        message: `server says ${code}`,
      })
      await settle()
    }

    it('shows the limit, waits at least the minimum and backs off between refusals', async function () {
      session.start()
      await refuse(FakeEventSource.instances[0], 'user-capacity')
      expect(FakeEventSource.instances[0].closed).to.equal(true)
      expect(session.getState()).to.include({
        status: 'error',
        errorCode: 'user-capacity',
        error: 'server says user-capacity',
      })
      timers.tick(LIMIT_RETRY_MIN_MS - 1)
      await settle()
      expect(FakeEventSource.instances).to.have.length(1)
      timers.tick(1)
      expect(FakeEventSource.instances).to.have.length(2)
      // refused again: the wait doubles
      await refuse(FakeEventSource.instances[1], 'user-capacity')
      timers.tick(2 * LIMIT_RETRY_MIN_MS - 1)
      expect(FakeEventSource.instances).to.have.length(2)
      timers.tick(1)
      expect(FakeEventSource.instances).to.have.length(3)
      // success clears the error and the backoff
      FakeEventSource.instances[2].emit('ready', { generation: 1 })
      expect(session.getState().status).to.equal('ready')
      expect(session.getState().errorCode).to.equal(undefined)
      expect(session.getState().error).to.equal(undefined)
      await refuse(FakeEventSource.instances[2], 'user-capacity')
      timers.tick(LIMIT_RETRY_MIN_MS)
      expect(FakeEventSource.instances).to.have.length(4)
    })

    it('honours Retry-After when it is longer than the backoff, capped at the maximum', async function () {
      session.start()
      await refuse(FakeEventSource.instances[0], 'start-rate-limited', 30)
      expect(session.getState().errorCode).to.equal('start-rate-limited')
      timers.tick(29_999)
      expect(FakeEventSource.instances).to.have.length(1)
      timers.tick(1)
      expect(FakeEventSource.instances).to.have.length(2)
      await refuse(FakeEventSource.instances[1], 'capacity', 3600)
      timers.tick(LIMIT_RETRY_MAX_MS - 1)
      expect(FakeEventSource.instances).to.have.length(2)
      timers.tick(1)
      expect(FakeEventSource.instances).to.have.length(3)
    })

    it('stops retrying by itself after MAX_LIMIT_RETRIES', async function () {
      session.start()
      for (let i = 0; i <= MAX_LIMIT_RETRIES; i++) {
        await refuse(FakeEventSource.instances[i], 'capacity')
        timers.tick(LIMIT_RETRY_MAX_MS)
      }
      expect(FakeEventSource.instances).to.have.length(MAX_LIMIT_RETRIES + 1)
      expect(session.getState()).to.include({
        status: 'error',
        errorCode: 'capacity',
      })
    })

    it('a refused connection reconnects as before and sends no extra request', async function () {
      session.start()
      const es = FakeEventSource.instances[0]
      es.readyState = 2
      es.onerror?.()
      await settle()
      expect(calls('/events')).to.have.length(0)
      expect(session.getState().status).to.not.equal('error')
      timers.tick(600)
      expect(FakeEventSource.instances).to.have.length(2)
    })

    it('does not retry PUT /files after a limit and reports it with its code', async function () {
      fetchStub.callsFake(async (url: string, init: any) =>
        init?.method === 'PUT'
          ? json({ code: 'start-rate-limited', message: 'slow down' }, 429)
          : json({ need: [] })
      )
      session.start()
      await settle()
      timers.tick(10_000)
      await settle()
      expect(calls('/files', 'PUT')).to.have.length(1)
      expect(session.getState()).to.include({
        status: 'error',
        error: 'slow down',
        errorCode: 'start-rate-limited',
      })
    })
  })

  it('surfaces server errors and closes with a keepalive POST', async function () {
    session.start()
    await sleep(0)
    FakeEventSource.instances[0].emit('error', { code: 'x', message: 'boom' })
    expect(session.getState()).to.include({ status: 'error', error: 'boom' })
    session.close()
    const [url, init] = calls('/close')[0].args
    expect(url).to.equal('/project/p1/live-preview/s1/close')
    expect(init.keepalive).to.equal(true)
    expect(init.headers['X-CSRF-Token']).to.equal('csrf')
    expect(FakeEventSource.instances[0].closed).to.equal(true)
  })

  describe('refreshAux', function () {
    const auxCalls = () => calls('/aux', 'POST')
    const bodyOf = (c: any) => JSON.parse(c.args[1].body)

    it('waits for the first file sync, then sends once per build', async function () {
      let releasePut: () => void = () => {}
      fetchStub.callsFake(async (url: string, init: any) => {
        if (init?.method === 'PUT')
          await new Promise<void>(r => (releasePut = r))
        return json({ restarted: true, sequence: 1 })
      })
      session.start()
      session.refreshAux({ buildId: 'b1', clsiServerId: 'c1' })
      await sleep(0)
      expect(auxCalls()).to.have.length(0)
      releasePut()
      await sleep(0)
      expect(auxCalls()).to.have.length(1)
      expect(String(auxCalls()[0].args[0])).to.equal(
        '/project/p1/live-preview/s1/aux'
      )
      expect(bodyOf(auxCalls()[0])).to.deep.equal({
        buildId: 'b1',
        clsiServerId: 'c1',
      })
      session.refreshAux({ buildId: 'b1', clsiServerId: 'c1' })
      await sleep(0)
      expect(auxCalls()).to.have.length(1)
      session.refreshAux({ buildId: 'b2' })
      await sleep(0)
      expect(auxCalls()).to.have.length(2)
      expect(bodyOf(auxCalls()[1])).to.deep.equal({ buildId: 'b2' })
    })

    it('treats a second ready and invalidated/state on the same session as normal', async function () {
      session.start()
      await sleep(0)
      const es = FakeEventSource.instances[0]
      es.emit('ready', {})
      es.emit('state', { revision: 1, pageCount: 2 })
      session.refreshAux({ buildId: 'b1' })
      await sleep(0)
      es.emit('invalidated', { revision: 2 })
      es.emit('ready', {})
      es.emit('state', { revision: 2, pageCount: 2 })
      expect(FakeEventSource.instances).to.have.length(1)
      expect(session.sessionId).to.equal('s1')
      expect(session.getState()).to.include({ status: 'ready', pageCount: 2 })
      expect(session.getState().error).to.equal(undefined)
      await sleep(0)
      expect(calls('/files', 'PUT')).to.have.length(1)
      expect(auxCalls()).to.have.length(1)
    })

    it('re-sends the latest build to a replacement session', async function () {
      session.start()
      await sleep(0)
      session.refreshAux({ buildId: 'b1' })
      await sleep(0)
      expect(auxCalls()).to.have.length(1)
      FakeEventSource.instances[0].emit('closed', { reason: 'clsi-lost' })
      await sleep(0)
      await sleep(0)
      expect(auxCalls()).to.have.length(2)
      expect(String(auxCalls()[1].args[0])).to.contain(session.sessionId)
      expect(bodyOf(auxCalls()[1])).to.deep.equal({ buildId: 'b1' })
    })

    it('restarts on 410 and re-sends for the latest build', async function () {
      let first = true
      fetchStub.callsFake(async (url: string, init: any) => {
        if (url.endsWith('/aux') && first) {
          first = false
          return json({ message: 'gone' }, 410)
        }
        return json({})
      })
      session.start()
      await sleep(0)
      session.refreshAux({ buildId: 'b1' })
      await sleep(0)
      await sleep(0)
      expect(FakeEventSource.instances).to.have.length(2)
      expect(session.sessionId).to.not.equal('s1')
      // the pending build was re-sent to the new session on its own
      expect(auxCalls()).to.have.length(2)
      session.refreshAux({ buildId: 'b2' })
      await sleep(0)
      await sleep(0)
      const aux = auxCalls()
      expect(aux).to.have.length(3)
      expect(String(aux[1].args[0])).to.contain(session.sessionId)
      expect(bodyOf(aux[1])).to.deep.equal({ buildId: 'b1' })
      expect(bodyOf(aux[2])).to.deep.equal({ buildId: 'b2' })
      expect(session.getState().status).to.not.equal('error')
    })

    it('does not put the session into error when /aux fails otherwise', async function () {
      fetchStub.callsFake(async (url: string) =>
        url.endsWith('/aux') ? json({ message: 'nope' }, 500) : json({})
      )
      session.start()
      await sleep(0)
      session.refreshAux({ buildId: 'b1' })
      await sleep(0)
      expect(session.getState().status).to.not.equal('error')
    })
  })

  describe('transparent recovery', function () {
    const urlsOf = (suffix: string) =>
      fetchStub
        .getCalls()
        .map(c => String(c.args[0]))
        .filter(u => u.endsWith(suffix))

    for (const reason of ['engine-exited', 'clsi-lost', 'shutdown']) {
      it(`silently starts a new session on closed(${reason})`, async function () {
        session.start()
        await sleep(0)
        const first = FakeEventSource.instances[0]
        first.emit('state', { revision: 4, sequence: 2, pageCount: 3 })
        first.emit('closed', { reason })
        expect(first.closed).to.equal(true)
        expect(FakeEventSource.instances).to.have.length(2)
        expect(session.sessionId).to.not.equal('s1')
        const second = FakeEventSource.instances[1]
        expect(second.url).to.equal(
          `/project/p1/live-preview/${session.sessionId}/events`
        )
        // pages stay, no error shown
        expect(session.getState()).to.include({
          status: 'connecting',
          pageCount: 3,
          revision: 4,
          sequence: 0,
        })
        await sleep(0)
        expect(urlsOf('/files')).to.have.length(2)
        expect(urlsOf('/files')[1]).to.contain(session.sessionId)
        // the revision keeps growing across the restart
        second.emit('state', { revision: 1, sequence: 0, pageCount: 3 })
        expect(session.getState()).to.include({ status: 'ready', revision: 5 })
        const page = session.requestPage(0, 600, { revision: 5, dark: false })
        await page.catch(() => {})
        expect(urlsOf('').pop()).to.contain('rev=1&')
      })
    }

    for (const reason of ['closed', 'something-new']) {
      it(`does not restart on closed(${reason})`, async function () {
        session.start()
        FakeEventSource.instances[0].emit('closed', { reason })
        await sleep(30)
        expect(FakeEventSource.instances).to.have.length(1)
        expect(session.getState().status).to.equal('error')
      })
    }

    it('shows a notice instead of restarting when replaced', async function () {
      session.start()
      FakeEventSource.instances[0].emit('state', { revision: 1, pageCount: 2 })
      FakeEventSource.instances[0].emit('closed', { reason: 'replaced' })
      expect(FakeEventSource.instances).to.have.length(1)
      expect(session.getState()).to.include({
        status: 'replaced',
        pageCount: 2,
      })
      expect(FakeEventSource.instances[0].closed).to.equal(true)
    })

    it('treats superseded (stream cap) like replaced and never reconnects', async function () {
      session.start()
      FakeEventSource.instances[0].emit('state', { revision: 1, pageCount: 2 })
      FakeEventSource.instances[0].emit('closed', { reason: 'superseded' })
      await sleep(30)
      expect(FakeEventSource.instances).to.have.length(1)
      expect(session.getState().status).to.equal('replaced')
      expect(FakeEventSource.instances[0].closed).to.equal(true)
    })

    it('restarts on a 410 from page, inverse and forward', async function () {
      fetchStub.callsFake(async (url: string) =>
        /\/(page\/\d|inverse|forward)/.test(url) ? json({}, 410) : json({})
      )
      session.start()
      await sleep(0)
      const ids = [session.sessionId]
      const first = session
        .requestPage(0, 600, { revision: 0, dark: false })
        .catch(() => {})
      await sleep(5)
      FakeEventSource.instances.at(-1)!.emit('state', { revision: 1 })
      await first
      expect(FakeEventSource.instances).to.have.length(2)
      ids.push(session.sessionId)
      await session.inverse(0, 1, 1).catch(() => {})
      expect(FakeEventSource.instances).to.have.length(3)
      ids.push(session.sessionId)
      await session.forward('main.tex', 1).catch(() => {})
      expect(FakeEventSource.instances).to.have.length(4)
      expect(new Set([...ids, session.sessionId]).size).to.equal(4)
    })

    it('rejects a page request that hit a 410 as stale; the new epoch asks again', async function () {
      let calls410 = 0
      fetchStub.callsFake(async (url: string) => {
        if (url.includes('/page/') && calls410++ === 0) return json({}, 410)
        if (url.includes('/page/')) {
          return new Response(new Uint8Array([1, 2, 3]), {
            headers: {
              'Content-Type': 'image/png',
              'X-TP-Bounds': '[0,0,612,792]',
            },
          })
        }
        return json({})
      })
      session.start()
      await sleep(0)
      const pending = session
        .requestPage(0, 600, { revision: 0, dark: false })
        .catch(e => e)
      await sleep(5)
      expect(FakeEventSource.instances).to.have.length(2)
      FakeEventSource.instances[1].emit('state', { revision: 1, pageCount: 1 })
      expect(isStaleError(await pending)).to.equal(true)
      const image = await session.requestPage(0, 600, {
        revision: 1,
        dark: false,
        epoch: session.getState().epoch,
      })
      expect(image.mime).to.equal('image/png')
      expect(image.epoch).to.equal(session.getState().epoch)
    })

    it('does not hang a page request when the restart gives up', async function () {
      fetchStub.callsFake(async (url: string) =>
        url.includes('/page/') ? json({}, 410) : json({})
      )
      session.start()
      await sleep(0)
      const pending = session
        .requestPage(0, 600, { revision: 0, dark: false })
        .catch(e => e)
      await sleep(5)
      FakeEventSource.instances[1].emit('state', { revision: 1, pageCount: 1 })
      const result = await pending
      expect(result).to.be.instanceOf(Error)
    })

    it('restarts once when concurrent requests all get 410', async function () {
      fetchStub.callsFake(async (url: string) =>
        url.includes('/page/') ? json({}, 410) : json({})
      )
      session.start()
      await sleep(0)
      const all = Promise.all(
        [0, 1, 2].map(p =>
          session
            .requestPage(p, 600, { revision: 0, dark: false })
            .catch(() => {})
        )
      )
      await sleep(5)
      FakeEventSource.instances.at(-1)!.emit('state', { revision: 1 })
      await all
      expect(FakeEventSource.instances).to.have.length(2)
    })

    it('gives up after 3 automatic restarts per minute and recovers later', async function () {
      const clock = sinon.useFakeTimers({
        toFake: ['setTimeout', 'clearTimeout', 'Date'],
      })
      try {
        session.start()
        for (let i = 0; i < 3; i++) {
          FakeEventSource.instances
            .at(-1)!
            .emit('closed', { reason: 'clsi-lost' })
          expect(session.getState().status).to.equal('connecting')
        }
        expect(FakeEventSource.instances).to.have.length(4)
        FakeEventSource.instances
          .at(-1)!
          .emit('closed', { reason: 'clsi-lost' })
        expect(session.getState().status).to.equal('error')
        expect(FakeEventSource.instances).to.have.length(4)
      } finally {
        clock.restore()
      }
    })

    it('allows restarts again once the window passed', async function () {
      const clock = sinon.useFakeTimers({
        toFake: ['setTimeout', 'clearTimeout', 'Date'],
      })
      try {
        session.start()
        for (let i = 0; i < 3; i++) {
          FakeEventSource.instances
            .at(-1)!
            .emit('closed', { reason: 'clsi-lost' })
        }
        clock.tick(61_000)
        FakeEventSource.instances
          .at(-1)!
          .emit('closed', { reason: 'clsi-lost' })
        expect(session.getState().status).to.equal('connecting')
        expect(FakeEventSource.instances).to.have.length(5)
      } finally {
        clock.restore()
      }
    })

    it('ignores events of the replaced event stream', async function () {
      session.start()
      const first = FakeEventSource.instances[0]
      first.emit('closed', { reason: 'clsi-lost' })
      first.emit('closed', { reason: 'clsi-lost' })
      expect(FakeEventSource.instances).to.have.length(2)
    })
  })

  it('sends the etag of the shown image and discover flag, and reads etag, revision and unchanged', async function () {
    fetchStub.callsFake(
      async () =>
        new Response(new Uint8Array(), {
          headers: {
            'Content-Type': 'image/svg+xml',
            'X-TP-Bounds': '[0,0,612,792]',
            'X-TP-Revision': '5',
            'X-TP-Etag': 'tag123',
            'X-TP-Unchanged': '1',
          },
        })
    )
    const page = await session.requestPage(1, 800, {
      signal: new AbortController().signal,
      revision: 5,
      dark: false,
      have: 'tag123',
      discover: true,
    })
    expect(String(fetchStub.firstCall.args[0])).to.equal(
      '/project/p1/live-preview/s1/page/1?rev=5&gen=0&w=800&dark=0&discover=1&have=tag123'
    )
    expect(page).to.include({ unchanged: true, etag: 'tag123', revision: 5 })
  })

  describe('edit prewarming', function () {
    const prepares = () =>
      calls('/prepare', 'POST').map(c => JSON.parse(c.args[1].body))
    const pageResponse = (revision = 1) =>
      new Response(new Uint8Array([1]), {
        headers: {
          'Content-Type': 'image/png',
          'X-TP-Bounds': '[0,0,1,1]',
          'X-TP-Revision': String(revision),
        },
      })
    let prepareReply: () => unknown
    let pageGate: Promise<void> | null

    const loadPage = (revision = 1) =>
      session.requestPage(0, 100, {
        signal: new AbortController().signal,
        revision,
        dark: false,
      })

    beforeEach(async function () {
      clock = sinon.useFakeTimers({
        toFake: ['setTimeout', 'clearTimeout', 'Date'],
      })
      prepareReply = () => ({ status: 'ready', offset: 10 })
      pageGate = null
      fetchStub.callsFake(async (url: string, init: any) => {
        if (url.endsWith('/prepare')) return json(prepareReply())
        if (url.includes('/page/')) {
          if (pageGate) await pageGate
          return pageResponse(1)
        }
        if (url.endsWith('/edits')) return json({ sequence: 3 })
        return json({ need: [] })
      })
      session.start()
      await tick(0)
      const es = FakeEventSource.instances[0]
      es.emit('ready', {})
      es.emit('state', {
        revision: 1,
        sequence: 2,
        pageCount: 3,
        complete: true,
      })
      await loadPage()
    })
    afterEach(function () {
      clock.restore()
    })

    it('prepares the caret position once it has rested for 200 ms and the page has loaded', async function () {
      session.notifyCursor('main.tex', 4, 12)
      await tick(199)
      expect(prepares()).to.have.length(0)
      await tick(2)
      expect(prepares()).to.deep.equal([
        { doc: 'main.tex', line: 4, column: 12, baseSeq: 2 },
      ])
    })

    it('only the last position of a moving caret is prepared', async function () {
      session.notifyCursor('main.tex', 1, 0)
      await tick(100)
      session.notifyCursor('main.tex', 9, 3)
      await tick(150)
      expect(prepares()).to.have.length(0)
      await tick(60)
      expect(prepares().map(p => p.line)).to.deep.equal([9])
    })

    it('skips positions already prepared in this edit epoch (64 column bucket) but not other buckets', async function () {
      session.notifyCursor('main.tex', 4, 12)
      await tick(250)
      session.notifyCursor('main.tex', 4, 40)
      await tick(250)
      expect(prepares()).to.have.length(1)
      session.notifyCursor('main.tex', 4, 70)
      await tick(250)
      session.notifyCursor('main.tex', 5, 12)
      await tick(250)
      expect(prepares()).to.have.length(3)
    })

    it('an edit cancels a waiting preparation and its own cursor echo does not start one', async function () {
      session.notifyCursor('main.tex', 4, 12)
      await tick(100)
      session.sendEdits(
        'main.tex',
        [{ from: [4, 12], to: [4, 12], text: 'a' }],
        doc
      )
      // the cursor event of the edit itself (next animation frame)
      await tick(16)
      session.notifyCursor('main.tex', 4, 13)
      await tick(300)
      expect(prepares()).to.have.length(0)
      // a real caret jump later is prepared, for the new epoch
      await tick(200)
      session.notifyCursor('main.tex', 30, 0)
      await tick(300)
      expect(prepares()).to.have.length(1)
      expect(prepares()[0].baseSeq).to.equal(3)
    })

    it('waits for a page request in flight and goes right after it', async function () {
      let release!: () => void
      pageGate = new Promise<void>(r => (release = r))
      const pending = loadPage()
      await tick(0)
      session.notifyCursor('main.tex', 4, 12)
      await tick(500)
      expect(prepares()).to.have.length(0)
      release()
      await pending
      await tick(5)
      expect(prepares()).to.have.length(1)
    })

    it('does not prepare before the page of the newest revision was loaded', async function () {
      FakeEventSource.instances[0].emit('invalidated', { revision: 2 })
      FakeEventSource.instances[0].emit('state', {
        revision: 2,
        sequence: 2,
        pageCount: 3,
        complete: true,
      })
      session.notifyCursor('main.tex', 4, 12)
      await tick(500)
      expect(prepares()).to.have.length(0)
      fetchStub.callsFake(async (url: string) =>
        url.endsWith('/prepare') ? json(prepareReply()) : pageResponse(2)
      )
      await loadPage(2)
      await tick(5)
      expect(prepares()).to.have.length(1)
    })

    it('retries a busy answer a bounded number of times and ignores failures', async function () {
      prepareReply = () => ({ status: 'busy' })
      session.notifyCursor('main.tex', 4, 12)
      await tick(3000)
      expect(prepares()).to.have.length(3)
      prepareReply = () => {
        throw new Error('boom')
      }
      session.notifyCursor('main.tex', 8, 0)
      await tick(1500)
      expect(session.getState().status).to.equal('ready')
    })

    it('does nothing after close', async function () {
      session.notifyCursor('main.tex', 4, 12)
      session.close()
      await tick(500)
      expect(prepares()).to.have.length(0)
    })
  })

  describe('engine generations', function () {
    const png = (headers: Record<string, string> = {}) =>
      new Response(new Uint8Array([1, 2, 3]), {
        headers: {
          'Content-Type': 'image/png',
          'X-TP-Bounds': '[0,0,612,792]',
          ...headers,
        },
      })

    it('scopes revisions to the generation: a rollback after an engine restart is a new epoch', async function () {
      session.start()
      await sleep(0)
      const es = FakeEventSource.instances[0]
      es.emit('state', {
        revision: 30,
        sequence: 4,
        pageCount: 2,
        generation: 0,
      })
      expect(session.getState().epoch).to.equal('s1:0')
      es.emit('invalidated', { revision: -1, generation: 1 })
      es.emit('state', {
        revision: 1,
        sequence: 2,
        pageCount: 2,
        generation: 1,
      })
      const state = session.getState()
      expect(state.epoch).to.equal('s1:1')
      expect(state.generation).to.equal(1)
      // monotonic for the viewer even though the engine restarted at 1
      expect(state.revision).to.equal(31)
      expect(state.sequence).to.equal(2)
      // a request made for the old epoch is refused, one for the new epoch uses the engine-local revision
      const old = await session
        .requestPage(0, 600, { revision: 30, dark: false, epoch: 's1:0' })
        .catch(e => e)
      expect(isStaleError(old)).to.equal(true)
      fetchStub.callsFake(async () => png({ 'X-TP-Generation': '1' }))
      await session.requestPage(0, 600, {
        revision: 31,
        dark: false,
        epoch: 's1:1',
      })
      expect(String(fetchStub.lastCall.args[0])).to.contain('rev=1&gen=1&')
    })

    it('ignores events of an older generation', async function () {
      session.start()
      await sleep(0)
      const es = FakeEventSource.instances[0]
      es.emit('state', { revision: 3, pageCount: 1, generation: 2 })
      es.emit('state', { revision: 9, pageCount: 7, generation: 1 })
      expect(session.getState()).to.include({ pageCount: 1, generation: 2 })
    })

    it('rejects a delayed 200 of the old generation after its body was read', async function () {
      let release!: () => void
      const gate = new Promise<void>(r => (release = r))
      fetchStub.callsFake(async (url: string) => {
        if (!url.includes('/page/')) return json({})
        await gate
        return png()
      })
      session.start()
      await sleep(0)
      const es = FakeEventSource.instances[0]
      es.emit('state', { revision: 5, pageCount: 1, generation: 0 })
      const pending = session
        .requestPage(0, 600, { revision: 5, dark: false, epoch: 's1:0' })
        .catch(e => e)
      await sleep(0)
      es.emit('state', { revision: 1, pageCount: 1, generation: 1 })
      release()
      expect(isStaleError(await pending)).to.equal(true)
    })

    it('rejects a page answered for another generation (header)', async function () {
      fetchStub.callsFake(async (url: string) =>
        url.includes('/page/') ? png({ 'X-TP-Generation': '3' }) : json({})
      )
      session.start()
      await sleep(0)
      const result = await session
        .requestPage(0, 600, { revision: 0, dark: false })
        .catch(e => e)
      expect(isStaleError(result)).to.equal(true)
      // the server is authoritative about the newer generation
      expect(session.getState().generation).to.equal(3)
    })

    it('a 409 stale answer carrying a newer generation moves the epoch', async function () {
      fetchStub.callsFake(async () =>
        json({ code: 'stale', generation: 2 }, 409)
      )
      session.start()
      await sleep(0)
      const result = await session
        .requestPage(0, 600, { revision: 0, dark: false })
        .catch(e => e)
      expect(isStaleError(result)).to.equal(true)
      expect(session.getState().epoch).to.equal('s1:2')
    })

    it('treats a missing generation as 0', async function () {
      fetchStub.callsFake(async () => png())
      session.start()
      await sleep(0)
      FakeEventSource.instances[0].emit('state', { revision: 2, pageCount: 1 })
      const image = await session.requestPage(0, 600, {
        revision: 2,
        dark: false,
        epoch: 's1:0',
      })
      expect(image.epoch).to.equal('s1:0')
    })

    it('rejects inverse searches made on an image of another epoch', async function () {
      session.start()
      await sleep(0)
      FakeEventSource.instances[0].emit('state', {
        revision: 2,
        generation: 1,
      })
      const result = await session
        .inverse(0, 1, 2, { revision: 2, epoch: 's1:0' })
        .catch(e => e)
      expect(result).to.be.instanceOf(SessionStaleError)
      expect(calls('/inverse')).to.have.length(0)
    })

    it('fetches the revision-specific meta when the links header was truncated, keeps links when unchanged', async function () {
      fetchStub.callsFake(async (url: string) => {
        if (url.includes('/meta')) {
          return json({ links: [{ bounds: [0, 0, 1, 1], uri: '#a' }] })
        }
        if (url.includes('/page/')) {
          return png({
            'X-TP-Revision': '4',
            'X-TP-Links-Truncated': '1',
            ...(url.includes('have=') ? { 'X-TP-Unchanged': '1' } : {}),
          })
        }
        return json({})
      })
      session.start()
      await sleep(0)
      FakeEventSource.instances[0].emit('state', { revision: 4, pageCount: 1 })
      const full = await session.requestPage(0, 600, {
        revision: 4,
        dark: false,
      })
      expect(full.links).to.have.length(1)
      expect(
        fetchStub
          .getCalls()
          .filter(c => String(c.args[0]).includes('/page/0/meta?rev=4'))
      ).to.have.length(1)
      const unchanged = await session.requestPage(0, 600, {
        revision: 4,
        dark: false,
        have: 'x',
      })
      expect(unchanged.links).to.equal(undefined)
      expect(
        fetchStub.getCalls().filter(c => String(c.args[0]).includes('/meta'))
      ).to.have.length(1)
    })
  })

  describe('interrupted event stream', function () {
    it('does not treat a native transport error as a server error', async function () {
      session.start()
      await sleep(0)
      const es = FakeEventSource.instances[0]
      es.emit('state', { revision: 1, pageCount: 1 })
      es.transportError(true)
      expect(session.getState().status).to.equal('ready')
      expect(session.getState().error).to.equal(undefined)
      // a server `error` event still is one
      es.emit('error', { message: 'boom' })
      expect(session.getState().status).to.equal('error')
    })

    it('re-PUTs the files and re-sends aux when the browser reconnects', async function () {
      session.start()
      session.refreshAux({ buildId: 'b1' })
      await sleep(0)
      const es = FakeEventSource.instances[0]
      es.emit('ready', {})
      es.emit('state', { revision: 1, sequence: 1, pageCount: 1 })
      await sleep(5)
      expect(calls('/files', 'PUT')).to.have.length(1)
      expect(calls('/aux', 'POST')).to.have.length(1)
      es.transportError(true) // EventSource retries by itself
      // no `ready` comes: clsi lost the session
      es.open()
      await sleep(5)
      expect(calls('/files', 'PUT')).to.have.length(2)
      expect(calls('/aux', 'POST')).to.have.length(2)
    })

    it('also snapshots after a refused connection that is reopened by us', async function () {
      session.start()
      await sleep(0)
      FakeEventSource.instances[0].emit('state', { revision: 1, pageCount: 1 })
      await sleep(5)
      FakeEventSource.instances[0].transportError(false)
      await sleep(600)
      expect(FakeEventSource.instances).to.have.length(2)
      FakeEventSource.instances[1].open()
      await sleep(5)
      expect(calls('/files', 'PUT')).to.have.length(2)
    })

    it('does not snapshot on the first open', async function () {
      session.start()
      await sleep(0)
      FakeEventSource.instances[0].open()
      await sleep(5)
      expect(calls('/files', 'PUT')).to.have.length(1)
    })
  })

  describe('edit sequence and recovery', function () {
    const open = async (sequence = 2) => {
      session.start()
      await sleep(0)
      FakeEventSource.instances[0].emit('state', { revision: 1, sequence })
      await sleep(5)
    }

    it('never lets a delayed SSE state lower the acknowledged sequence; consumes PUT and aux answers', async function () {
      fetchStub.callsFake(async (url: string, init: any) => {
        if (init?.method === 'PUT') return json({ sequence: 9 })
        if (url.endsWith('/aux')) return json({ sequence: 12, restarted: true })
        if (url.endsWith('/edits')) return json({ sequence: 10 })
        return json({})
      })
      await open(2)
      // the PUT answered with 9
      expect(session.getState().sequence).to.equal(9)
      session.sendEdits('main.tex', [edit('a')], doc)
      await sleep(10)
      expect(bodies()[0].baseSeq).to.equal(9)
      expect(session.getState().sequence).to.equal(10)
      FakeEventSource.instances[0].emit('state', { revision: 2, sequence: 8 })
      expect(session.getState().sequence).to.equal(10)
      session.refreshAux({ buildId: 'b1' })
      await sleep(10)
      expect(session.getState().sequence).to.equal(12)
      session.sendEdits('main.tex', [edit('b')], doc)
      await sleep(30)
      expect(bodies()[1].baseSeq).to.equal(12)
    })

    it('ignores a late answer of a previous generation', async function () {
      let release!: () => void
      const gate = new Promise<void>(r => (release = r))
      fetchStub.callsFake(async (url: string, init: any) => {
        if (url.endsWith('/edits')) {
          await gate
          return json({ sequence: 40 })
        }
        return json({})
      })
      await open(2)
      session.sendEdits('main.tex', [edit('a')], doc)
      await sleep(5)
      FakeEventSource.instances[0].emit('state', {
        revision: 1,
        sequence: 3,
        generation: 1,
      })
      release()
      await sleep(10)
      expect(session.getState().sequence).to.equal(3)
    })

    it('on 409 with a newer sequence re-sends the same edits against it without dropping them', async function () {
      let first = true
      fetchStub.callsFake(async (url: string) => {
        if (url.endsWith('/edits')) {
          if (first) {
            first = false
            return json({ resync: true, sequence: 7 }, 409)
          }
          return json({ sequence: 8 })
        }
        return json({})
      })
      await open(2)
      session.sendEdits('main.tex', [edit('a')], doc)
      await sleep(40)
      const sent = bodies()
      expect(sent).to.have.length(2)
      expect(sent[1].baseSeq).to.equal(7)
      expect(sent[1].edits[0].text).to.equal('a')
      expect(calls('/files', 'PUT')).to.have.length(1)
    })

    it('keeps typing during a resync: a second snapshot starts after the last local edit', async function () {
      let release!: () => void
      let putN = 0
      fetchStub.callsFake(async (url: string, init: any) => {
        if (url.endsWith('/edits')) return json({ resync: true }, 409)
        if (init?.method === 'PUT' && ++putN === 2) {
          await new Promise<void>(r => (release = r))
        }
        return json({})
      })
      await open(2)
      session.sendEdits('main.tex', [edit('a')], doc)
      await sleep(RESYNC_SETTLE_MS + 40)
      expect(calls('/files', 'PUT')).to.have.length(2) // resync PUT in flight
      session.sendEdits('main.tex', [edit('b')], doc) // typed meanwhile
      release()
      await sleep(RESYNC_SETTLE_MS * 2 + 80)
      expect(calls('/files', 'PUT')).to.have.length(3)
      // nothing was sent on a stale base while resyncing
      expect(bodies()).to.have.length(1)
    })

    it('splits batches to the server limit, also after a 429', async function () {
      let n = 0
      fetchStub.callsFake(async (url: string) => {
        if (url.endsWith('/edits')) {
          if (n++ === 0) return json({}, 429)
          return json({ sequence: 3 + n })
        }
        return json({})
      })
      await open(2)
      const many = Array.from({ length: 600 }, (_, i) => edit(`x${i}`, i))
      session.sendEdits('main.tex', many, doc)
      await sleep(5)
      session.sendEdits(
        'main.tex',
        many.map(e => ({ ...e, text: 'y' })),
        doc
      )
      await sleep(EDIT_RATE_LIMIT_RETRY_MS + 400)
      const sent = bodies()
      expect(sent.length).to.be.greaterThan(2)
      for (const body of sent) {
        expect(body.edits.length).to.be.at.most(MAX_EDITS_PER_BATCH)
      }
      const texts = sent
        .slice(1)
        .flatMap((b: any) => b.edits.map((e: any) => e.text))
      expect(texts).to.have.length(1200)
      expect(texts.slice(0, 600)).to.deep.equal(many.map(e => e.text))
    })
  })

  describe('suspension (idle/evicted)', function () {
    for (const reason of ['idle', 'evicted']) {
      it(`does not reopen on closed(${reason}) until there is visible demand`, async function () {
        let visible = false
        session.close()
        session = new TexpressoSession({
          projectId: 'p1',
          csrfToken: 'csrf',
          sessionId: 's1',
          getFiles: () => files,
          fetchImpl: fetchStub as any,
          EventSourceImpl: FakeEventSource as any,
          isVisible: () => visible,
        })
        FakeEventSource.instances = []
        session.start()
        await sleep(0)
        const first = FakeEventSource.instances[0]
        first.emit('state', { revision: 4, pageCount: 3 })
        first.emit('closed', { reason })
        expect(session.getState().status).to.equal('suspended')
        expect(session.getState().pageCount).to.equal(3)
        expect(first.closed).to.equal(true)
        await sleep(30)
        expect(FakeEventSource.instances).to.have.length(1)
        // demand in a hidden tab waits for the tab
        session.demand()
        expect(FakeEventSource.instances).to.have.length(1)
        visible = true
        document.dispatchEvent(new Event('visibilitychange'))
        expect(FakeEventSource.instances).to.have.length(2)
        expect(session.sessionId).to.not.equal('s1')
        expect(session.getState().status).to.equal('connecting')
      })
    }

    it('an edit while suspended reopens the session in a visible tab and does not count as a crash restart', async function () {
      session.start()
      await sleep(0)
      FakeEventSource.instances[0].emit('closed', { reason: 'idle' })
      session.sendEdits(
        'main.tex',
        [{ from: [0, 0], to: [0, 0], text: 'a' }],
        doc
      )
      expect(FakeEventSource.instances).to.have.length(2)
      // suspensions never exhaust the automatic restart budget
      for (let i = 0; i < 5; i++) {
        FakeEventSource.instances.at(-1)!.emit('closed', { reason: 'evicted' })
        session.demand()
      }
      expect(session.getState().status).to.equal('connecting')
    })

    it('page requests of a suspended session are stale, not failures', async function () {
      session.start()
      await sleep(0)
      FakeEventSource.instances[0].emit('closed', { reason: 'idle' })
      const result = await session
        .requestPage(0, 600, { revision: 0, dark: false })
        .catch(e => e)
      expect(isStaleError(result)).to.equal(true)
      expect(calls('/page/0')).to.have.length(0)
    })
  })

  describe('root document and busy answers', function () {
    it('syncs again when only the root document changed', async function () {
      let root = 'r1'
      session.close()
      session = new TexpressoSession({
        projectId: 'p1',
        csrfToken: 'csrf',
        sessionId: 's1',
        getFiles: () => files,
        getRootDocId: () => root,
        fetchImpl: fetchStub as any,
        EventSourceImpl: FakeEventSource as any,
      })
      session.start()
      await sleep(5)
      expect(calls('/files', 'PUT')).to.have.length(1)
      await session.syncFiles()
      expect(calls('/files', 'PUT')).to.have.length(1)
      root = 'r2'
      await session.syncFiles()
      expect(calls('/files', 'PUT')).to.have.length(2)
    })

    it('retries PUT /files after 429 busy with backoff', async function () {
      let n = 0
      fetchStub.callsFake(async (_url: string, init: any) =>
        init?.method === 'PUT' && n++ === 0
          ? json({ code: 'busy' }, 429)
          : json({ sequence: 1 })
      )
      session.start()
      await sleep(BUSY_RETRY_DELAYS_MS[0] + 60)
      expect(calls('/files', 'PUT')).to.have.length(2)
      expect(session.getState().status).to.not.equal('error')
    })

    it('reopens the session when PUT /files answers 410', async function () {
      fetchStub.callsFake(async (_url: string, init: any) =>
        init?.method === 'PUT' && FakeEventSource.instances.length === 1
          ? json({ code: 'no-session' }, 410)
          : json({})
      )
      session.start()
      await sleep(10)
      expect(FakeEventSource.instances).to.have.length(2)
      expect(session.getState().status).to.not.equal('error')
    })

    it('reports an upstream /aux failure (502) but not absent files', async function () {
      fetchStub.callsFake(async (url: string) =>
        url.endsWith('/aux')
          ? json({ code: 'clsi-unavailable', message: 'CLSI down' }, 502)
          : json({})
      )
      session.start()
      session.refreshAux({ buildId: 'b1' })
      await sleep(20)
      expect(session.getState().auxError).to.equal('CLSI down')
      expect(session.getState().status).to.not.equal('error')
    })
  })

  describe('unacknowledged and dirty texts', function () {
    /** the editor's realtime document: buffered ops until `ack()` */
    class FakeRealtimeDoc {
      buffered = true
      private listeners = new Set<() => void>()
      hasBufferedOps() {
        return this.buffered
      }
      on(_event: string, cb: () => void) {
        this.listeners.add(cb)
      }
      off(_event: string, cb?: () => void) {
        if (cb) this.listeners.delete(cb)
      }
      get listenerCount() {
        return this.listeners.size
      }
      ack() {
        this.buffered = false
        for (const cb of [...this.listeners]) cb()
      }
    }
    const open = async () => {
      session.start()
      await sleep(0)
      const es = FakeEventSource.instances[0]
      es.emit('ready', {})
      es.emit('state', { revision: 1, sequence: 1, pageCount: 1 })
      await sleep(5)
      return es
    }
    const INC = '0b0c1e2a-6f55-4c1e-9d0e-2f6a7a1d3c11'
    /** the reply of the real controller when the only offered override lost a race */
    const allRejected = (paths: string[]) => ({
      sequence: 5,
      incarnation: INC,
      files: 3,
      skipped: [],
      rejectedOverrides: paths,
      overridden: [],
    })
    const openWithIncarnation = async () => {
      session.start()
      await sleep(0)
      const es = FakeEventSource.instances[0]
      es.emit('ready', { incarnation: INC })
      es.emit('state', { revision: 1, sequence: 1, pageCount: 1 })
      await sleep(5)
      return es
    }
    const withFiles = (...paths: string[]) => {
      files = paths.map(path => ({ path, kind: 'doc' as const }))
    }

    it('carries the text of a doc with unacknowledged ops in an ordinary tree sync, until the ack', async function () {
      await open()
      const realtime = new FakeRealtimeDoc()
      session.sendEdits(
        'main.tex',
        [edit('a')],
        Text.of(['ahello']),
        Text.of(['hello']),
        { ack: realtime }
      )
      await sleep(30)
      files = [...files, { path: 'a.png', kind: 'binary', hash: 'h' }]
      await session.syncFiles()
      expect(putBodies().at(-1).docs).to.deep.equal({ 'main.tex': 'ahello' })
      // still unacknowledged: every PUT carries it
      files = [...files, { path: 'b.png', kind: 'binary', hash: 'h' }]
      await session.syncFiles()
      expect(putBodies().at(-1).docs).to.deep.equal({ 'main.tex': 'ahello' })
      realtime.ack()
      expect(realtime.listenerCount).to.equal(0)
      files = [...files, { path: 'c.png', kind: 'binary', hash: 'h' }]
      await session.syncFiles()
      expect(putBodies().at(-1)).to.not.have.property('docs')
    })

    it('does not send text of docs that only changed remotely or are not open', async function () {
      await open()
      const realtime = new FakeRealtimeDoc()
      session.sendEdits(
        'main.tex',
        [edit('r')],
        Text.of(['rhello']),
        Text.of(['hello']),
        { ack: realtime, remote: true }
      )
      await sleep(30)
      files = [...files, { path: 'a.png', kind: 'binary', hash: 'h' }]
      await session.syncFiles()
      expect(putBodies().at(-1)).to.not.have.property('docs')
    })

    describe('renames and path reuse (texts are tracked by doc id)', function () {
      const typeHidden = (path: string, docId: string) => {
        session.sendEdits(
          path,
          [edit('a')],
          Text.of(['ahello']),
          Text.of(['hello']),
          { docId }
        )
      }

      it('sends the text of a doc renamed while hidden under its new path, without ids on the wire', async function () {
        files = [{ path: 'main.tex', kind: 'doc', id: 'd1' }]
        await openWithIncarnation()
        session.setHidden(true)
        typeHidden('main.tex', 'd1')
        files = [{ path: 'renamed.tex', kind: 'doc', id: 'd1' }]
        session.setHidden(false)
        await sleep(30)
        const put = putBodies().at(-1)
        expect(put.docs).to.deep.equal({ 'renamed.tex': 'ahello' })
        expect(put.files).to.deep.equal([{ path: 'renamed.tex', kind: 'doc' }])
      })

      it('never submits the old text for a different doc that took over the path', async function () {
        files = [{ path: 'main.tex', kind: 'doc', id: 'd1' }]
        await openWithIncarnation()
        session.setHidden(true)
        typeHidden('main.tex', 'd1')
        files = [{ path: 'main.tex', kind: 'doc', id: 'd2' }]
        session.setHidden(false)
        await sleep(30)
        expect(putBodies().at(-1)).to.not.have.property('docs')
        // nor in a later sync
        files = [...files, { path: 'x.png', kind: 'binary', hash: 'h' }]
        await session.syncFiles()
        expect(putBodies().at(-1)).to.not.have.property('docs')
      })

      it('sends a queued batch of a renamed doc as a snapshot under the new path, not as a batch to the old one', async function () {
        files = [{ path: 'main.tex', kind: 'doc', id: 'd1' }]
        await openWithIncarnation()
        files = [{ path: 'renamed.tex', kind: 'doc', id: 'd1' }]
        typeHidden('main.tex', 'd1')
        await sleep(RESYNC_SETTLE_MS + 60)
        expect(calls('/edits', 'POST')).to.have.length(0)
        expect(putBodies().at(-1).docs).to.deep.equal({
          'renamed.tex': 'ahello',
        })
      })

      it('carries the expected doc id with each override (docIds), none for path-only texts', async function () {
        files = [{ path: 'main.tex', kind: 'doc', id: 'd1' }]
        await openWithIncarnation()
        session.setHidden(true)
        typeHidden('main.tex', 'd1')
        session.setHidden(false)
        await sleep(30)
        const put = putBodies().at(-1)
        expect(put.docs).to.deep.equal({ 'main.tex': 'ahello' })
        expect(put.docIds).to.deep.equal({ 'main.tex': 'd1' })
        expect(put.files).to.deep.equal([{ path: 'main.tex', kind: 'doc' }])
      })

      it('replacing a doc at the same path (new id) changes the sync key and sends a new PUT', async function () {
        files = [{ path: 'main.tex', kind: 'doc', id: 'd1' }]
        await openWithIncarnation()
        const before = putBodies().length
        await session.syncFiles()
        expect(putBodies()).to.have.length(before) // nothing changed: no PUT
        files = [{ path: 'main.tex', kind: 'doc', id: 'd2' }]
        await session.syncFiles()
        expect(putBodies()).to.have.length(before + 1)
      })

      it('re-resolves the path of a refused override from its doc id when it retries after a rename', async function () {
        files = [{ path: 'main.tex', kind: 'doc', id: 'd1' }]
        await openWithIncarnation()
        let n = 0
        fetchStub.callsFake(async (url: string, init: any) => {
          if (init?.method === 'PUT') {
            const body = JSON.parse(init.body)
            if (!body.docs) return json({ incarnation: INC })
            if (++n === 1) {
              // the doc is renamed while the first PUT is in flight
              files = [{ path: 'renamed.tex', kind: 'doc', id: 'd1' }]
              return json(allRejected(['main.tex']))
            }
            return json({
              sequence: 6,
              incarnation: INC,
              overridden: Object.keys(body.docs),
            })
          }
          return json({})
        })
        session.setHidden(true)
        typeHidden('main.tex', 'd1')
        session.setHidden(false)
        await sleep(BUSY_RETRY_DELAYS_MS[0] + 200)
        const puts = putBodies().filter(b => b.docs)
        expect(puts).to.have.length(2)
        expect(puts[0].docs).to.deep.equal({ 'main.tex': 'ahello' })
        expect(puts[1].docs).to.deep.equal({ 'renamed.tex': 'ahello' })
        expect(puts[1].docIds).to.deep.equal({ 'renamed.tex': 'd1' })
        expect(puts[1].files).to.deep.equal([
          { path: 'renamed.tex', kind: 'doc' },
        ])
      })

      it('sends batches under the current path of the doc', async function () {
        files = [{ path: 'main.tex', kind: 'doc', id: 'd1' }]
        await openWithIncarnation()
        typeHidden('main.tex', 'd1')
        await sleep(30)
        expect(
          JSON.parse(calls('/edits', 'POST')[0].args[1].body).doc
        ).to.equal('main.tex')
      })

      it('evicts hash cache entries of docs that are gone', async function () {
        files = [{ path: 'main.tex', kind: 'doc', id: 'd1' }]
        await openWithIncarnation()
        typeHidden('main.tex', 'd1')
        await sleep(30)
        const cache = (session as any).hashCache as Map<string, unknown>
        expect(cache.size).to.equal(1)
        files = [{ path: 'main.tex', kind: 'doc', id: 'd2' }]
        await session.syncFiles(true)
        expect(cache.size).to.equal(0)
        expect((session as any).latestText.size).to.equal(0)
      })
    })

    describe('forward search', function () {
      it('does not POST while hidden or suspended', async function () {
        await openWithIncarnation()
        await session.forward('main.tex', 1, 0)
        expect(calls('/forward', 'POST')).to.have.length(1)
        session.setHidden(true)
        let error: unknown
        await session.forward('main.tex', 1, 0).catch(e => (error = e))
        expect(isStaleError(error)).to.equal(true)
        expect(calls('/forward', 'POST')).to.have.length(1)
      })
    })

    describe('back/forward cache', function () {
      it('frees the server session on a persisted pagehide, keeps dirty texts and resumes with a snapshot', async function () {
        files = [{ path: 'main.tex', kind: 'doc', id: 'd1' }]
        await openWithIncarnation()
        session.suspendForPageCache()
        const [close] = calls('/close', 'POST')
        expect(close.args[1].keepalive).to.equal(true)
        expect(FakeEventSource.instances[0].closed).to.equal(true)
        // typed while frozen: recorded, no reopening by itself
        session.sendEdits(
          'main.tex',
          [edit('a')],
          Text.of(['ahello']),
          Text.of(['hello']),
          { docId: 'd1' }
        )
        await sleep(30)
        expect(FakeEventSource.instances).to.have.length(1)
        const puts = putBodies().length
        session.resumeFromPageCache()
        await sleep(30)
        expect(FakeEventSource.instances).to.have.length(2)
        expect(putBodies()).to.have.length(puts + 1)
        expect(putBodies().at(-1).docs).to.deep.equal({ 'main.tex': 'ahello' })
        expect(calls('/close', 'POST')).to.have.length(1)
      })

      it('does not reopen a session the server had already closed', async function () {
        await openWithIncarnation()
        FakeEventSource.instances[0].emit('closed', { reason: 'idle' })
        session.suspendForPageCache()
        expect(calls('/close', 'POST')).to.have.length(0)
        session.resumeFromPageCache()
        await sleep(10)
        expect(FakeEventSource.instances).to.have.length(1)
        expect(session.getState().status).to.equal('suspended')
      })
    })

    describe('refused overrides in an ordinary sync (not a forced resync)', function () {
      /** typed while the pane is hidden: the text is dirty, the snapshot on showing carries it */
      const dirtyThenShow = async () => {
        await openWithIncarnation()
        session.setHidden(true)
        session.sendEdits(
          'main.tex',
          [edit('a')],
          Text.of(['ahello']),
          Text.of(['hello'])
        )
        session.setHidden(false)
        await sleep(30)
      }
      const treeSync = () => {
        files = [
          ...files,
          { path: `f${files.length}.png`, kind: 'binary' as const, hash: 'h' },
        ]
        return session.syncFiles()
      }
      const docPuts = () => putBodies().filter(b => b.docs)
      /** PUTs with docs answer through `reply(n)` (n counts the PUTs that carry docs) */
      const serve = (reply: (n: number, body: any) => object) => {
        let n = 0
        fetchStub.callsFake(async (url: string, init: any) => {
          if (init?.method === 'PUT') {
            const body = JSON.parse(init.body)
            return json(body.docs ? reply(++n, body) : { incarnation: INC })
          }
          if (url.endsWith('/edits')) return json({ sequence: 5 })
          return json({})
        })
      }
      const ackAll = (body: any) => ({
        sequence: 6,
        incarnation: INC,
        overridden: Object.keys(body.docs),
      })

      for (const variant of ['empty', 'omitted']) {
        it(`resends a path refused with overridden ${variant} and keeps it dirty until acknowledged`, async function () {
          serve((n, body) => {
            if (n > 1) return ackAll(body)
            const reply: any = allRejected(['main.tex'])
            if (variant === 'omitted') delete reply.overridden
            return reply
          })
          await dirtyThenShow()
          await sleep(BUSY_RETRY_DELAYS_MS[0] + 100)
          // the refused PUT, then the resend carrying the current text
          expect(docPuts()).to.have.length(2)
          expect(docPuts()[1].docs).to.deep.equal({ 'main.tex': 'ahello' })
          // acknowledged by the resend: the next sync no longer carries it
          await treeSync()
          expect(putBodies().at(-1)).to.not.have.property('docs')
        })
      }

      it('keeps the path dirty when every attempt is refused (bounded)', async function () {
        this.timeout(15000) // the whole backoff
        serve(() => allRejected(['main.tex']))
        await dirtyThenShow()
        await sleep(BUSY_RETRY_DELAYS_MS.reduce((a, b) => a + b, 0) + 200)
        const count = docPuts().length
        expect(count).to.be.greaterThan(1)
        await sleep(BUSY_RETRY_DELAYS_MS[0] + 100)
        expect(docPuts()).to.have.length(count) // stopped
        await treeSync()
        expect(putBodies().at(-1).docs).to.deep.equal({ 'main.tex': 'ahello' })
      })

      it('a reply naming neither field acknowledges nothing: no resend loop, the path stays dirty', async function () {
        serve(() => ({ sequence: 6, incarnation: INC }))
        await dirtyThenShow()
        await sleep(BUSY_RETRY_DELAYS_MS[0] + 100)
        expect(docPuts()).to.have.length(1)
        await treeSync()
        await sleep(BUSY_RETRY_DELAYS_MS[0] + 100)
        expect(docPuts()).to.have.length(2) // the new tree only, no loop
        expect(putBodies().at(-1).docs).to.deep.equal({ 'main.tex': 'ahello' })
      })
    })

    it('resends the current editor text for overrides the server refused', async function () {
      let release!: () => void
      const gate = new Promise<void>(r => (release = r))
      let puts = 0
      fetchStub.callsFake(async (url: string, init: any) => {
        if (init?.method === 'PUT') {
          puts++
          if (puts === 2) {
            await gate
            return json(allRejected(['main.tex']))
          }
          return json({
            incarnation: INC,
            overridden: Object.keys(JSON.parse(init.body).docs ?? {}),
          })
        }
        if (url.endsWith('/edits')) return json({ sequence: 5 })
        return json({})
      })
      await openWithIncarnation()
      const realtime = new FakeRealtimeDoc()
      session.sendEdits(
        'main.tex',
        [edit('a')],
        Text.of(['ahello']),
        Text.of(['hello']),
        { ack: realtime }
      )
      await sleep(30)
      files = [...files, { path: 'a.png', kind: 'binary', hash: 'h' }]
      const sync = session.syncFiles()
      await sleep(5)
      // typed while the refused PUT was in flight
      session.sendEdits(
        'main.tex',
        [edit('b')],
        Text.of(['bahello']),
        Text.of(['ahello']),
        { ack: realtime }
      )
      release()
      await sync
      await sleep(BUSY_RETRY_DELAYS_MS[0] + 100)
      const bodies = putBodies()
      expect(bodies).to.have.length(3)
      expect(bodies[1].docs).to.deep.equal({ 'main.tex': 'ahello' })
      expect(bodies[2].docs).to.deep.equal({ 'main.tex': 'bahello' })
    })

    it('a keystroke that wakes an evicted session reaches the new session without a second keystroke', async function () {
      const es = await open()
      es.emit('closed', { reason: 'idle' })
      expect(session.getState().status).to.equal('suspended')
      const realtime = new FakeRealtimeDoc() // the updater is slow: never acknowledges here
      session.sendEdits(
        'main.tex',
        [edit('k')],
        Text.of(['khello']),
        Text.of(['hello']),
        { ack: realtime }
      )
      expect(FakeEventSource.instances).to.have.length(2)
      await sleep(10)
      const last = putBodies().at(-1)
      expect(last.docs).to.deep.equal({ 'main.tex': 'khello' })
      expect(calls('/edits', 'POST')).to.have.length(0)
    })

    it('the dirty text also survives a restart and is released by the server confirmation', async function () {
      fetchStub.callsFake(async (url: string, init: any) => {
        if (init?.method === 'PUT') {
          const body = JSON.parse(init.body)
          return json({ overridden: Object.keys(body.docs ?? {}) })
        }
        return json({ sequence: 5 })
      })
      const es = await open()
      es.emit('closed', { reason: 'idle' })
      session.sendEdits(
        'main.tex',
        [edit('k')],
        Text.of(['khello']),
        Text.of(['hello'])
      )
      await sleep(10)
      expect(putBodies().at(-1).docs).to.deep.equal({ 'main.tex': 'khello' })
      // confirmed: not repeated
      FakeEventSource.instances
        .at(-1)!
        .emit('closed', { reason: 'engine-exited' })
      await sleep(10)
      expect(putBodies().at(-1)).to.not.have.property('docs')
    })

    it('an unacknowledged doc survives an engine restart (the new session is a new snapshot)', async function () {
      const es = await open()
      const realtime = new FakeRealtimeDoc()
      session.sendEdits(
        'main.tex',
        [edit('k')],
        Text.of(['khello']),
        Text.of(['hello']),
        { ack: realtime }
      )
      await sleep(30)
      es.emit('closed', { reason: 'engine-exited' })
      await sleep(10)
      expect(putBodies().at(-1).docs).to.deep.equal({ 'main.tex': 'khello' })
    })

    it('a batch queued during a stream outage becomes a dirty text carried by the snapshot after reconnecting', async function () {
      let release!: () => void
      const gate = new Promise<void>(r => (release = r))
      let edits = 0
      fetchStub.callsFake(async (url: string, init: any) => {
        if (url.endsWith('/edits')) {
          if (edits++ === 0) await gate
          return json({ sequence: 5 })
        }
        return json({
          overridden: Object.keys(JSON.parse(init?.body ?? '{}').docs ?? {}),
        })
      })
      const es = await open()
      session.sendEdits(
        'main.tex',
        [edit('a')],
        Text.of(['ahello']),
        Text.of(['hello'])
      )
      await sleep(5) // first batch in flight (the updater lags)
      session.sendEdits(
        'main.tex',
        [edit('b')],
        Text.of(['bahello']),
        Text.of(['ahello'])
      )
      es.transportError(true)
      es.open()
      await sleep(10)
      expect(putBodies().at(-1).docs).to.deep.equal({ 'main.tex': 'bahello' })
      release()
      await sleep(10)
    })

    it('hidden: typing only records text, no request; showing resumes with the text', async function () {
      const es = await open()
      const before = fetchStub.callCount
      session.setHidden(true)
      session.sendEdits(
        'main.tex',
        [edit('h')],
        Text.of(['hhello']),
        Text.of(['hello'])
      )
      session.scheduleFilesSync()
      files = [...files, { path: 'a.png', kind: 'binary', hash: 'h' }]
      es.emit('state', { revision: 2, sequence: 1, pageCount: 1 })
      await sleep(400)
      expect(fetchStub.callCount).to.equal(before)
      session.setHidden(false)
      await sleep(10)
      expect(putBodies().at(-1).docs).to.deep.equal({ 'main.tex': 'hhello' })
      expect(putBodies().at(-1).files).to.have.length(2)
    })

    it('does not open anything while hidden from the start', async function () {
      session.setHidden(true)
      session.start()
      await sleep(10)
      expect(FakeEventSource.instances).to.have.length(0)
      expect(fetchStub.callCount).to.equal(0)
      session.setHidden(false)
      await sleep(10)
      expect(FakeEventSource.instances).to.have.length(1)
      expect(calls('/files', 'PUT')).to.have.length(1)
    })

    describe('request limits', function () {
      const ready = (es: FakeEventSource, requestBytes: number) =>
        es.emit('ready', { limits: { requestBytes } })

      it('counts the JSON-encoded length of dirty docs (escaping included) against requestBytes', async function () {
        withFiles('main.tex', 'a.tex', 'b.tex', 'c.tex')
        const es = await open()
        ready(es, 2200)
        session.setHidden(true)
        // 400 quotes are 800 bytes encoded: three of them do not fit one request
        for (const path of ['a.tex', 'b.tex', 'c.tex']) {
          const text = '"'.repeat(400)
          session.sendEdits(path, [edit(text)], Text.of([text]), Text.of(['']))
        }
        session.setHidden(false)
        await sleep(10)
        const put = calls('/files', 'PUT').at(-1)!
        expect(Buffer.byteLength(put.args[1].body)).to.be.at.most(2200)
        expect(Object.keys(JSON.parse(put.args[1].body).docs)).to.have.length(2)
      })

      it('a paste above the request limit falls back to a document sync: PUT with the text if it fits', async function () {
        const es = await open()
        ready(es, 2150)
        const text = 'a'.repeat(2000)
        const realtime = new FakeRealtimeDoc()
        session.sendEdits(
          'main.tex',
          [edit(text)],
          Text.of([text]),
          Text.of(['']),
          { ack: realtime }
        )
        await sleep(RESYNC_SETTLE_MS + 60)
        expect(calls('/edits', 'POST')).to.have.length(0)
        expect(session.getState().status).to.equal('ready')
        expect(putBodies().at(-1).docs).to.deep.equal({ 'main.tex': text })
      })

      it('a paste whose document does not fit either gets a plain PUT and no error state', async function () {
        const es = await open()
        ready(es, 1500)
        const text = 'a'.repeat(2000)
        session.sendEdits(
          'main.tex',
          [edit(text)],
          Text.of([text]),
          Text.of([''])
        )
        await sleep(RESYNC_SETTLE_MS + 60)
        expect(calls('/edits', 'POST')).to.have.length(0)
        expect(session.getState().status).to.equal('ready')
        expect(putBodies().at(-1)).to.not.have.property('docs')
      })

      it('a paste of more than 1 MiB goes through the document sync with the default limit', async function () {
        await open()
        const text = 'x'.repeat(1024 * 1024 + 10)
        session.sendEdits(
          'main.tex',
          [edit(text)],
          Text.of([text]),
          Text.of([''])
        )
        await sleep(RESYNC_SETTLE_MS + 20)
        // fits the 10 MiB default as a batch
        expect(calls('/edits', 'POST')).to.have.length(1)
        expect(
          Buffer.byteLength(calls('/edits', 'POST')[0].args[1].body)
        ).to.be.below(10 * 1024 * 1024)
        // but two of them do not: the second becomes a document sync
        const text2 = 'y'.repeat(9 * 1024 * 1024)
        session.sendEdits(
          'main.tex',
          [edit(text2)],
          Text.of([text2]),
          Text.of([text])
        )
        await sleep(RESYNC_SETTLE_MS + 400)
        expect(session.getState().status).to.equal('ready')
      })

      it('handles a 413 edits-too-large like an oversized batch, never as an error', async function () {
        fetchStub.callsFake(async (url: string, init: any) => {
          if (url.endsWith('/edits'))
            return json({ code: 'edits-too-large', message: 'too large' }, 413)
          if (init?.method === 'PUT')
            return json({
              overridden: Object.keys(JSON.parse(init.body).docs ?? {}),
            })
          return json({})
        })
        await open()
        session.sendEdits(
          'main.tex',
          [edit('a')],
          Text.of(['ahello']),
          Text.of(['hello'])
        )
        await sleep(RESYNC_SETTLE_MS + 60)
        expect(session.getState().status).to.equal('ready')
        expect(putBodies().at(-1).docs).to.deep.equal({ 'main.tex': 'ahello' })
        expect(calls('/edits', 'POST')).to.have.length(1)
      })
    })
  })
})
