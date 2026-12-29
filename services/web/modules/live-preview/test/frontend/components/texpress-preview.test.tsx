import {
  render,
  screen,
  fireEvent,
  waitFor,
  act,
  cleanup,
} from '@testing-library/react'
import sinon from 'sinon'
import { expect } from 'chai'
import { EditorState, Text } from '@codemirror/state'
import { EditorView } from '@codemirror/view'
import * as editor from '@/features/ide-react/context/editor-manager-context'
import * as settings from '@/features/ide-settings/context/project-settings-context'
import * as layout from '@/shared/context/layout-context'
import * as events from '@/shared/hooks/use-event-listener'
import * as fileTreeData from '@/shared/context/file-tree-data-context'
import * as fileTreePath from '@/features/file-tree/contexts/file-tree-path'
import * as detachCompile from '@/shared/context/detach-compile-context'
import * as commandProvider from '@/features/ide-react/hooks/use-command-provider'
import { restartLivePreview } from '../../../frontend/js/hooks/use-live-preview-switch'
import TeXpressoPreview from '../../../frontend/js/components/live-preview-viewer'
import { extension as livePreviewEdits } from '../../../frontend/js/extensions/live-preview-edits'
import { getViewerNavigation } from '@/features/pdf-preview/util/viewer-navigation'
import { FakeEventSource } from '../helpers/fake-event-source'

// jsdom has no WheelEvent
const makeWheel = (props: { ctrlKey?: boolean; deltaY: number }) =>
  Object.assign(new Event('wheel', { bubbles: true, cancelable: true }), {
    ctrlKey: false,
    metaKey: false,
    clientX: 0,
    clientY: 0,
    ...props,
  })
const sleep = (ms: number) => new Promise(r => setTimeout(r, ms))
const BASE = '/project/project/live-preview/'

const tree = (docs: string[] = ['main.tex', 'ch1.tex']) => ({
  _id: 'root-folder',
  name: 'rootFolder',
  docs: docs.map(name => ({ _id: `id-${name}`, name })),
  fileRefs: [{ _id: 'f1', name: 'logo.png', hash: 'abc' }],
  folders: [],
})

