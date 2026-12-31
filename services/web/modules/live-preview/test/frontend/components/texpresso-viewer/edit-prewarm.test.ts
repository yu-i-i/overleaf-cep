import { expect } from 'chai'
import sinon from 'sinon'
import {
  EditPrewarmer,
  PREWARM_CACHE_SIZE,
  type PrepareResult,
} from '../../../../frontend/js/components/texpresso-viewer/edit-prewarm'

describe('EditPrewarmer', function () {
  let clock: sinon.SinonFakeTimers
  let idle: boolean
  let epoch: number
  let send: sinon.SinonStub
  let prewarmer: EditPrewarmer
  const settle = async () => {
    for (let i = 0; i < 4; i++) await new Promise(r => setImmediate(r))
  }
  const advance = async (ms: number) => {
    clock.tick(ms)
    await settle()
  }
  const at = (line: number, column = 0) => ({ doc: 'main.tex', line, column })

  beforeEach(function () {
    clock = sinon.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    idle = true
    epoch = 1
    send = sinon
      .stub()
      .resolves({ status: 'ready', offset: 5 } as PrepareResult)
    prewarmer = new EditPrewarmer({
      isIdle: () => idle,
      epoch: () => epoch,
      send,
    })
  })
  afterEach(function () {
    prewarmer.dispose()
    clock.restore()
  })

  it('sends after the cursor rested for 200 ms, with the epoch', async function () {
    prewarmer.notify(at(3, 4))
    await advance(199)
    expect(send.callCount).to.equal(0)
    await advance(1)
    expect(send.callCount).to.equal(1)
    expect(send.firstCall.args).to.deep.equal([at(3, 4), 1])
  })

  it('cancel() drops the waiting preparation and a result that arrives after it', async function () {
    prewarmer.notify(at(3))
    await advance(100)
    prewarmer.cancel()
    await advance(500)
    expect(send.callCount).to.equal(0)
    // result of a request that was in flight when the edit came: not remembered
    let finish!: (r: PrepareResult) => void
    send.onFirstCall().returns(new Promise<PrepareResult>(r => (finish = r)))
    prewarmer.notify(at(7))
    await advance(200)
    prewarmer.cancel()
    finish({ status: 'ready' })
    await settle()
    prewarmer.notify(at(7))
    await advance(200)
    expect(send.callCount).to.equal(2)
  })

  it('waits while not idle and resumes on kick()', async function () {
    idle = false
    prewarmer.notify(at(3))
    await advance(1000)
    expect(send.callCount).to.equal(0)
    idle = true
    prewarmer.kick()
    await advance(0)
    expect(send.callCount).to.equal(1)
  })

  it('remembers prepared positions per epoch and 64 column bucket', async function () {
    prewarmer.notify(at(3, 5))
    await advance(200)
    prewarmer.notify(at(3, 60))
    await advance(200)
    expect(send.callCount).to.equal(1)
    prewarmer.notify(at(3, 64))
    await advance(200)
    expect(send.callCount).to.equal(2)
    epoch = 2
    prewarmer.notify(at(3, 5))
    await advance(200)
    expect(send.callCount).to.equal(3)
  })

  it('does not remember skipped or failed attempts, retries busy ones at most three times', async function () {
    send.resolves({ status: 'busy' })
    prewarmer.notify(at(3))
    await advance(200)
    await advance(400)
    await advance(400)
    await advance(2000)
    expect(send.callCount).to.equal(3)
    send.reset()
    send.rejects(new Error('network'))
    prewarmer.notify(at(5))
    await advance(2000)
    expect(send.callCount).to.equal(1)
  })

  it('keeps at most 16 remembered positions', async function () {
    for (let i = 0; i < PREWARM_CACHE_SIZE + 1; i++) {
      prewarmer.notify(at(i))
      await advance(200)
    }
    expect(send.callCount).to.equal(PREWARM_CACHE_SIZE + 1)
    prewarmer.notify(at(PREWARM_CACHE_SIZE)) // newest: still cached
    await advance(200)
    expect(send.callCount).to.equal(PREWARM_CACHE_SIZE + 1)
    prewarmer.notify(at(0)) // oldest: evicted
    await advance(200)
    expect(send.callCount).to.equal(PREWARM_CACHE_SIZE + 2)
  })

  it('does nothing after dispose', async function () {
    prewarmer.notify(at(3))
    prewarmer.dispose()
    await advance(1000)
    prewarmer.notify(at(4))
    await advance(1000)
    expect(send.callCount).to.equal(0)
  })
})
