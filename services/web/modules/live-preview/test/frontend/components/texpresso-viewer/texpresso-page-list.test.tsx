import { render, screen, fireEvent, act, cleanup } from '@testing-library/react'
import sinon from 'sinon'
import { expect } from 'chai'
import TexpressoPageList from '../../../../frontend/js/components/texpresso-viewer/texpresso-page-list'
import {
  isSafeLinkUri,
  pixelWidthFor,
  resolveScale,
  zoomIn,
  zoomOut,
} from '../../../../frontend/js/components/texpresso-viewer/zoom'
import type {
  PageImage,
  PageRequestOptions,
} from '../../../../frontend/js/components/texpresso-viewer/types'

class FakeIntersectionObserver {
  static instances: FakeIntersectionObserver[] = []
  elements = new Set<Element>()
  constructor(private callback: (entries: any[]) => void) {
    FakeIntersectionObserver.instances.push(this)
  }
  observe(el: Element) {
    this.elements.add(el)
  }
  unobserve(el: Element) {
    this.elements.delete(el)
  }
  disconnect() {
    this.elements.clear()
  }
  static show(...pages: number[]) {
    for (const io of FakeIntersectionObserver.instances) {
      const entries = [...io.elements].map(target => ({
        target,
        isIntersecting: pages.includes(
          Number((target as HTMLElement).dataset.page)
        ),
      }))
      if (entries.length) io.callback(entries)
    }
  }
}

const SVG = new TextEncoder().encode(
  '<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>'
)
const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47])

