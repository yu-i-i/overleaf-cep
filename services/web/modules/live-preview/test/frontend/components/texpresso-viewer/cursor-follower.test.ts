import sinon from 'sinon'
import { expect } from 'chai'
import { CursorFollower } from '../../../../frontend/js/components/texpresso-viewer/cursor-follower'

describe('CursorFollower', function () {
  let clock: sinon.SinonFakeTimers
  // this sinon has no tickAsync: advance, then let promise callbacks run
  const tick = async (ms: number) => {
    clock.tick(ms)
    for (let i = 0; i < 5; i++) await Promise.resolve()
  }
  beforeEach(function () {
    clock = sinon.useFakeTimers()
  })
  afterEach(function () {
    clock.restore()
  })

  function setup() {
    const resolvers: Array<() => void> = []
    const run = sinon
      .stub()
      .callsFake(() => new Promise<void>(resolve => resolvers.push(resolve)))
    const follower = new CursorFollower({
      run,
      debounceMs: 150,
      suspendMs: 1500,
    })
    return {
      run,
      follower,
      finish: async () => {
        resolvers.shift()?.()
        await tick(0)
      },
    }
  }

  it('debounces bursts into one run for the latest position', async function () {
    const { run, follower } = setup()
    follower.notify({ row: 1, column: 0 })
    await tick(100)
    follower.notify({ row: 2, column: 0 })
    await tick(100)
    follower.notify({ row: 3, column: 4 })
    await tick(149)
    expect(run.callCount).to.equal(0)
    await tick(1)
    expect(run.callCount).to.equal(1)
    expect(run.firstCall.args[0]).to.deep.equal({ row: 3, column: 4 })
  })

  it('keeps at most one run in flight and sends only the latest afterwards', async function () {
    const { run, follower, finish } = setup()
    follower.notify({ row: 1, column: 0 })
    await tick(150)
    expect(run.callCount).to.equal(1)
    follower.notify({ row: 2, column: 0 })
    await tick(150)
    follower.notify({ row: 3, column: 0 })
    await tick(150)
    expect(run.callCount).to.equal(1) // superseded requests are not sent
    await finish()
    expect(run.callCount).to.equal(2)
    expect(run.secondCall.args[0]).to.deep.equal({ row: 3, column: 0 })
    await finish()
    expect(run.callCount).to.equal(2)
  })

  it('drops positions while suspended and resumes afterwards', async function () {
    const { run, follower, finish } = setup()
    follower.suspend()
    follower.notify({ row: 1, column: 0 })
    await tick(200)
    expect(run.callCount).to.equal(0)
    await tick(1500)
    follower.notify({ row: 2, column: 0 })
    await tick(150)
    expect(run.callCount).to.equal(1)
    await finish()
  })

  it('does not repeat the same position but distinguishes documents', async function () {
    const { run, follower, finish } = setup()
    follower.notify({ row: 1, column: 0, docId: 'a' })
    await tick(150)
    await finish()
    follower.notify({ row: 1, column: 0, docId: 'a' })
    await tick(150)
    expect(run.callCount).to.equal(1)
    follower.notify({ row: 1, column: 0, docId: 'b' })
    await tick(150)
    expect(run.callCount).to.equal(2)
    await finish()
  })

  it('survives a failing run and stops after dispose', async function () {
    const run = sinon.stub().rejects(new Error('x'))
    const follower = new CursorFollower({ run })
    follower.notify({ row: 1, column: 0 })
    await tick(150)
    follower.notify({ row: 2, column: 0 })
    await tick(150)
    expect(run.callCount).to.equal(2)
    follower.notify({ row: 3, column: 0 })
    follower.dispose()
    await tick(500)
    expect(run.callCount).to.equal(2)
  })
})