describe('TeXpresso preview (streaming)', function () {
  const switchKey = 'texpresso_live_preview:project'
  const sandbox = sinon.createSandbox()
  let fetchStub: sinon.SinonStub
  let listeners: Record<string, (event: any) => void>
  let openDocWithId: sinon.SinonStub
  let currentTree: any
  let darkMode: boolean
  let compileExtra: any
  let originalCreate: any
  let originalRevoke: any
  let originalES: any
  let toolbarHost: HTMLElement

  const setSwitch = (on: boolean) =>
    act(() => {
      if (on) window.localStorage.setItem(switchKey, 'true')
      else window.localStorage.removeItem(switchKey)
      window.dispatchEvent(new StorageEvent('storage', { key: null }))
    })
  const es = () =>
    FakeEventSource.instances[FakeEventSource.instances.length - 1]
  const calls = (suffix: string, method?: string) =>
    fetchStub.getCalls().filter(c => {
      const url = String(c.args[0])
      return (
        url.includes(suffix) &&
        (!method || (c.args[1]?.method ?? 'GET') === method)
      )
    })
  const pageCalls = () => calls('/page/')
  const emitState = (state: object) =>
    act(() => {
      es().emit('ready', {})
      es().emit('state', state)
    })

  function pageResponse() {
    return new Response(new Uint8Array([0x89, 0x50]), {
      headers: {
        'Content-Type': 'image/png',
        'X-TP-Bounds': '[0,0,612,792]',
        'X-TP-Links': '[]',
      },
    })
  }

  const json = (body: unknown, status = 200) =>
    new Response(JSON.stringify(body), {
      status,
      headers: { 'Content-Type': 'application/json' },
    })

  const renderPreview = () =>
    render(<TeXpressoPreview fallback={<div>PDF viewer</div>} />)

  beforeEach(function () {
    window.localStorage.clear()
    FakeEventSource.instances = []
    listeners = {}
    currentTree = tree()
    darkMode = false
    compileExtra = {}
    window.metaAttributesCache.set('ol-livePreviewEnabled', true)
    window.metaAttributesCache.set('ol-project_id', 'project')
    window.metaAttributesCache.set('ol-csrfToken', 'csrf')
    openDocWithId = sinon.stub()
    sandbox.stub(commandProvider, 'useCommandProvider')
    // jsdom has no layout: report a wide top bar so the full controls render
    sandbox.stub(HTMLElement.prototype, 'offsetWidth').get(() => 1000)
    // the regular PDF controls toolbar portals into the top bar
    toolbarHost = document.createElement('div')
    toolbarHost.id = 'toolbar-pdf-controls'
    document.body.appendChild(toolbarHost)
    sandbox
      .stub(layout, 'useLayoutContext')
      .returns({ detachRole: null } as any)
    sandbox
      .stub(settings, 'useProjectSettingsContext')
      .returns({ rootDocId: 'id-main.tex', compiler: 'xelatex' } as any)
    sandbox.stub(editor, 'useEditorManagerContext').callsFake(
      () =>
        ({
          getCurrentDocumentId: () => 'id-main.tex',
          openDocWithId,
        }) as any
    )
    sandbox
      .stub(fileTreeData, 'useFileTreeData')
      .callsFake(() => ({ fileTreeData: currentTree }) as any)
    sandbox.stub(fileTreePath, 'useFileTreePathContext').returns({
      pathInFolder: (id: string) => id.replace(/^id-/, ''),
      findEntityByPath: (path: string) =>
        path === 'ch1.tex' || path === 'main.tex'
          ? { type: 'doc', entity: { _id: `id-${path}`, name: path } }
          : null,
    } as any)
    sandbox.stub(detachCompile, 'useDetachCompileContext').callsFake(
      () =>
        ({
          darkModePdf: darkMode,
          activeOverallTheme: darkMode ? 'dark' : 'light',
          ...compileExtra,
        }) as any
    )
    sandbox.stub(events, 'default').callsFake((name, callback) => {
      listeners[name as string] = callback as any
    })
    fetchStub = sandbox.stub(globalThis, 'fetch').callsFake((async (
      url: string,
      init: any
    ) => {
      if (String(url).includes('/page/')) return pageResponse()
      if (String(url).endsWith('/inverse'))
        return json({ file: 'ch1.tex', line: 7, word: 'foo' })
      if (String(url).endsWith('/forward'))
        return json({ page: 0, x: 100, y: 200, rects: [[90, 190, 200, 210]] })
      if (String(url).endsWith('/edits')) return json({ sequence: 2 })
      return json({})
    }) as any)
    originalES = (globalThis as any).EventSource
    ;(globalThis as any).EventSource = FakeEventSource
    originalCreate = URL.createObjectURL
    originalRevoke = URL.revokeObjectURL
    let n = 0
    URL.createObjectURL = () => `blob:test/${++n}`
    URL.revokeObjectURL = () => {}
    sandbox
      .stub(Element.prototype, 'getBoundingClientRect')
      .returns({ left: 0, top: 0, width: 612, height: 792 } as DOMRect)
  })

  afterEach(function () {
    cleanup()
    toolbarHost.remove()
    sandbox.restore()
    ;(globalThis as any).EventSource = originalES
    URL.createObjectURL = originalCreate
    URL.revokeObjectURL = originalRevoke
    window.localStorage.clear()
  })

  it('uses the PDF viewer when the feature is disabled or the switch is off', function () {
    window.metaAttributesCache.set('ol-livePreviewEnabled', false)
    renderPreview()
    screen.getByText('PDF viewer')
    cleanup()
    window.metaAttributesCache.set('ol-livePreviewEnabled', true)
    renderPreview()
    screen.getByText('PDF viewer')
    expect(FakeEventSource.instances).to.have.length(0)
  })

  it('does nothing when the feature flag is missing: no traffic, no claim, no listeners', function () {
    window.metaAttributesCache.delete('ol-livePreviewEnabled')
    window.localStorage.setItem(switchKey, 'true')
    const addListener = sandbox.spy(window, 'addEventListener')
    renderPreview()
    screen.getByText('PDF viewer')
    expect(FakeEventSource.instances).to.have.length(0)
    expect(fetchStub.callCount).to.equal(0)
    expect(getViewerNavigation()).to.equal(null)
    expect(addListener.callCount).to.equal(0)
    expect(
      livePreviewEdits({ currentDoc: { doc_id: 'id-main.tex' } })
    ).to.deep.equal([])
  })

  it('claims navigation only while the live viewer is mounted', async function () {
    const view = renderPreview()
    expect(getViewerNavigation()).to.equal(null)
    setSwitch(true)
    await waitFor(() => expect(FakeEventSource.instances).to.have.length(1))
    emitState({ revision: 1, pageCount: 1, complete: true })
    await waitFor(() => expect(getViewerNavigation()).to.not.equal(null))
    setSwitch(false)
    await waitFor(() => expect(getViewerNavigation()).to.equal(null))
    setSwitch(true)
    await waitFor(() => expect(FakeEventSource.instances).to.have.length(2))
    emitState({ revision: 1, pageCount: 1, complete: true })
    await waitFor(() => expect(getViewerNavigation()).to.not.equal(null))
    view.unmount()
    expect(getViewerNavigation()).to.equal(null)
  })

  it('keeps the PDF viewer in a detached window', function () {
    ;(layout.useLayoutContext as sinon.SinonStub).returns({
      detachRole: 'detached',
    })
    renderPreview()
    screen.getByText('PDF viewer')
    expect(FakeEventSource.instances).to.have.length(0)
  })

  it('opens a session, syncs files and renders pages from state events', async function () {
    renderPreview()
    setSwitch(true)
    await waitFor(() => expect(FakeEventSource.instances).to.have.length(1))
    expect(es().url).to.match(new RegExp(`^${BASE}[0-9a-f-]{36}/events$`))
    await waitFor(() => expect(calls('/files', 'PUT')).to.have.length(1))
    const put = calls('/files', 'PUT')[0]
    expect(JSON.parse(put.args[1].body).files).to.deep.equal([
      { kind: 'doc', path: 'ch1.tex' },
      { kind: 'binary', path: 'logo.png', hash: 'abc' },
      { kind: 'doc', path: 'main.tex' },
    ])
    screen.getByText('Starting TeXpresso preview…')
    emitState({ revision: 1, sequence: 0, pageCount: 2, complete: true })
    await waitFor(() => expect(pageCalls().length).to.be.greaterThan(0))
    expect(String(pageCalls()[0].args[0])).to.match(
      /\/page\/0\?rev=1&gen=0&w=\d+&dark=0$/
    )
    await waitFor(() =>
      expect(
        screen.getByTestId('texpresso-page-0').getAttribute('data-loaded')
      ).to.equal('true')
    )
    await waitFor(() => expect(toolbarHost.textContent).to.contain('/ 2'))
    expect(document.querySelector('svg.texpresso, script')).to.equal(null)
  })

  describe('TeX error of a stopped engine', function () {
    const texError =
      "! LaTeX Error: File `revtex9-9.cls' not found.\n\nType X to quit"

    it('replaces the starting message when the engine stops before a page', async function () {
      renderPreview()
      setSwitch(true)
      await waitFor(() => expect(FakeEventSource.instances).to.have.length(1))
      screen.getByText('Starting TeXpresso preview…')
      emitState({
        revision: 1,
        sequence: 0,
        pageCount: 0,
        complete: false,
        stopped: true,
        texError,
      })
      await screen.findByText('TeX stopped with an error:')
      expect(screen.getByTestId('texpress-tex-error').textContent).to.equal(
        texError
      )
      screen.getByText(/Use Recompile or the compile logs/)
      expect(screen.queryByText('Starting TeXpresso preview…')).to.equal(null)
    })

    it('renders the error as text, not HTML', async function () {
      renderPreview()
      setSwitch(true)
      await waitFor(() => expect(FakeEventSource.instances).to.have.length(1))
      emitState({
        revision: 1,
        sequence: 0,
        pageCount: 0,
        complete: false,
        stopped: true,
        texError: '! <img src=x onerror=alert(1)>',
      })
      const box = await screen.findByTestId('texpress-tex-error')
      expect(box.querySelector('img')).to.equal(null)
      expect(box.textContent).to.equal('! <img src=x onerror=alert(1)>')
    })

    it('keeps existing pages under a notice that the next state clears', async function () {
      renderPreview()
      setSwitch(true)
      await waitFor(() => expect(FakeEventSource.instances).to.have.length(1))
      emitState({ revision: 1, sequence: 0, pageCount: 2, complete: true })
      await waitFor(() => screen.getByTestId('texpresso-page-0'))
      act(() => {
        es().emit('state', {
          revision: 2,
          sequence: 1,
          pageCount: 0,
          complete: false,
          stopped: true,
          texError,
        })
      })
      await screen.findByTestId('texpress-tex-error')
      screen.getByTestId('texpresso-page-0')
      act(() => {
        es().emit('state', {
          revision: 3,
          sequence: 2,
          pageCount: 2,
          complete: true,
        })
      })
      await waitFor(() =>
        expect(screen.queryByTestId('texpress-tex-error')).to.equal(null)
      )
      screen.getByTestId('texpresso-page-0')
    })

    it('says so when neither a page nor an error arrives within a minute', async function () {
      const clock = sandbox.useFakeTimers({
        toFake: ['setTimeout', 'clearTimeout'],
      })
      renderPreview()
      setSwitch(true)
      expect(FakeEventSource.instances).to.have.length(1)
      screen.getByText('Starting TeXpresso preview…')
      act(() => {
        clock.tick(60_000)
      })
      screen.getByText(/has not produced a page yet/)
      expect(screen.queryByText('Starting TeXpresso preview…')).to.equal(null)
      clock.restore()
    })
  })

  it('passes the dark flag when the PDF dark mode is on', async function () {
    darkMode = true
    renderPreview()
    setSwitch(true)
    emitState({ revision: 1, pageCount: 1, complete: true })
    await waitFor(() => expect(pageCalls().length).to.be.greaterThan(0))
    expect(String(pageCalls()[0].args[0])).to.contain('dark=1')
  })

  it('sends typed edits as a batch and re-requests pages for the new revision', async function () {
    renderPreview()
    setSwitch(true)
    await waitFor(() => expect(calls('/files', 'PUT')).to.have.length(1))
    emitState({ revision: 1, sequence: 0, pageCount: 1, complete: true })
    await waitFor(() => expect(pageCalls()).to.have.length(1))

    // a real CodeMirror view with the editor extension, typing in main.tex
    const view = new EditorView({
      state: EditorState.create({
        doc: 'hello\nworld',
        extensions: [
          // same shape as the options of the editor's createExtensions
          livePreviewEdits({
            currentDoc: { currentDoc: { doc_id: 'id-main.tex' } },
          }),
        ],
      }),
      parent: document.body,
    })
    view.dispatch({ changes: { from: 11, insert: '!' } })
    view.dispatch({ changes: { from: 0, insert: '\\' } })
    view.destroy()

    await waitFor(() => expect(calls('/edits', 'POST')).to.have.length(1))
    const [url, init] = calls('/edits', 'POST')[0].args
    expect(url).to.contain(BASE)
    expect(init.headers['X-CSRF-Token']).to.equal('csrf')
    expect(JSON.parse(init.body)).to.deep.include({
      doc: 'main.tex',
      baseSeq: 0,
    })
    expect(JSON.parse(init.body).edits).to.deep.equal([
      { from: [1, 5], to: [1, 5], text: '!' },
      { from: [0, 0], to: [0, 0], text: '\\' },
    ])

    act(() => es().emit('invalidated', { revision: 2 }))
    emitState({ revision: 2, sequence: 2, pageCount: 1, complete: true })
    await waitFor(() => expect(pageCalls()).to.have.length(2))
    expect(String(pageCalls()[1].args[0])).to.contain('rev=2')
  })

  it('ignores edits for documents that are not in the file tree', async function () {
    renderPreview()
    setSwitch(true)
    await waitFor(() => expect(calls('/files', 'PUT')).to.have.length(1))
    emitState({ revision: 1, pageCount: 1, complete: true })
    const { publishTexpressoEdits } =
      await import('../../../frontend/js/components/texpresso-viewer/edit-bus')
    publishTexpressoEdits({
      docId: '',
      edits: [{ from: [0, 0], to: [0, 0], text: 'x' }],
      doc: Text.of(['x']),
    })
    await new Promise(r => setTimeout(r, 80))
    expect(calls('/edits')).to.have.length(0)
  })

  it('re-syncs files after file tree changes', async function () {
    const { rerender } = renderPreview()
    setSwitch(true)
    await waitFor(() => expect(calls('/files', 'PUT')).to.have.length(1))
    emitState({ revision: 1, pageCount: 1, complete: true })
    currentTree = tree(['main.tex', 'ch1.tex', 'new.tex'])
    rerender(<TeXpressoPreview fallback={<div>PDF viewer</div>} />)
    await waitFor(() => expect(calls('/files', 'PUT')).to.have.length(2), {
      timeout: 2000,
    })
    expect(
      JSON.parse(calls('/files', 'PUT')[1].args[1].body).files
    ).to.deep.include({ kind: 'doc', path: 'new.tex' })
  })

  it('jumps to the source line when a page is double clicked', async function () {
    renderPreview()
    setSwitch(true)
    emitState({ revision: 3, pageCount: 1, complete: true })
    await waitFor(() =>
      expect(
        screen.getByTestId('texpresso-page-0').getAttribute('data-loaded')
      ).to.equal('true')
    )
    fireEvent.doubleClick(screen.getByTestId('texpresso-page-0'), {
      clientX: 306,
      clientY: 396,
    })
    await waitFor(() => expect(openDocWithId.callCount).to.equal(1))
    expect(openDocWithId.firstCall.args).to.deep.equal([
      'id-ch1.tex',
      { gotoLine: 7, selectText: 'foo' },
    ])
    const body = JSON.parse(calls('/inverse')[0].args[1].body)
    expect(body).to.deep.equal({ rev: 3, gen: 0, page: 0, x: 306, y: 396 })
  })

  it('syncs the editor cursor to the PDF with a highlight on the sync event', async function () {
    renderPreview()
    setSwitch(true)
    emitState({ revision: 1, pageCount: 1, complete: true })
    await waitFor(() =>
      expect(
        screen.getByTestId('texpresso-page-0').getAttribute('data-loaded')
      ).to.equal('true')
    )
    // the editor's "Go to code location in PDF" arrow emits this event
    act(() =>
      listeners['cursor:editor:update']({ detail: { row: 4, column: 2 } })
    )
    act(() => getViewerNavigation()?.syncToPdf())
    await waitFor(() =>
      expect(document.querySelector('.texpresso-highlight')).to.not.equal(null)
    )
    expect(JSON.parse(calls('/forward')[0].args[1].body)).to.deep.equal({
      file: 'main.tex',
      line: 5,
      column: 2,
    })
  })

  describe('controls in the top bar', function () {
    async function ready(pageCount = 3) {
      renderPreview()
      setSwitch(true)
      emitState({ revision: 1, pageCount, complete: true })
      await waitFor(() =>
        expect(
          screen.getByTestId('texpresso-page-0').getAttribute('data-loaded')
        ).to.equal('true')
      )
    }

    it('renders the regular toolbar into the top bar, not an inner one', async function () {
      await ready()
      expect(
        document.querySelector(
          'nav[aria-label="TeXpresso live preview controls"]'
        )
      ).to.equal(null)
      await waitFor(() =>
        expect(
          toolbarHost.querySelector('.pdfjs-viewer-controls')
        ).to.not.equal(null)
      )
      expect(
        (
          toolbarHost.querySelector(
            '.pdfjs-page-number-input input'
          ) as HTMLInputElement
        ).value
      ).to.equal('1')
      expect(toolbarHost.textContent).to.contain('95%')
      expect(toolbarHost.textContent).to.not.contain('Go to code location')
    })

    it('maps the zoom buttons, fit modes and the page input onto the page list', async function () {
      await ready()
      await waitFor(() => screen.getByRole('button', { name: 'Zoom in' }))
      const widthOf = () =>
        (screen.getByTestId('texpresso-page-0') as HTMLElement).style.width
      const fit = widthOf()
      fireEvent.click(screen.getByRole('button', { name: 'Zoom in' }))
      await waitFor(() => expect(widthOf()).to.not.equal(fit))
      const zoomedIn = parseFloat(widthOf())
      fireEvent.click(screen.getByRole('button', { name: 'Zoom out' }))
      await waitFor(() =>
        expect(parseFloat(widthOf())).to.be.lessThan(zoomedIn)
      )
      fireEvent.click(
        toolbarHost.querySelector('#pdf-zoom-dropdown') as HTMLElement
      )
      fireEvent.click(
        await screen.findByRole('menuitem', { name: /Fit to width/ })
      )
      await waitFor(() => expect(widthOf()).to.equal(fit))
      // next page scrolls the list
      fireEvent.click(screen.getByRole('button', { name: 'Next page' }))
      await waitFor(() =>
        expect(
          (
            toolbarHost.querySelector(
              '.pdfjs-page-number-input input'
            ) as HTMLInputElement
          ).value
        ).to.equal('2')
      )
    })

    it('zooms the preview (not the browser) on ctrl+wheel and ctrl+plus', async function () {
      await ready()
      const list = screen.getByTestId('texpresso-page-list')
      const width = () =>
        parseFloat(screen.getByTestId('texpresso-page-0').style.width)
      const w0 = width()
      const wheel = makeWheel({ ctrlKey: true, deltaY: -10 })
      act(() => {
        list.dispatchEvent(wheel)
      })
      expect(wheel.defaultPrevented).to.equal(true)
      await waitFor(() => expect(width()).to.be.greaterThan(w0))
      const w1 = width()
      const key = new KeyboardEvent('keydown', {
        key: '=',
        ctrlKey: true,
        bubbles: true,
        cancelable: true,
      })
      act(() => {
        list.dispatchEvent(key)
      })
      expect(key.defaultPrevented).to.equal(true)
      await waitFor(() => expect(width()).to.be.greaterThan(w1))
      const plain = makeWheel({ deltaY: 10 })
      act(() => {
        list.dispatchEvent(plain)
      })
      expect(plain.defaultPrevented).to.equal(false)
    })

    it('restarts the session on the restart request but keeps the switch on', async function () {
      await ready()
      expect(FakeEventSource.instances).to.have.length(1)
      act(() => {
        restartLivePreview()
      })
      await waitFor(() => expect(FakeEventSource.instances).to.have.length(2))
      expect(window.localStorage.getItem(switchKey)).to.equal('true')
      expect(calls('/close', 'POST').length).to.be.greaterThan(0)
    })
  })

  describe('cursor following', function () {
    const move = (row: number, column = 0) =>
      act(() => listeners['cursor:editor:update']({ detail: { row, column } }))
    async function ready() {
      const view = renderPreview()
      setSwitch(true)
      emitState({ revision: 1, pageCount: 2, complete: true })
      await waitFor(() =>
        expect(
          screen.getByTestId('texpresso-page-0').getAttribute('data-loaded')
        ).to.equal('true')
      )
      return view
    }
    const hide = (view: { rerender: (ui: any) => void }) => {
      ;(layout.useLayoutContext as sinon.SinonStub).returns({
        detachRole: null,
        view: 'history',
        pdfLayout: 'sideBySide',
      })
      view.rerender(<TeXpressoPreview fallback={<div>PDF viewer</div>} />)
    }

    it('does not follow the cursor while the pane is hidden, and drops a position queued before hiding', async function () {
      const view = await ready()
      move(2) // queued, not yet sent
      hide(view)
      move(3)
      await sleep(600)
      expect(calls('/forward')).to.have.length(0)
    })

    it('syncs to the latest cursor position after a pause, once', async function () {
      await ready()
      move(1)
      move(2)
      move(3)
      expect(calls('/forward')).to.have.length(0)
      await waitFor(() => expect(calls('/forward')).to.have.length(1), {
        timeout: 1500,
      })
      expect(JSON.parse(calls('/forward')[0].args[1].body).line).to.equal(4)
    })

    it('retries a forward search that the engine superseded (HTTP 409)', async function () {
      let n = 0
      fetchStub.callsFake(((url: string, init: any) => {
        if (String(url).endsWith('/forward') && n++ === 0)
          return Promise.resolve(json({ message: 'Superseded' }, 409))
        if (String(url).includes('/page/'))
          return Promise.resolve(pageResponse())
        return Promise.resolve(
          json({ page: 0, x: 100, y: 200, rects: [[90, 190, 200, 210]] })
        )
      }) as any)
      await ready()
      move(2)
      await waitFor(() => expect(calls('/forward')).to.have.length(2), {
        timeout: 2000,
      })
      await waitFor(() =>
        expect(document.querySelector('.texpresso-highlight')).to.not.equal(
          null
        )
      )
    })

    it('does not follow when switched off', async function () {
      window.localStorage.setItem('texpresso_follow_cursor:project', 'false')
      await ready()
      move(5)
      await sleep(400)
      expect(calls('/forward')).to.have.length(0)
    })

    it('does not follow right after the user scrolled the preview', async function () {
      await ready()
      fireEvent.wheel(screen.getByTestId('texpresso-page-list'), {
        deltaY: 50,
      })
      move(5)
      await sleep(400)
      expect(calls('/forward')).to.have.length(0)
    })
  })

  it('shows server errors, retries with a new session and closes on deactivate', async function () {
    renderPreview()
    setSwitch(true)
    await waitFor(() => expect(FakeEventSource.instances).to.have.length(1))
    const first = es()
    act(() => first.emit('error', { code: 'boom', message: 'engine crashed' }))
    await screen.findByRole('alert')
    screen.getByText('engine crashed')
    fireEvent.click(screen.getByText('Retry preview'))
    await waitFor(() => expect(FakeEventSource.instances).to.have.length(2))
    expect(first.closed).to.equal(true)
    expect(calls('/close', 'POST')).to.have.length(1)
    expect(es().url).to.not.equal(first.url)
    setSwitch(false)
    screen.getByText('PDF viewer')
    expect(calls('/close', 'POST')).to.have.length(2)
    const init = calls('/close', 'POST')[1].args[1]
    expect(init.keepalive).to.equal(true)
    expect(init.headers['X-CSRF-Token']).to.equal('csrf')
  })
  ;[
    [
      'capacity',
      'The live preview server is full right now. Wait a moment, then retry.',
    ],
    [
      'user-capacity',
      'You have too many live previews open. Close the preview of another project or wait a minute, then retry.',
    ],
    [
      'start-rate-limited',
      'Live previews are being started too quickly. Wait a moment, then retry.',
    ],
  ].forEach(([code, message]) => {
    it(`explains a refused session (${code}) in plain words, without retrying at once`, async function () {
      renderPreview()
      setSwitch(true)
      await waitFor(() => expect(FakeEventSource.instances).to.have.length(1))
      act(() => {
        es().emit('closed', {
          reason: 'limit',
          code,
          retryAfter: 30,
          message: 'server wording',
        })
      })
      await screen.findByText(message)
      expect(screen.queryByText('server wording')).to.equal(null)
      screen.getByText('Retry preview')
      // the automatic retry waits for seconds, not milliseconds
      await new Promise(resolve => setTimeout(resolve, 1000))
      expect(FakeEventSource.instances).to.have.length(1)
    })
  })

  it('a real failed HTTP answer shows the stock viewer with a retry and releases the navigation claim', async function () {
    let fail = true
    fetchStub.callsFake((async (url: string, init: any) => {
      if (init?.method === 'PUT' && String(url).endsWith('/files') && fail)
        return json(
          { code: 'clsi-incompatible', message: 'adapter too old' },
          503
        )
      if (String(url).includes('/page/')) return pageResponse()
      return json({})
    }) as any)
    renderPreview()
    setSwitch(true)
    await waitFor(() => expect(calls('/files', 'PUT')).to.have.length(1))
    await screen.findByText('adapter too old')
    // the stock viewer is back and the host navigation is not claimed by the failed preview
    screen.getByText('PDF viewer')
    expect(getViewerNavigation()).to.equal(null)
    fail = false
    fireEvent.click(screen.getByText('Retry preview'))
    await waitFor(() => expect(FakeEventSource.instances).to.have.length(2))
    emitState({ revision: 1, pageCount: 1, complete: true })
    await waitFor(() => expect(getViewerNavigation()).to.not.equal(null))
    expect(screen.queryByText('PDF viewer')).to.equal(null)
  })

  it('when another tab replaces the session, shows the stock viewer, releases the claim and offers Use here', async function () {
    renderPreview()
    setSwitch(true)
    await waitFor(() => expect(FakeEventSource.instances).to.have.length(1))
    emitState({ revision: 1, pageCount: 1, complete: true })
    await waitFor(() => expect(getViewerNavigation()).to.not.equal(null))
    act(() => es().emit('closed', { reason: 'replaced' }))
    await screen.findByText('PDF viewer')
    expect(getViewerNavigation()).to.equal(null)
    await screen.findByText('Live preview is active in another tab')
    expect(screen.queryByText(/could not be updated/)).to.equal(null)
    expect(FakeEventSource.instances).to.have.length(1)
    fireEvent.click(screen.getByText('Use here'))
    await waitFor(() => expect(FakeEventSource.instances).to.have.length(2))
    await waitFor(() =>
      expect(
        screen.queryByText('Live preview is active in another tab')
      ).to.equal(null)
    )
  })

  it('shows the stock viewer with Use here and does not reconnect when the stream cap superseded the session', async function () {
    renderPreview()
    setSwitch(true)
    await waitFor(() => expect(FakeEventSource.instances).to.have.length(1))
    emitState({ revision: 1, pageCount: 1, complete: true })
    await waitFor(() => expect(getViewerNavigation()).to.not.equal(null))
    act(() => es().emit('closed', { reason: 'superseded' }))
    await screen.findByText('PDF viewer')
    expect(getViewerNavigation()).to.equal(null)
    screen.getByText('Use here')
    await sleep(50)
    expect(FakeEventSource.instances).to.have.length(1)
  })

  describe('navigation claim follows visibility and readiness', function () {
    const rerenderWith = (
      view: { rerender: (ui: any) => void },
      layoutValue: object
    ) => {
      ;(layout.useLayoutContext as sinon.SinonStub).returns({
        detachRole: null,
        ...layoutValue,
      })
      view.rerender(<TeXpressoPreview fallback={<div>PDF viewer</div>} />)
    }
    const visible = { view: 'editor', pdfLayout: 'sideBySide' }

    it('is not claimed before the first page exists, then claimed', async function () {
      renderPreview()
      setSwitch(true)
      await waitFor(() => expect(FakeEventSource.instances).to.have.length(1))
      act(() => es().emit('ready', {}))
      await sleep(30)
      expect(getViewerNavigation()).to.equal(null) // no page yet
      emitState({ revision: 1, pageCount: 1, complete: true })
      await waitFor(() => expect(getViewerNavigation()).to.not.equal(null))
    })

    it('flat editor-only layout: a hidden initial mount never claims, showing the pane does', async function () {
      ;(layout.useLayoutContext as sinon.SinonStub).returns({
        detachRole: null,
        view: 'editor',
        pdfLayout: 'flat',
      })
      const view = renderPreview()
      setSwitch(true)
      await sleep(50)
      expect(FakeEventSource.instances).to.have.length(0) // no engine
      expect(getViewerNavigation()).to.equal(null)
      rerenderWith(view, { view: 'pdf', pdfLayout: 'flat' })
      await waitFor(() => expect(FakeEventSource.instances).to.have.length(1))
      emitState({ revision: 1, pageCount: 1, complete: true })
      await waitFor(() => expect(getViewerNavigation()).to.not.equal(null))
      // back to the editor: released, the stock behaviour applies
      rerenderWith(view, { view: 'editor', pdfLayout: 'flat' })
      await waitFor(() => expect(getViewerNavigation()).to.equal(null))
      rerenderWith(view, { view: 'pdf', pdfLayout: 'flat' })
      await waitFor(() => expect(getViewerNavigation()).to.not.equal(null))
    })

    it('history view releases the claim and the return to the editor claims again', async function () {
      const view = renderPreview()
      rerenderWith(view, visible)
      setSwitch(true)
      await waitFor(() => expect(FakeEventSource.instances).to.have.length(1))
      emitState({ revision: 1, pageCount: 1, complete: true })
      await waitFor(() => expect(getViewerNavigation()).to.not.equal(null))
      rerenderWith(view, { view: 'history', pdfLayout: 'sideBySide' })
      await waitFor(() => expect(getViewerNavigation()).to.equal(null))
      rerenderWith(view, visible)
      await waitFor(() => expect(getViewerNavigation()).to.not.equal(null))
    })
  })

  it('does no work while the PDF pane is hidden and reconciles typed text when it is shown', async function () {
    const useLayout = layout.useLayoutContext as sinon.SinonStub
    useLayout.returns({
      detachRole: null,
      view: 'history',
      pdfLayout: 'sideBySide',
    })
    const view = renderPreview()
    setSwitch(true)
    await sleep(100)
    expect(FakeEventSource.instances).to.have.length(0)
    expect(fetchStub.callCount).to.equal(0)
    useLayout.returns({
      detachRole: null,
      view: 'editor',
      pdfLayout: 'sideBySide',
    })
    view.rerender(<TeXpressoPreview fallback={<div>PDF viewer</div>} />)
    await waitFor(() => expect(calls('/files', 'PUT')).to.have.length(1))
    emitState({ revision: 1, sequence: 0, pageCount: 1, complete: true })
    // collapsing the pane: typing is only recorded
    useLayout.returns({ detachRole: null, view: 'editor', pdfLayout: 'flat' })
    view.rerender(<TeXpressoPreview fallback={<div>PDF viewer</div>} />)
    const editor = new EditorView({
      state: EditorState.create({
        doc: 'hello',
        extensions: [
          livePreviewEdits({
            currentDoc: { currentDoc: { doc_id: 'id-main.tex' } },
          }),
        ],
      }),
      parent: document.body,
    })
    editor.dispatch({ changes: { from: 5, insert: '!' } })
    editor.destroy()
    await sleep(100)
    expect(calls('/edits', 'POST')).to.have.length(0)
    expect(calls('/files', 'PUT')).to.have.length(1)
    useLayout.returns({
      detachRole: null,
      view: 'editor',
      pdfLayout: 'sideBySide',
    })
    view.rerender(<TeXpressoPreview fallback={<div>PDF viewer</div>} />)
    await waitFor(() => expect(calls('/files', 'PUT')).to.have.length(2))
    expect(
      JSON.parse(calls('/files', 'PUT')[1].args[1].body).docs
    ).to.deep.equal({
      'main.tex': 'hello!',
    })
  })

  it('a tree sync carries the text of a doc whose ops the editor has not acknowledged, until the ack', async function () {
    const { rerender } = renderPreview()
    setSwitch(true)
    await waitFor(() => expect(calls('/files', 'PUT')).to.have.length(1))
    emitState({ revision: 1, sequence: 0, pageCount: 1, complete: true })
    const listeners = new Set<() => void>()
    let buffered = true
    const realtime = {
      doc_id: 'id-main.tex',
      hasBufferedOps: () => buffered,
      on: (_: string, cb: () => void) => listeners.add(cb),
      off: (_: string, cb: () => void) => listeners.delete(cb),
    }
    const editor = new EditorView({
      state: EditorState.create({
        doc: 'hello',
        extensions: [
          livePreviewEdits({ currentDoc: { currentDoc: realtime } }),
        ],
      }),
      parent: document.body,
    })
    editor.dispatch({ changes: { from: 5, insert: '!' } })
    editor.destroy()
    await waitFor(() => expect(calls('/edits', 'POST')).to.have.length(1))
    currentTree = tree(['main.tex', 'ch1.tex', 'new.tex'])
    rerender(<TeXpressoPreview fallback={<div>PDF viewer</div>} />)
    await waitFor(() => expect(calls('/files', 'PUT')).to.have.length(2), {
      timeout: 2000,
    })
    expect(
      JSON.parse(calls('/files', 'PUT')[1].args[1].body).docs
    ).to.deep.equal({ 'main.tex': 'hello!' })
    buffered = false
    act(() => listeners.forEach(cb => cb()))
    currentTree = tree(['main.tex', 'ch1.tex', 'new.tex', 'newer.tex'])
    rerender(<TeXpressoPreview fallback={<div>PDF viewer</div>} />)
    await waitFor(() => expect(calls('/files', 'PUT')).to.have.length(3), {
      timeout: 2000,
    })
    expect(
      JSON.parse(calls('/files', 'PUT')[2].args[1].body)
    ).to.not.have.property('docs')
  })

  it('closes the session on pagehide and unmount', async function () {
    const { unmount } = renderPreview()
    setSwitch(true)
    await waitFor(() => expect(FakeEventSource.instances).to.have.length(1))
    act(() => {
      window.dispatchEvent(new Event('pagehide'))
    })
    expect(calls('/close', 'POST')).to.have.length(1)
    unmount()
    // closing twice is harmless and does not send a second request
    expect(calls('/close', 'POST')).to.have.length(1)
  })

  it('suspends on a persisted pagehide and resumes with a new session on a persisted pageshow', async function () {
    const transition = (type: string, persisted: boolean) =>
      Object.assign(new Event(type), { persisted })
    renderPreview()
    setSwitch(true)
    await waitFor(() => expect(FakeEventSource.instances).to.have.length(1))
    await waitFor(() => expect(calls('/files', 'PUT')).to.have.length(1))
    act(() => {
      window.dispatchEvent(transition('pagehide', true))
    })
    expect(calls('/close', 'POST')).to.have.length(1)
    expect(calls('/close', 'POST')[0].args[1].keepalive).to.equal(true)
    // a non-persisted pageshow is not a restore
    act(() => {
      window.dispatchEvent(transition('pageshow', false))
    })
    await sleep(30)
    expect(FakeEventSource.instances).to.have.length(1)
    act(() => {
      window.dispatchEvent(transition('pageshow', true))
    })
    await waitFor(() => expect(FakeEventSource.instances).to.have.length(2))
    await waitFor(() => expect(calls('/files', 'PUT')).to.have.length(2))
  })

  it('falls back to the PDF viewer for non-XeLaTeX projects', function () {
    ;(settings.useProjectSettingsContext as sinon.SinonStub).returns({
      rootDocId: 'id-main.tex',
      compiler: 'pdflatex',
    })
    renderPreview()
    setSwitch(true)
    screen.getByText('PDF viewer')
    expect(FakeEventSource.instances).to.have.length(0)
  })

  it('pauses when the server ends the session as idle and resumes on demand', async function () {
    renderPreview()
    setSwitch(true)
    await waitFor(() => expect(calls('/files', 'PUT')).to.have.length(1))
    emitState({ revision: 1, pageCount: 2, complete: true })
    await waitFor(() => expect(pageCalls().length).to.be.greaterThan(0))
    act(() => es().emit('closed', { reason: 'idle' }))
    await screen.findByText(/paused after a period of inactivity/)
    // no automatic reopening
    await sleep(50)
    expect(FakeEventSource.instances).to.have.length(1)
    expect(screen.queryByText(/could not be updated/)).to.equal(null)
    fireEvent.click(screen.getByText('Resume preview'))
    await waitFor(() => expect(FakeEventSource.instances).to.have.length(2))
    await waitFor(() => expect(calls('/files', 'PUT')).to.have.length(2))
  })

  describe('bibliography aux refresh', function () {
    const compiled = (build: string, paths: string[]) => ({
      pdfFile: { build },
      clsiServerId: 'clsi-1',
      fileList: {
        top: [],
        other: paths.map(path => ({ path, build })),
      },
    })
    const auxCalls = () => calls('/aux', 'POST')

    it('sends the build once, re-sends per new build and per new session', async function () {
      compileExtra = compiled('b1', ['output.pdf', 'output.bbl', 'output.aux'])
      const view = renderPreview()
      setSwitch(true)
      await waitFor(() => expect(calls('/files', 'PUT')).to.have.length(1))
      emitState({ revision: 1, pageCount: 1, complete: true })
      await waitFor(() => expect(auxCalls()).to.have.length(1))
      expect(JSON.parse(auxCalls()[0].args[1].body)).to.deep.equal({
        buildId: 'b1',
        clsiServerId: 'clsi-1',
      })
      view.rerender(<TeXpressoPreview fallback={<div>PDF viewer</div>} />)
      // server restarted the engine on the same session: no new session
      act(() => {
        es().emit('invalidated', { revision: 2 })
        es().emit('ready', {})
        es().emit('state', { revision: 2, pageCount: 1, complete: true })
      })
      expect(FakeEventSource.instances).to.have.length(1)
      expect(screen.queryByText(/could not be updated/)).to.equal(null)
      await sleep(30)
      expect(auxCalls()).to.have.length(1)

      compileExtra = compiled('b2', ['output.pdf', 'output.bbl'])
      view.rerender(<TeXpressoPreview fallback={<div>PDF viewer</div>} />)
      await waitFor(() => expect(auxCalls()).to.have.length(2))
      expect(JSON.parse(auxCalls()[1].args[1].body).buildId).to.equal('b2')

      // a replacement session gets the latest build again
      act(() => es().emit('closed', { reason: 'clsi-lost' }))
      await waitFor(() => expect(FakeEventSource.instances).to.have.length(2))
      await waitFor(() => expect(auxCalls()).to.have.length(3))
      expect(JSON.parse(auxCalls()[2].args[1].body).buildId).to.equal('b2')
    })

    it('skips builds without .bbl or .aux and stale file lists', async function () {
      compileExtra = compiled('b1', ['output.pdf', 'output.log'])
      const view = renderPreview()
      setSwitch(true)
      await waitFor(() => expect(calls('/files', 'PUT')).to.have.length(1))
      emitState({ revision: 1, pageCount: 1, complete: true })
      await sleep(30)
      expect(auxCalls()).to.have.length(0)
      // failed compile: file list of another build than the shown pdf
      compileExtra = {
        ...compiled('b1', ['output.pdf']),
        fileList: { top: [], other: [{ path: 'output.aux', build: 'b2' }] },
      }
      view.rerender(<TeXpressoPreview fallback={<div>PDF viewer</div>} />)
      await sleep(30)
      expect(auxCalls()).to.have.length(0)
    })
  })
})