function deferred<T>() {
  let resolve!: (v: T) => void
  let reject!: (e: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

const image = (mime: string, extra: Partial<PageImage> = {}): PageImage => ({
  mime,
  bytes: mime === 'image/svg+xml' ? SVG : PNG,
  bounds: [0, 0, 612, 792],
  ...extra,
})

const flush = () =>
  act(async () => {
    await new Promise(r => setTimeout(r, 0))
  })

describe('TexpressoPageList', function () {
  const sandbox = sinon.createSandbox()
  let created: string[]
  let revoked: string[]
  let originalIO: any
  let originalCreate: any
  let originalRevoke: any

  beforeEach(function () {
    FakeIntersectionObserver.instances = []
    originalIO = (global as any).IntersectionObserver
    ;(global as any).IntersectionObserver = FakeIntersectionObserver
    ;(window as any).IntersectionObserver = FakeIntersectionObserver
    created = []
    revoked = []
    originalCreate = URL.createObjectURL
    originalRevoke = URL.revokeObjectURL
    let n = 0
    URL.createObjectURL = () => {
      const url = `blob:test/${++n}`
      created.push(url)
      return url
    }
    URL.revokeObjectURL = (url: string) => {
      revoked.push(url)
    }
  })

  afterEach(function () {
    cleanup()
    sandbox.restore()
    ;(global as any).IntersectionObserver = originalIO
    ;(window as any).IntersectionObserver = originalIO
    URL.createObjectURL = originalCreate
    URL.revokeObjectURL = originalRevoke
  })

  it('refetches a page as PNG when its SVG cannot be decoded', async function () {
    const requestPage = sinon
      .stub()
      .callsFake(async (_p: number, _w: number, o: PageRequestOptions) =>
        image(o.format === 'png' ? 'image/png' : 'image/svg+xml')
      )
    render(
      <TexpressoPageList
        pageCount={1}
        requestPage={requestPage}
        revision={3}
        zoom={1}
        devicePixelRatio={1}
      />
    )
    act(() => FakeIntersectionObserver.show(0))
    await flush()
    const img = await screen.findByAltText('Page 1')
    expect(requestPage.firstCall.args[2].format).to.equal(undefined)
    fireEvent.error(img)
    await flush()
    await flush()
    expect(requestPage.callCount).to.equal(2)
    expect(requestPage.secondCall.args[2].format).to.equal('png')
    fireEvent.error(await screen.findByAltText('Page 1'))
    await flush()
    expect(requestPage.callCount).to.equal(2) // a bad PNG is not retried
  })

  it('lays out placeholders sized by page bounds at the chosen zoom', function () {
    render(
      <TexpressoPageList
        pageCount={2}
        pageSizes={[
          { width: 612, height: 792 },
          { width: 300, height: 400 },
        ]}
        requestPage={sinon.stub().rejects(new Error('unused'))}
        zoom={1}
        devicePixelRatio={1}
      />
    )
    const p0 = screen.getByTestId('texpresso-page-0')
    const p1 = screen.getByTestId('texpresso-page-1')
    // 100% zoom = 96/72 css px per point
    expect(p0.style.width).to.equal('816px')
    expect(p0.style.height).to.equal('1056px')
    expect(p1.style.width).to.equal('400px')
    expect(parseFloat(p1.style.height)).to.be.closeTo(533.3333, 1e-3)
  })

  it('fit-width derives the scale from the container width', function () {
    const original = Object.getOwnPropertyDescriptor(
      HTMLElement.prototype,
      'clientWidth'
    )
    Object.defineProperty(HTMLElement.prototype, 'clientWidth', {
      configurable: true,
      get: () => 636,
    })
    try {
      render(
        <TexpressoPageList
          pageCount={1}
          pageSizes={[{ width: 612, height: 792 }]}
          requestPage={sinon.stub().rejects(new Error('unused'))}
          devicePixelRatio={1}
        />
      )
      // (636 - 2 * 12 padding) = 612 css px for 612 pt
      expect(screen.getByTestId('texpresso-page-0').style.width).to.equal(
        '612px'
      )
    } finally {
      if (original)
        Object.defineProperty(HTMLElement.prototype, 'clientWidth', original)
      else delete (HTMLElement.prototype as any).clientWidth
    }
  })

  it('only requests visible pages, one at a time, at css width * devicePixelRatio', async function () {
    const calls: Array<{
      page: number
      width: number
      d: ReturnType<typeof deferred<PageImage>>
    }> = []
    const requestPage = (page: number, width: number) => {
      const d = deferred<PageImage>()
      calls.push({ page, width, d })
      return d.promise
    }
    render(
      <TexpressoPageList
        pageCount={5}
        pageSizes={Array(5).fill({ width: 612, height: 792 })}
        requestPage={requestPage}
        zoom={1}
        devicePixelRatio={2}
      />
    )
    await flush()
    expect(calls).to.have.length(0)

    act(() => FakeIntersectionObserver.show(1, 2))
    await flush()
    // serialized: only the topmost visible page is in flight
    expect(calls.map(c => c.page)).to.deep.equal([1])
    expect(calls[0].width).to.equal(1632) // 816 css px * dpr 2

    await act(async () => calls[0].d.resolve(image('image/png')))
    await flush()
    expect(calls.map(c => c.page)).to.deep.equal([1, 2])
    await act(async () => calls[1].d.resolve(image('image/png')))
    await flush()
    // then one neighbour below the visible pages; pages 0 and 4 are never requested
    expect(calls.map(c => c.page)).to.deep.equal([1, 2, 3])
    await act(async () => calls[2].d.resolve(image('image/png')))
    await flush()
    expect(calls).to.have.length(3)
    expect(screen.getByTestId('texpresso-page-1').dataset.loaded).to.equal(
      'true'
    )
    expect(screen.getByTestId('texpresso-page-0').dataset.loaded).to.equal(
      'false'
    )
  })

  it('caps the requested width at the engine limit', function () {
    expect(pixelWidthFor(3000, 2)).to.equal(4096)
    expect(pixelWidthFor(100.4, 1.5)).to.equal(151)
  })

  it('renders SVG only through an isolated blob <img>, never inline', async function () {
    const requestPage = sinon.stub().resolves(image('image/svg+xml'))
    const { container } = render(
      <TexpressoPageList
        pageCount={1}
        pageSizes={[{ width: 612, height: 792 }]}
        requestPage={requestPage}
        zoom={1}
        devicePixelRatio={1}
      />
    )
    act(() => FakeIntersectionObserver.show(0))
    await flush()
    const img = container.querySelector('img')!
    expect(img.getAttribute('src')).to.match(/^blob:test\//)
    expect(container.querySelector('svg')).to.equal(null)
    expect(container.querySelector('script')).to.equal(null)
    expect(container.innerHTML).to.not.include('alert(1)')
    cleanup()
    expect(revoked).to.deep.equal(created)
  })

  it('rejects unsupported mime types and urls without creating images', async function () {
    const requestPage = sinon
      .stub()
      .onFirstCall()
      .resolves({ mime: 'text/html', bytes: PNG, bounds: [0, 0, 1, 1] })
      .onSecondCall()
      .resolves({
        mime: 'image/png',
        url: 'javascript:alert(1)',
        bounds: [0, 0, 1, 1],
      })
    const { container } = render(
      <TexpressoPageList
        pageCount={2}
        pageSizes={[undefined, undefined]}
        requestPage={requestPage}
        zoom={1}
        devicePixelRatio={1}
      />
    )
    act(() => FakeIntersectionObserver.show(0, 1))
    await flush()
    await flush()
    expect(container.querySelector('img')).to.equal(null)
    const alerts = screen.getAllByRole('alert')
    expect(alerts).to.have.length(2)
    expect(alerts[0].textContent).to.include('Unsupported preview image type')
    expect(created).to.have.length(0)
  })

  it('keeps vector pages across zoom changes but re-requests PNGs at the new width', async function () {
    const mimes = ['image/svg+xml', 'image/png']
    const requestPage = sinon
      .stub()
      .callsFake(async (page: number) => image(mimes[page]))
    const sizes = Array(2).fill({ width: 612, height: 792 })
    const { rerender } = render(
      <TexpressoPageList
        pageCount={2}
        pageSizes={sizes}
        requestPage={requestPage}
        zoom={1}
        devicePixelRatio={1}
      />
    )
    act(() => FakeIntersectionObserver.show(0, 1))
    await flush()
    await flush()
    expect(requestPage.callCount).to.equal(2)

    rerender(
      <TexpressoPageList
        pageCount={2}
        pageSizes={sizes}
        requestPage={requestPage}
        zoom={2}
        devicePixelRatio={1}
      />
    )
    await flush()
    await flush()
    expect(requestPage.callCount).to.equal(3)
    expect(requestPage.lastCall.args[0]).to.equal(1) // PNG page only
    expect(requestPage.lastCall.args[1]).to.equal(1632)
  })

  it('keeps the stale image until a new revision replaces it', async function () {
    const second = deferred<PageImage>()
    const requestPage = sinon.stub()
    requestPage.onFirstCall().resolves(image('image/png'))
    requestPage.onSecondCall().returns(second.promise)
    const sizes = [{ width: 612, height: 792 }]
    const { container, rerender } = render(
      <TexpressoPageList
        pageCount={1}
        pageSizes={sizes}
        requestPage={requestPage}
        revision={1}
        zoom={1}
        devicePixelRatio={1}
      />
    )
    act(() => FakeIntersectionObserver.show(0))
    await flush()
    const first = container.querySelector('img')!.getAttribute('src')

    rerender(
      <TexpressoPageList
        pageCount={1}
        pageSizes={sizes}
        requestPage={requestPage}
        revision={2}
        zoom={1}
        devicePixelRatio={1}
      />
    )
    await flush()
    expect(requestPage.callCount).to.equal(2)
    expect(requestPage.secondCall.args[2].revision).to.equal(2)
    expect(container.querySelector('img')!.getAttribute('src')).to.equal(first)

    await act(async () => second.resolve(image('image/png')))
    await flush()
    const next = container.querySelector('img')!.getAttribute('src')
    expect(next).to.not.equal(first)
    expect(revoked).to.include(first)
  })

  it('passes the dark flag and an abort signal to requestPage', async function () {
    const requestPage = sinon.stub().resolves(image('image/png'))
    render(
      <TexpressoPageList
        pageCount={1}
        pageSizes={[{ width: 612, height: 792 }]}
        requestPage={requestPage}
        dark
        zoom={1}
        devicePixelRatio={1}
      />
    )
    act(() => FakeIntersectionObserver.show(0))
    await flush()
    const opts = requestPage.firstCall.args[2] as PageRequestOptions
    expect(opts.dark).to.equal(true)
    expect(opts.signal.aborted).to.equal(false)
  })

  it('reports page-space coordinates on click for inverse SyncTeX', async function () {
    const onInverseSync = sinon.stub()
    render(
      <TexpressoPageList
        pageCount={1}
        pageSizes={[{ width: 612, height: 792 }]}
        requestPage={sinon.stub().resolves(image('image/png'))}
        onInverseSync={onInverseSync}
        zoom={1}
        devicePixelRatio={1}
      />
    )
    act(() => FakeIntersectionObserver.show(0))
    await flush()
    const page = screen.getByTestId('texpresso-page-0')
    page.getBoundingClientRect = () =>
      ({ left: 10, top: 20, width: 816, height: 1056 }) as DOMRect
    // click at 1/4 across and half way down
    fireEvent.click(page, { clientX: 10 + 204, clientY: 20 + 528 })
    expect(onInverseSync).to.have.been.calledOnce
    const [p, x, y] = onInverseSync.firstCall.args
    expect(p).to.equal(0)
    expect(x).to.be.closeTo(153, 1e-6)
    expect(y).to.be.closeTo(396, 1e-6)
  })

  it('does not sync before the page has loaded', async function () {
    const onInverseSync = sinon.stub()
    render(
      <TexpressoPageList
        pageCount={1}
        pageSizes={[undefined]}
        requestPage={() => new Promise(() => {})}
        onInverseSync={onInverseSync}
      />
    )
    fireEvent.click(screen.getByTestId('texpresso-page-0'))
    expect(onInverseSync).to.not.have.been.called
  })

  it('only offers safe links and opens them without opener', async function () {
    const open = sandbox.stub(window, 'open')
    const onNavigateDestination = sinon.stub()
    const requestPage = sinon.stub().resolves(
      image('image/png', {
        links: [
          { bounds: [0, 0, 100, 20], uri: 'https://example.com/a' },
          { bounds: [0, 30, 100, 50], uri: 'javascript:alert(1)' },
          { bounds: [0, 60, 100, 80], uri: '#sec.intro' },
        ],
      })
    )
    const { container } = render(
      <TexpressoPageList
        pageCount={1}
        pageSizes={[{ width: 612, height: 792 }]}
        requestPage={requestPage}
        onNavigateDestination={onNavigateDestination}
        zoom={1}
        devicePixelRatio={1}
      />
    )
    act(() => FakeIntersectionObserver.show(0))
    await flush()
    const links = container.querySelectorAll('a.texpresso-link')
    expect(links).to.have.length(2)
    fireEvent.click(links[0])
    expect(open).to.have.been.calledWith(
      'https://example.com/a',
      '_blank',
      'noopener,noreferrer'
    )
    fireEvent.click(links[1])
    expect(onNavigateDestination).to.have.been.calledWith('sec.intro')
  })

  it('draws highlight rectangles in page space', async function () {
    const { container } = render(
      <TexpressoPageList
        pageCount={1}
        pageSizes={[{ width: 612, height: 792 }]}
        requestPage={sinon.stub().rejects(new Error('x'))}
        highlights={[{ page: 0, rects: [[61.2, 79.2, 122.4, 158.4]] }]}
      />
    )
    const el = container.querySelector('.texpresso-highlight') as HTMLElement
    expect(el.style.left).to.equal('10%')
    expect(el.style.top).to.equal('10%')
    expect(el.style.width).to.equal('10%')
  })

  describe('wheel / keyboard zoom', function () {
    const makeWheel = (props: object) =>
      Object.assign(new Event('wheel', { bubbles: true, cancelable: true }), {
        ctrlKey: true,
        metaKey: false,
        deltaY: -2,
        clientX: 0,
        clientY: 0,
        ...props,
      })

    function setup(onZoomChange: sinon.SinonStub) {
      const requestPage = sinon.stub().callsFake(async () => image('image/png'))
      const view = render(
        <TexpressoPageList
          pageCount={1}
          pageSizes={[{ width: 612, height: 792 }]}
          requestPage={requestPage}
          zoom={1}
          devicePixelRatio={1}
          onZoomChange={onZoomChange}
        />
      )
      act(() => FakeIntersectionObserver.show(0))
      return { requestPage, view }
    }

    it('captures ctrl/cmd + wheel (non-passive), but leaves plain scrolling alone', async function () {
      const onZoomChange = sinon.stub()
      setup(onZoomChange)
      const list = screen.getByTestId('texpresso-page-list')
      const pinch = makeWheel({})
      list.dispatchEvent(pinch)
      expect(pinch.defaultPrevented).to.equal(true)
      expect(onZoomChange.callCount).to.equal(1)
      expect(onZoomChange.firstCall.args[0]).to.be.greaterThan(1)
      const plain = makeWheel({ ctrlKey: false })
      list.dispatchEvent(plain)
      expect(plain.defaultPrevented).to.equal(false)
      const meta = makeWheel({ ctrlKey: false, metaKey: true, deltaY: 2 })
      list.dispatchEvent(meta)
      expect(meta.defaultPrevented).to.equal(true)
      expect(onZoomChange.lastCall.args[0]).to.be.lessThan(
        onZoomChange.firstCall.args[0]
      )
    })

    it('handles ctrl + + - 0 9 and ignores other keys', function () {
      const onZoomChange = sinon.stub()
      setup(onZoomChange)
      const list = screen.getByTestId('texpresso-page-list')
      for (const key of ['=', '+', '-', '0', '9']) {
        const ev = new KeyboardEvent('keydown', {
          key,
          ctrlKey: true,
          bubbles: true,
          cancelable: true,
        })
        act(() => {
          list.dispatchEvent(ev)
        })
        expect(ev.defaultPrevented, key).to.equal(true)
      }
      expect(onZoomChange.getCalls().map(c => c.args[0])).to.deep.equal([
        1.25,
        1.25,
        0.8,
        'fit-width',
        'fit-height',
      ])
      const other = new KeyboardEvent('keydown', {
        key: 'a',
        ctrlKey: true,
        bubbles: true,
        cancelable: true,
      })
      list.dispatchEvent(other)
      expect(other.defaultPrevented).to.equal(false)
    })

    it('coalesces page image requests during a pinch gesture', async function () {
      const clock = sandbox.useFakeTimers({
        toFake: ['setTimeout', 'clearTimeout'],
      })
      try {
        let zoom = 1
        const requestPage = sinon
          .stub()
          .callsFake(async () => image('image/png'))
        const ui = (z: number) => (
          <TexpressoPageList
            pageCount={1}
            pageSizes={[{ width: 612, height: 792 }]}
            requestPage={requestPage}
            zoom={z}
            devicePixelRatio={1}
            onZoomChange={next => {
              zoom = next as number
            }}
          />
        )
        const view = render(ui(zoom))
        act(() => FakeIntersectionObserver.show(0))
        await act(async () => {
          clock.tick(0)
        })
        const baseline = requestPage.callCount
        const list = screen.getByTestId('texpresso-page-list')
        for (let i = 0; i < 8; i++) {
          act(() => {
            list.dispatchEvent(makeWheel({}))
          })
          view.rerender(ui(zoom))
        }
        expect(zoom).to.be.greaterThan(2)
        // pages are scaled by css only while the gesture runs
        expect(
          parseFloat(screen.getByTestId('texpresso-page-0').style.width)
        ).to.be.closeTo(612 * (96 / 72) * zoom, 1)
        expect(requestPage.callCount).to.equal(baseline)
        await act(async () => {
          clock.tick(250)
        })
        view.rerender(ui(zoom))
        await act(async () => {
          clock.tick(0)
        })
        expect(requestPage.callCount).to.equal(baseline + 1)
        const widths = requestPage.getCalls().map(c => c.args[1])
        expect(widths[widths.length - 1]).to.be.greaterThan(widths[0] * 2)
      } finally {
        clock.restore()
      }
    })
  })

  describe('fetching only what is needed', function () {
    type Call = {
      page: number
      options: PageRequestOptions
      d: ReturnType<typeof deferred<PageImage>>
    }
    const setup = () => {
      const calls: Call[] = []
      const requestPage = (
        page: number,
        _w: number,
        options: PageRequestOptions
      ) => {
        const d = deferred<PageImage>()
        calls.push({ page, options, d })
        return d.promise
      }
      return { calls, requestPage }
    }
    const list = (props: Record<string, unknown>) => (
      <TexpressoPageList
        pageCount={6}
        pageSizes={Array(6).fill({ width: 612, height: 792 })}
        zoom={1}
        devicePixelRatio={1}
        {...(props as any)}
      />
    )
    const answer = async (call: Call, extra: Partial<PageImage> = {}) => {
      await act(async () => call.d.resolve(image('image/png', extra)))
      await flush()
    }

    it('prefetches one neighbour once and refreshes only the visible pages per revision', async function () {
      const { calls, requestPage } = setup()
      const { rerender } = render(list({ requestPage, revision: 1 }))
      act(() => FakeIntersectionObserver.show(1))
      await flush()
      await answer(calls[0]) // page 1
      await answer(calls[1]) // neighbour 2
      expect(calls.map(c => c.page)).to.deep.equal([1, 2])

      rerender(list({ requestPage, revision: 2 }))
      await flush()
      expect(calls.map(c => c.page)).to.deep.equal([1, 2, 1]) // not the neighbour again
      await answer(calls[2])
      await flush()
      expect(calls.map(c => c.page)).to.deep.equal([1, 2, 1])

      // the neighbour scrolls into view: now it is refreshed
      act(() => FakeIntersectionObserver.show(1, 2))
      await flush()
      expect(calls.map(c => c.page)).to.deep.equal([1, 2, 1, 2])
    })

    it('never requests a revision that was superseded before its fetch started', async function () {
      const { calls, requestPage } = setup()
      const { rerender } = render(list({ requestPage, revision: 1 }))
      act(() => FakeIntersectionObserver.show(0))
      await flush()
      expect(calls.map(c => c.options.revision)).to.deep.equal([1])
      // revisions 2, 3 and 4 are announced while the fetch for 1 runs
      for (const revision of [2, 3, 4]) {
        rerender(list({ requestPage, revision }))
        await flush()
      }
      expect(calls).to.have.length(1)
      await answer(calls[0], { revision: 1 })
      expect(calls.map(c => c.options.revision)).to.deep.equal([1, 4])
    })

    it('uses the revision the server answered with: no refetch when it is already newest', async function () {
      const { calls, requestPage } = setup()
      const { rerender } = render(list({ requestPage, revision: 1 }))
      act(() => FakeIntersectionObserver.show(0))
      await flush()
      rerender(list({ requestPage, revision: 2 }))
      await flush()
      await answer(calls[0], { revision: 2 }) // answered with the newest while fetching the old one
      expect(calls.filter(c => c.page === 0)).to.have.length(1)
    })

    it('sends the etag of the displayed image and keeps it when the server says unchanged', async function () {
      const { calls, requestPage } = setup()
      const { rerender } = render(
        list({ requestPage, revision: 1, pageCount: 1 })
      )
      act(() => FakeIntersectionObserver.show(0))
      await flush()
      expect(calls[0].options.have).to.equal(undefined)
      await answer(calls[0], { etag: 'abc', revision: 1 })
      const src = screen.getByAltText('Page 1').getAttribute('src')
      expect(created).to.have.length(1)

      rerender(list({ requestPage, revision: 2, pageCount: 1 }))
      await flush()
      expect(calls[1].options.have).to.equal('abc')
      await answer(calls[1], {
        unchanged: true,
        etag: 'abc',
        revision: 2,
        bytes: new Uint8Array(),
      })
      expect(created).to.have.length(1) // no new blob, no decode
      expect(revoked).to.have.length(0)
      expect(screen.getByAltText('Page 1').getAttribute('src')).to.equal(src)
      // and it counts as up to date for revision 2
      rerender(list({ requestPage, revision: 2, pageCount: 1, dark: false }))
      await flush()
      expect(calls).to.have.length(2)

      // changed content replaces the image
      rerender(list({ requestPage, revision: 3, pageCount: 1 }))
      await flush()
      await answer(calls[2], { etag: 'def', revision: 3 })
      expect(created).to.have.length(2)
      expect(revoked).to.have.length(1)
    })

    it('asks for page count discovery on first load and near the end only', async function () {
      const { calls, requestPage } = setup()
      const props = {
        requestPage,
        revision: 1,
        pageCount: 10,
        pageSizes: Array(10).fill({ width: 612, height: 792 }),
      }
      const { rerender } = render(list({ ...props, complete: false }))
      act(() => FakeIntersectionObserver.show(0))
      await flush()
      expect(calls[0].options.discover).to.equal(true) // never saw an exact count
      await answer(calls[0])
      await answer(calls[1])

      rerender(list({ ...props, complete: true, revision: 1 }))
      await flush()
      // an edit: the count is no longer exact, but we saw it once
      rerender(list({ ...props, complete: false, revision: 2 }))
      await flush()
      const mid = calls.find(c => c.options.revision === 2 && c.page === 0)!
      expect(mid.options.discover).to.equal(undefined)
      await answer(mid)
      await answer(calls[calls.length - 1])

      act(() => FakeIntersectionObserver.show(8, 9))
      await flush()
      const end = calls.find(c => c.page === 8)!
      expect(end.options.discover).to.equal(true)
    })
  })

  describe('zoom helpers', function () {
    it('steps through the presets', function () {
      expect(zoomIn(1)).to.equal(1.25)
      expect(zoomOut(1)).to.equal(0.75)
      expect(zoomIn(4)).to.equal(4)
      expect(zoomOut(0.25)).to.equal(0.25)
      expect(zoomIn(1.1)).to.equal(1.25)
    })
    it('resolves fit-width and numeric scales', function () {
      expect(resolveScale('fit-width', 636, 612)).to.equal(1)
      expect(resolveScale(2, 0, 612)).to.be.closeTo((2 * 96) / 72, 1e-9)
      expect(resolveScale(100, 0, 612)).to.be.closeTo((9.99 * 96) / 72, 1e-9) // clamped
      expect(resolveScale(0.01, 0, 612)).to.be.closeTo((0.1 * 96) / 72, 1e-9)
      // fit-height: (800 - 2 * padding) / 800pt
      expect(resolveScale('fit-height', 636, 612, 824, 800)).to.equal(1)
    })
    it('allows only http(s), mailto and in-document links', function () {
      expect(isSafeLinkUri('https://a.b')).to.equal(true)
      expect(isSafeLinkUri('mailto:a@b.c')).to.equal(true)
      expect(isSafeLinkUri('#dest')).to.equal(true)
      expect(isSafeLinkUri('javascript:alert(1)')).to.equal(false)
      expect(isSafeLinkUri('data:text/html,x')).to.equal(false)
      expect(isSafeLinkUri('file:///etc/passwd')).to.equal(false)
      expect(isSafeLinkUri('not a url')).to.equal(false)
    })
  })

  describe('epochs, stale images and failures', function () {
    const sizes = [{ width: 612, height: 792 }]
    const list = (props: Record<string, unknown>) => (
      <TexpressoPageList
        pageCount={1}
        pageSizes={sizes}
        zoom={1}
        devicePixelRatio={1}
        requestPage={sinon.stub().resolves(image('image/png'))}
        {...props}
      />
    )
    const pageEl = () => {
      const page = screen.getByTestId('texpresso-page-0')
      page.getBoundingClientRect = () =>
        ({ left: 0, top: 0, width: 816, height: 1056 }) as DOMRect
      return page
    }

    it('keeps an image of an older epoch only as a placeholder: refetched, no hit test, then adopted on unchanged', async function () {
      const onInverseSync = sinon.stub()
      const requestPage = sinon.stub()
      requestPage
        .onFirstCall()
        .resolves(
          image('image/png', { etag: 'e1', revision: 30, epoch: 'a:0' })
        )
      const second = deferred<PageImage>()
      requestPage.onSecondCall().returns(second.promise)
      const { rerender } = render(
        list({ requestPage, revision: 30, epoch: 'a:0', onInverseSync })
      )
      act(() => FakeIntersectionObserver.show(0))
      await flush()
      fireEvent.click(pageEl())
      expect(onInverseSync).to.have.been.calledOnce
      expect(onInverseSync.firstCall.args[3]).to.deep.equal({
        revision: 30,
        epoch: 'a:0',
      })
      // the engine restarted: revision 31 now means something else, image 30 is not current
      rerender(list({ requestPage, revision: 31, epoch: 'a:1', onInverseSync }))
      await flush()
      expect(requestPage.callCount).to.equal(2)
      expect(requestPage.secondCall.args[2].epoch).to.equal('a:1')
      expect(requestPage.secondCall.args[2].have).to.equal('e1')
      expect(screen.getByAltText('Page 1')).to.exist // placeholder
      onInverseSync.resetHistory()
      fireEvent.click(pageEl())
      expect(onInverseSync).to.not.have.been.called
      await act(async () =>
        second.resolve(
          image('image/png', {
            unchanged: true,
            etag: 'e1',
            revision: 31,
            epoch: 'a:1',
            bytes: new Uint8Array(),
          })
        )
      )
      await flush()
      fireEvent.click(pageEl())
      expect(onInverseSync).to.have.been.calledOnce
      expect(onInverseSync.firstCall.args[3]).to.deep.equal({
        revision: 31,
        epoch: 'a:1',
      })
    })

    it('does not treat a lower revision of a new epoch as covered by an older image', async function () {
      const requestPage = sinon
        .stub()
        .resolves(image('image/png', { revision: 1 }))
      const { rerender } = render(
        list({ requestPage, revision: 30, epoch: 'a:0' })
      )
      act(() => FakeIntersectionObserver.show(0))
      await flush()
      expect(requestPage.callCount).to.equal(1)
      rerender(list({ requestPage, revision: 1, epoch: 'a:1' }))
      await flush()
      expect(requestPage.callCount).to.equal(2)
    })

    it('an answer made for an older epoch only becomes a placeholder, and the new epoch is requested next', async function () {
      const onInverseSync = sinon.stub()
      const late = deferred<PageImage>()
      const requestPage = sinon.stub()
      requestPage.onFirstCall().returns(late.promise)
      requestPage.onSecondCall().returns(new Promise(() => {}))
      const { rerender } = render(
        list({ requestPage, revision: 5, epoch: 'a:0', onInverseSync })
      )
      act(() => FakeIntersectionObserver.show(0))
      await flush()
      rerender(list({ requestPage, revision: 6, epoch: 'a:1', onInverseSync }))
      await flush()
      await act(async () =>
        late.resolve(image('image/png', { epoch: 'a:0', revision: 5 }))
      )
      await flush()
      expect(screen.getByAltText('Page 1')).to.exist
      expect(requestPage.callCount).to.equal(2)
      expect(requestPage.secondCall.args[2].epoch).to.equal('a:1')
      fireEvent.click(pageEl())
      expect(onInverseSync).to.not.have.been.called
    })

    it('disables hit testing and links while invalidated', async function () {
      const onInverseSync = sinon.stub()
      const requestPage = sinon.stub().resolves(
        image('image/png', {
          links: [{ bounds: [0, 0, 10, 10], uri: 'https://x.org/' }],
        })
      )
      const { rerender } = render(
        list({ requestPage, onInverseSync, invalidated: false })
      )
      act(() => FakeIntersectionObserver.show(0))
      await flush()
      expect(document.querySelectorAll('a.texpresso-link')).to.have.length(1)
      rerender(list({ requestPage, onInverseSync, invalidated: true }))
      await flush()
      fireEvent.click(pageEl())
      expect(onInverseSync).to.not.have.been.called
      expect(document.querySelectorAll('a.texpresso-link')).to.have.length(0)
    })

    it('retries transient failures with backoff and clears the error on success', async function () {
      const requestPage = sinon.stub()
      requestPage
        .onFirstCall()
        .rejects(Object.assign(new Error('busy'), { status: 429 }))
      requestPage.onSecondCall().rejects(new TypeError('network'))
      requestPage.onThirdCall().resolves(image('image/png'))
      render(list({ requestPage, retryDelaysMs: [5, 5, 5] }))
      act(() => FakeIntersectionObserver.show(0))
      await flush()
      await new Promise(r => setTimeout(r, 60))
      await flush()
      expect(requestPage.callCount).to.equal(3)
      expect(screen.getByAltText('Page 1')).to.exist
      expect(screen.queryByRole('alert')).to.equal(null)
    })

    it('does not retry permanent errors, and shows stale status with Retry even with an old image', async function () {
      const requestPage = sinon.stub()
      requestPage.onFirstCall().resolves(image('image/png'))
      requestPage
        .onSecondCall()
        .rejects(Object.assign(new Error('bad'), { status: 404 }))
      requestPage.onThirdCall().resolves(image('image/png'))
      const { rerender } = render(
        list({ requestPage, revision: 1, retryDelaysMs: [5] })
      )
      act(() => FakeIntersectionObserver.show(0))
      await flush()
      rerender(list({ requestPage, revision: 2, retryDelaysMs: [5] }))
      await flush()
      await new Promise(r => setTimeout(r, 30))
      await flush()
      expect(requestPage.callCount).to.equal(2)
      expect(screen.getByAltText('Page 1')).to.exist
      await screen.findByText(/may be out of date/)
      fireEvent.click(screen.getByText('Retry'))
      await flush()
      await flush()
      expect(requestPage.callCount).to.equal(3)
      expect(screen.queryByRole('alert')).to.equal(null)
    })

    it('exhausts the bounded retries of a transient failure and then reports it', async function () {
      const requestPage = sinon
        .stub()
        .rejects(Object.assign(new Error('unavailable'), { status: 503 }))
      render(list({ requestPage, retryDelaysMs: [5, 5] }))
      act(() => FakeIntersectionObserver.show(0))
      await flush()
      await new Promise(r => setTimeout(r, 60))
      await flush()
      expect(requestPage.callCount).to.equal(3)
      await screen.findByText(/unavailable/)
    })
  })
})
