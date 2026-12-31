// End-to-end test: create a project from the 'example' template and compile it
// with each LaTeX compiler through the real web -> CLSI path.
//
// Runs inside the web container, which lets it import web modules by absolute
// path to create a disposable user. See run-e2e.sh.
//
// Env:
//   OVERLEAF_E2E_BASE_URL         default http://127.0.0.1:4000
//   OVERLEAF_E2E_EXPECT_IMAGES    comma list of acceptable project imageName values
//   OVERLEAF_E2E_COMPILERS        default pdflatex,xelatex,lualatex
//   OVERLEAF_E2E_REPORT_ONLY      comma list of compilers whose failure is only a warning (default none)
//   OVERLEAF_E2E_REQUIRE_PREVIEW  1 => live preview failure fails the test
//   OVERLEAF_E2E_EXPECT_UNLIMITED_STARTS  1 => server has no engine start limit (OVERLEAF_TEXPRESSO_STARTS_PER_MINUTE=0);
//                                 all 10 rapid previews must succeed instead of being refused with start-rate-limited
//   OVERLEAF_E2E_PUBLIC_URL       default http://127.0.0.1:80 (container nginx, what a browser hits)
//   OVERLEAF_E2E_WEB_ROOT         default /overleaf/services/web
import crypto from 'node:crypto'

const base = process.env.OVERLEAF_E2E_BASE_URL || 'http://127.0.0.1:4000'
const publicBase = process.env.OVERLEAF_E2E_PUBLIC_URL || 'http://127.0.0.1:80'
const webRoot = process.env.OVERLEAF_E2E_WEB_ROOT || '/overleaf/services/web'
const list = (v, d = '') =>
  (v ?? d)
    .split(',')
    .map(s => s.trim())
    .filter(Boolean)
const expectImages = list(process.env.OVERLEAF_E2E_EXPECT_IMAGES)
const compilers = list(
  process.env.OVERLEAF_E2E_COMPILERS,
  'pdflatex,xelatex,lualatex'
)
const reportOnly = list(process.env.OVERLEAF_E2E_REPORT_ONLY)
const requirePreview = process.env.OVERLEAF_E2E_REQUIRE_PREVIEW === '1'

let failures = 0
const pass = m => console.log(`PASS ${m}`)
const warn = m => console.log(`WARN ${m}`)
let soft = false
const fail = m => {
  if (soft) return console.log(`WARN (report-only) ${m}`)
  failures++
  console.log(`FAIL ${m}`)
}
const check = (ok, m) => (ok ? pass(m) : fail(m))

const imp = async p => (await import(`${webRoot}/${p}`)).default
const registration = await imp(
  'app/src/Features/User/UserRegistrationHandler.mjs'
)
const userDeleter = await imp('app/src/Features/User/UserDeleter.mjs')
const ProjectGetter = await imp('app/src/Features/Project/ProjectGetter.mjs')
const ProjectEntityHandler = await imp(
  'app/src/Features/Project/ProjectEntityHandler.mjs'
)

const email = `cep-e2e-${crypto.randomUUID()}@example.invalid`
// Satisfies the default password policy (8-72 chars, allowed charset) and shares no alphabet with the
// hex/uuid email local part, so the "too similar to email" and "contains email" checks cannot trip.
const pwAlphabet = 'GHJKLMNPQRSTUVWXYZ#%&*+=?'
const password = `Zq9!${Array.from(crypto.randomBytes(20), b => pwAlphabet[b % pwAlphabet.length]).join('')}`
let user
let cookie = ''

async function request(path, body, csrf) {
  const headers = { accept: 'application/json' }
  if (cookie) headers.cookie = cookie
  if (body) {
    headers['content-type'] = 'application/json'
    headers['x-csrf-token'] = csrf
  }
  const r = await fetch(base + path, {
    method: body ? 'POST' : 'GET',
    headers,
    body: body ? JSON.stringify(body) : undefined,
    redirect: 'manual',
  })
  const c = r.headers.getSetCookie()
  if (c.length) cookie = c.map(x => x.split(';')[0]).join('; ')
  return r
}
const csrfOf = html =>
  html.match(/<meta name="ol-csrfToken" content="([^"]+)/)?.[1]

let lastCompile = null

async function compileWith(projectId, compiler, csrf) {
  console.log(`--- compiler: ${compiler}`)
  let r = await request(`/project/${projectId}/settings`, { compiler }, csrf)
  check(r.ok, `[${compiler}] settings update (HTTP ${r.status})`)
  const proj = await ProjectGetter.promises.getProject(projectId, {
    compiler: 1,
  })
  check(
    proj.compiler === compiler,
    `[${compiler}] project.compiler persisted = ${proj.compiler}`
  )
  r = await request(`/project/${projectId}/compile`, { compiler }, csrf)
  const data = await r.json().catch(() => ({}))
  check(
    r.ok && data.status === 'success',
    `[${compiler}] compile status=${data.status} (HTTP ${r.status})`
  )
  const files = data.outputFiles || []
  const build = data.buildId || files.find(f => f.build)?.build
  if (r.ok && data.status === 'success' && build)
    lastCompile = {
      buildId: build,
      ...(data.clsiServerId ? { clsiServerId: data.clsiServerId } : {}),
    }
  console.log(`    outputFiles: ${files.map(f => f.path).join(', ')}`)
  const get = async f => await request(new URL(f.url, base).pathname)
  const pdf = files.find(f => f.path === 'output.pdf')
  if (pdf) {
    const res = await get(pdf)
    const bytes = Buffer.from(await res.arrayBuffer())
    check(
      res.ok && bytes.subarray(0, 4).toString() === '%PDF',
      `[${compiler}] output.pdf valid (${bytes.length} bytes)`
    )
    // Same URL the browser uses, through public nginx (build output is served by nginx, not web)
    const q = new URLSearchParams()
    if (data.compileGroup) q.set('compileGroup', data.compileGroup)
    if (data.clsiServerId) q.set('clsiserverid', data.clsiServerId)
    q.set('enable_pdf_caching', 'true')
    const pubUrl = `${publicBase}${new URL(pdf.url, base).pathname}?${q}`
    const pubGet = async (url, range) => {
      const h = cookie ? { cookie } : {}
      if (range) h.range = range
      const rr = await fetch(url, { headers: h, redirect: 'manual' })
      return { rr, buf: Buffer.from(await rr.arrayBuffer()) }
    }
    let p = await pubGet(pubUrl)
    check(
      p.rr.status === 200 &&
        p.buf.subarray(0, 4).toString() === '%PDF' &&
        /pdf/.test(p.rr.headers.get('content-type') || ''),
      `[${compiler}] public output.pdf (HTTP ${p.rr.status}, ${p.rr.headers.get('content-type')}, ${p.buf.length} bytes)`
    )
    p = await pubGet(pubUrl, 'bytes=0-99')
    check(
      p.rr.status === 206 &&
        p.buf.length === 100 &&
        p.buf.subarray(0, 4).toString() === '%PDF',
      `[${compiler}] public output.pdf Range -> HTTP ${p.rr.status} (${p.buf.length} bytes)`
    )
    if (pdf.contentId && pdf.ranges?.length) {
      const chunk = pdf.ranges[0]
      const prefix = pdf.url.slice(0, pdf.url.indexOf('/build/'))
      const cUrl = `${publicBase}${prefix}/content/${pdf.contentId}/${chunk.hash}?${q}`
      p = await pubGet(cUrl)
      check(
        p.rr.status === 200 && p.buf.length > 0,
        `[${compiler}] public content chunk (HTTP ${p.rr.status}, ${p.buf.length} bytes)`
      )
      p = await pubGet(cUrl, 'bytes=0-9')
      check(
        p.rr.status === 206,
        `[${compiler}] public content chunk Range -> HTTP ${p.rr.status}`
      )
    } else
      console.log(
        `    (no contentId/ranges in compile response; content chunk check skipped)`
      )
  } else fail(`[${compiler}] output.pdf missing`)
  const log = files.find(f => f.path === 'output.log')
  if (log) {
    const text = await (await get(log)).text()
    const errs = text.split('\n').filter(l => l.startsWith('!'))
    check(
      errs.length === 0,
      `[${compiler}] output.log has no '!' errors${errs.length ? ': ' + errs.slice(0, 3).join(' | ') : ''}`
    )
    check(
      !/Citation `greenwade93' undefined/.test(text),
      `[${compiler}] no undefined greenwade93 citation`
    )
  } else fail(`[${compiler}] output.log missing`)
  check(
    files.some(f => f.path === 'output.bbl'),
    `[${compiler}] output.bbl present (bibtex ran)`
  )
  if (data.status !== 'success' && data.compile?.error)
    console.log(`    error: ${data.compile.error}`)
}

// ---- streaming live preview (SSE + HTTP), see services/live-preview/VIEWER.md section 2
async function streamingCheck(projectId, csrf, source) {
  const sid = crypto.randomUUID()
  const prefix = `/project/${projectId}/live-preview/${sid}`
  const api = async (method, path, body) => {
    const headers = { accept: 'application/json', cookie }
    if (body !== undefined) {
      headers['content-type'] = 'application/json'
      headers['x-csrf-token'] = csrf
    }
    if (method !== 'GET' && body === undefined) headers['x-csrf-token'] = csrf
    return fetch(base + prefix + path, {
      method,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
    })
  }
  // events through the public nginx (what the browser uses) to prove no buffering
  const ac = new AbortController()
  const events = []
  const sse = await fetch(`${publicBase}${prefix}/events`, {
    headers: { cookie, accept: 'text/event-stream' },
    signal: ac.signal,
  })
  check(
    sse.status === 200 &&
      /text\/event-stream/.test(sse.headers.get('content-type') || ''),
    `SSE opens through public nginx (HTTP ${sse.status}, ${sse.headers.get('content-type')})`
  )
  void (async () => {
    const decoder = new TextDecoder()
    let buf = ''
    try {
      for await (const chunk of sse.body) {
        buf += decoder.decode(chunk, { stream: true })
        for (let i = buf.indexOf('\n\n'); i >= 0; i = buf.indexOf('\n\n')) {
          const block = buf.slice(0, i)
          buf = buf.slice(i + 2)
          const ev = /^event: (.*)$/m.exec(block)?.[1]
          const data = /^data: (.*)$/m.exec(block)?.[1]
          if (ev)
            events.push({
              event: ev,
              data: JSON.parse(data),
              at: performance.now(),
            })
        }
      }
    } catch {}
  })()
  const waitFor = async (pred, label, ms = 8000) => {
    const t = performance.now()
    while (performance.now() - t < ms) {
      const hit = events.find(pred)
      if (hit) return hit
      await new Promise(r => setTimeout(r, 5))
    }
    fail(`timeout waiting for ${label}`)
    return null
  }
  let r
  try {
    let t = performance.now()
    r = await api('PUT', '/files', {})
    const put = await r.json().catch(() => ({}))
    check(
      r.ok && put.root === 'main.tex' && Number.isInteger(put.sequence),
      `PUT /files root=${put.root} sequence=${put.sequence} skipped=${JSON.stringify(put.skipped)} (${Math.round(performance.now() - t)} ms)`
    )
    check(
      Boolean(await waitFor(e => e.event === 'ready', 'ready event')),
      'SSE ready event received'
    )
    const st0 = await waitFor(e => e.event === 'state', 'state event')
    check(Boolean(st0), 'SSE state event received through nginx (not buffered)')
    const pageUrl = (n, rev, w = 1200) => `/page/${n}?rev=${rev}&w=${w}&dark=0`
    t = performance.now()
    r = await api('GET', pageUrl(0, st0.data.revision))
    const bytes = Buffer.from(await r.arrayBuffer())
    const page0Ms = Math.round(performance.now() - t)
    const mime = r.headers.get('content-type')
    check(
      r.ok && /^image\/(svg\+xml|png)$/.test(mime) && bytes.length > 1000,
      `GET page 0 -> ${mime} ${bytes.length} bytes in ${page0Ms} ms`
    )
    check(
      JSON.parse(r.headers.get('x-tp-bounds') || 'null')?.length === 4,
      `X-TP-Bounds header ${r.headers.get('x-tp-bounds')}`
    )
    const done = await waitFor(
      e => e.event === 'state' && e.data.complete,
      'complete page count'
    )
    check(
      done?.data.pageCount === 3,
      `page count discovered via SSE: ${done?.data.pageCount}`
    )
    r = await api('GET', pageUrl(1, done.data.revision))
    check(r.ok, `GET page 1 (HTTP ${r.status})`)
    r = await api('GET', pageUrl(0, done.data.revision + 50))
    check(r.status === 409, `stale rev -> HTTP ${r.status}`)
    // edit -> new state revision
    const lines = source.split('\n')
    const line = lines.findIndex(l => l.includes('Your introduction goes here'))
    const mark = events.length
    // Page 0 is a raster (it holds the frog image), so the unsaved-edit-survival marker goes into a later
    // paragraph on a vector (SVG) page. Unique, letters only (TeX-safe); read back from the page text.
    const markerLine = lines.findIndex(l =>
      l.startsWith('We hope you find Overleaf useful')
    )
    const marker = `StreamMark${crypto
      .randomBytes(6)
      .toString('hex')
      .replace(/[0-9]/g, c => 'ghijklmnop'[c])}`
    t = performance.now()
    r = await api('POST', '/edits', {
      doc: 'main.tex',
      baseSeq: put.sequence,
      edits: [
        { from: [markerLine, 0], to: [markerLine, 0], text: `${marker} ` },
        { from: [line, 0], to: [line, 0], text: 'Streaming edit ' },
      ],
    })
    const ed = await r.json().catch(() => ({}))
    check(
      r.ok && ed.sequence === put.sequence + 1,
      `POST /edits -> ${r.status} sequence ${ed.sequence}`
    )
    const next = await waitFor(
      e =>
        events.indexOf(e) >= mark &&
        e.event === 'state' &&
        e.data.sequence >= ed.sequence,
      'post-edit state',
      2000
    )
    const editToState = next ? Math.round(next.at - t) : null
    check(
      next && editToState < 2000 && next.data.revision !== done.data.revision,
      `edit -> new state revision ${next?.data.revision} in ${editToState} ms`
    )
    t = performance.now()
    r = await api('GET', pageUrl(0, next.data.revision))
    const bytes2 = Buffer.from(await r.arrayBuffer())
    const editToPage = Math.round(performance.now() - t) + editToState
    check(
      r.ok && !bytes2.equals(bytes),
      `page 0 changed after edit (fetch ${Math.round(performance.now() - t)} ms, edit -> page ${editToPage} ms)`
    )
    r = await api('POST', '/edits', {
      doc: 'main.tex',
      baseSeq: put.sequence,
      edits: [],
    })
    check(
      r.status === 409 && (await r.json()).resync === true,
      `edit with old baseSeq -> 409 resync`
    )
    // synctex
    const bounds = JSON.parse(r.headers.get('x-tp-bounds') || '[0,0,612,792]')
    r = await api('GET', pageUrl(0, next.data.revision))
    await r.arrayBuffer()
    r = await api('POST', '/inverse', {
      rev: next.data.revision,
      page: 0,
      x: 130,
      y: 268,
    })
    const inv = await r.json().catch(() => ({}))
    check(
      r.ok && inv.file === 'main.tex' && inv.line >= 1,
      `POST /inverse -> ${JSON.stringify(inv)}`
    )
    r = await api('POST', '/forward', {
      file: 'main.tex',
      line: line + 1,
      column: 0,
    })
    const fwd = await r.json().catch(() => ({}))
    check(
      r.ok && fwd.page === 0 && fwd.rects?.length > 0,
      `POST /forward -> page ${fwd.page} rects ${fwd.rects?.length}`
    )
    // BibTeX: the engine never runs it, so the citation is [?] until the aux files of
    // the project compile (output.bbl/.aux) are fed to it with POST /aux
    const latestRev = () =>
      events.filter(e => e.event === 'state').at(-1).data.revision
    // text of page n at rev, or null when the page is not readable (stale/superseded/unknown)
    const pageText = async (n, rev) => {
      const rr = await api('GET', pageUrl(n, rev))
      const svg = Buffer.from(await rr.arrayBuffer()).toString('utf8')
      if (!rr.ok) {
        console.log(
          `    page ${n} rev ${rev} -> HTTP ${rr.status} ${svg.slice(0, 100)}`
        )
        return null
      }
      // PNG page (has no text layer): the server serves PNG for an image page, a high vectorCost or a theme
      if (!/svg/.test(rr.headers.get('content-type') || ''))
        return { raster: true, text: '' }
      const attr = [...svg.matchAll(/data-text="([^"]*)"/g)]
        .map(m => m[1])
        .join('')
      return {
        raster: false,
        text: (attr || svg.replace(/<[^>]+>/g, '')).replace(/\s+/g, ''),
      }
    }
    // text of the whole document plus the 0-based numbers of the raster (PNG) pages; retries with the
    // latest revision only on unreadable (null) pages (409 stale/superseded, errors). Raster pages are
    // not retried: page 0 is always PNG, and the text of the vector pages is still usable.
    let textChecks = 0 // text checks that actually ran (not skipped)
    const textOf = async (rev, tries = 10) => {
      let result = { text: '', rasterPages: [] }
      for (let i = 0; i < tries; i++) {
        const pages = []
        for (let n = 0; n < 3; n++)
          pages.push(await pageText(n, i === 0 ? rev : latestRev()))
        const rasterPages = pages.flatMap((p, n) => (p?.raster ? [n] : []))
        result = {
          text: pages.map(p => (p && !p.raster ? p.text : '')).join(' '),
          rasterPages,
        }
        if (pages.every(p => p)) return result
        await new Promise(resolve => setTimeout(resolve, 300))
      }
      return result
    }
    // 0-based page holding the 1-based source line, from POST /forward; null when it cannot be determined
    const pageOfLine = async line => {
      if (line < 1) return null
      const fr = await api('POST', '/forward', {
        file: 'main.tex',
        line,
        column: 0,
      })
      const fj = await fr.json().catch(() => ({}))
      return fr.ok && Number.isInteger(fj.page) ? fj.page : null
    }
    // first \cite in the source (1-based line, 0 when there is none)
    const citeLine = lines.findIndex(l => /\\cite\{/.test(l)) + 1
    // a text check is skipped only when the page it reads (page, from pageOfLine) came back as PNG
    const textCheck = (ok, m, res, page) => {
      if (!ok && page != null && res.rasterPages.includes(page))
        return console.log(
          `    SKIP ${m}: page ${page} served as PNG (no text layer)`
        )
      textChecks++
      check(ok, m)
    }
    check(
      Boolean(lastCompile),
      `have a successful project compile (build ${lastCompile?.buildId})`
    )
    if (lastCompile) {
      const before = await textOf(next.data.revision)
      textCheck(
        before.text.includes(marker),
        'streaming edit marker readable from the vector page text before /aux',
        before,
        await pageOfLine(markerLine + 1)
      )
      console.log(
        `    before /aux: citations ${JSON.stringify(before.text.match(/\[(\?|Gre93|1)\]/g))}`
      )
      textCheck(
        /\[\?\]/.test(before.text),
        'before /aux the citation renders as [?] (BibTeX not run by the engine)',
        before,
        await pageOfLine(citeLine)
      )
      r = await api('POST', '/aux', { buildId: 'not a build id' })
      check(
        r.status === 400,
        `POST /aux with a bad build id -> HTTP ${r.status}`
      )
      const auxMark = events.length
      t = performance.now()
      r = await api('POST', '/aux', lastCompile)
      const aux = await r.json().catch(() => ({}))
      check(
        r.ok && aux.restarted === true && aux.files?.includes('bbl'),
        `POST /aux -> ${r.status} ${JSON.stringify(aux)}`
      )
      check(
        Boolean(
          await waitFor(
            e => events.indexOf(e) >= auxMark && e.event === 'ready',
            'ready after aux restart'
          )
        ),
        'SSE invalidated + ready after the aux restart'
      )
      check(
        events.slice(auxMark).some(e => e.event === 'invalidated'),
        'SSE invalidated announced before the restart'
      )
      // only states AFTER the post-restart `ready` belong to the new engine (an old `complete` state
      // would point at a revision the restarted engine no longer knows -> 409 stale)
      const readyEv = events.slice(auxMark).find(e => e.event === 'ready')
      const readyAt = events.indexOf(readyEv)
      await waitFor(
        e =>
          events.indexOf(e) > readyAt && e.event === 'state' && e.data.complete,
        'complete state after aux restart',
        20000
      )
      let text = { text: '', rasterPages: [] }
      for (let i = 0; i < 30; i++) {
        text = await textOf(latestRev())
        if (
          text.text &&
          !/\[\?\]/.test(text.text) &&
          /\[(Gre93|1)\]/.test(text.text)
        )
          break
        await new Promise(res => setTimeout(res, 500))
      }
      console.log(
        `    events after /aux: ${events
          .slice(auxMark)
          .map(e =>
            e.event === 'state'
              ? `state(rev ${e.data.revision} pages ${e.data.pageCount}${e.data.complete ? ' complete' : ''} +${Math.round(e.at - t)}ms)`
              : `${e.event}(+${Math.round(e.at - t)}ms)`
          )
          .join(' ')}`
      )
      console.log(
        `    after /aux: citations ${JSON.stringify(text.text.match(/\[(\?|Gre93|1)\]/g))} (${Math.round(performance.now() - t)} ms)`
      )
      textCheck(
        !/\[\?\]/.test(text.text) && /\[(Gre93|1)\]/.test(text.text),
        'after /aux the citation renders resolved (no [?])',
        text,
        await pageOfLine(citeLine)
      )
      // the unsaved streaming edit (never saved to the project) must still be in the restarted document
      textCheck(
        text.text.includes(marker),
        `unsaved streaming edit survived the aux restart (marker ${marker} found in page text)`,
        text,
        await pageOfLine(markerLine + 1)
      )
      r = await api('POST', '/aux', lastCompile)
      const again = await r.json().catch(() => ({}))
      check(
        r.ok && again.restarted === false,
        `unchanged aux -> no restart (${JSON.stringify(again)})`
      )
      // every text check was skipped (PNG pages): verify the marker is typeset through /forward instead
      if (!textChecks) {
        r = await api('POST', '/forward', {
          file: 'main.tex',
          line: markerLine + 1,
          column: 0,
        })
        const mfwd = await r.json().catch(() => ({}))
        check(
          r.ok && mfwd.rects?.length > 0,
          `marker line typeset: POST /forward -> page ${mfwd.page} rects ${mfwd.rects?.length} (no text layer to read)`
        )
      }
    }
    console.log(
      `    latencies: page0 ${page0Ms} ms, edit->state ${editToState} ms, edit->page ${editToPage} ms`
    )
    // TeX error: break the \documentclass line, expect state.stopped + texError, then restore it
    const classLine = lines.findIndex(l => l.startsWith('\\documentclass'))
    const classText = lines[classLine]
    const latestSeq = () =>
      Math.max(
        ed.sequence,
        ...events
          .filter(e => e.event === 'state')
          .map(e => e.data.sequence ?? 0)
      )
    const replaceClassLine = async text => {
      const res = await api('POST', '/edits', {
        doc: 'main.tex',
        baseSeq: latestSeq(),
        edits: [
          {
            from: [classLine, 0],
            to: [classLine, classText.length],
            text,
          },
        ],
      })
      if (!res.ok) fail(`POST /edits (documentclass) -> HTTP ${res.status}`)
      return res.ok
    }
    const markBreak = events.length
    if (await replaceClassLine('\\documentclass{nonexistent-e2e-class}')) {
      const stopped = await waitFor(
        e =>
          events.indexOf(e) >= markBreak &&
          e.event === 'state' &&
          e.data.stopped === true,
        'state.stopped after TeX error',
        20000
      )
      const texError = String(stopped?.data.texError ?? '')
      check(
        Boolean(stopped) &&
          texError.includes('nonexistent-e2e-class') &&
          texError.includes('not found'),
        'TeX error reaches the client as state.stopped with the log excerpt'
      )
      const markFix = events.length
      if (await replaceClassLine(classText)) {
        const fixed = await waitFor(
          e =>
            events.indexOf(e) >= markFix &&
            e.event === 'state' &&
            !e.data.stopped &&
            e.data.pageCount > 0,
          'state without stopped and pages after the fix',
          20000
        )
        check(
          Boolean(fixed),
          'fixing the error clears stopped and pages return'
        )
      }
    }
  } finally {
    r = await api('POST', '/close', {})
    check(r.status === 204, `close streaming session (HTTP ${r.status})`)
    await new Promise(res => setTimeout(res, 300))
    check(
      events.some(e => e.event === 'closed'),
      'SSE closed event after close'
    )
    ac.abort()
  }
}

try {
  try {
    user = await registration.promises.registerNewUser({
      email,
      password,
      first_name: 'E2E',
      last_name: 'Fixture',
      analyticsId: crypto.randomUUID(),
    })
  } catch (e) {
    throw new Error(
      `registerNewUser failed: ${e.message} ${JSON.stringify(e.info || {})}`
    )
  }
  let r = await request('/login')
  let csrf = csrfOf(await r.text())
  r = await request('/login', { email, password }, csrf)
  check(r.ok, `login (HTTP ${r.status})`)
  if (!r.ok) throw new Error('login failed')
  r = await request('/project')
  csrf = csrfOf(await r.text())
  r = await request(
    '/project/new',
    { projectName: 'E2E example compile', template: 'example' },
    csrf
  )
  check(r.ok, `create project from 'example' template (HTTP ${r.status})`)
  if (!r.ok) throw new Error('create failed')
  const projectId = (await r.json()).project_id
  console.log(`project ${projectId}`)
  r = await request(`/project/${projectId}`)
  csrf = csrfOf(await r.text())

  const proj = await ProjectGetter.promises.getProject(projectId, {
    imageName: 1,
    compiler: 1,
  })
  console.log(`imageName: ${proj.imageName}`)
  if (expectImages.length)
    check(
      expectImages.includes(proj.imageName),
      `imageName '${proj.imageName}' in [${expectImages.join(', ')}]`
    )
  else check(Boolean(proj.imageName), `imageName set (${proj.imageName})`)

  for (const compiler of compilers) {
    soft = reportOnly.includes(compiler)
    await compileWith(projectId, compiler, csrf)
    soft = false
  }

  // Live preview with main.tex source
  const docs = await ProjectEntityHandler.promises.getAllDocs(projectId)
  const main = docs['/main.tex']
  const source = main ? main.lines.join('\n') : null
  check(Boolean(source), 'read main.tex from project')
  const previewSession = crypto.randomUUID()
  let lastSession = previewSession
  let previewOk = false
  try {
    r = await request(
      `/project/${projectId}/live-preview`,
      { source, page: 0, sessionId: previewSession },
      csrf
    )
    const prev = await r.json().catch(() => ({}))
    previewOk = r.ok && Boolean(prev?.png)
    console.log(
      `live-preview: HTTP ${r.status} hasPng ${Boolean(prev?.png)}${previewOk ? '' : ' body=' + JSON.stringify(prev).slice(0, 300)}`
    )
    if (previewOk) pass('live preview of example main.tex')
    else if (requirePreview) fail('live preview of example main.tex')
    else
      warn(
        'live preview of example main.tex failed (set OVERLEAF_E2E_REQUIRE_PREVIEW=1 to fail)'
      )
  } catch (e) {
    if (requirePreview) fail(`live preview threw ${e.message}`)
    else warn(`live preview threw ${e.message}`)
  }
  try {
    if (requirePreview || process.env.OVERLEAF_E2E_STREAMING === '1')
      await streamingCheck(projectId, csrf, source)
  } catch (e) {
    fail(`streaming preview threw ${e.stack || e}`)
  }
  try {
    // Simulate 10 page reloads: each uses a NEW sessionId (the old session is never closed).
    // Without per-project session replacement this exhausts the session cap.
    // The server limits engine starts per user (OVERLEAF_TEXPRESSO_STARTS_PER_MINUTE, default 6),
    // and earlier checks already started sessions, so each attempt must either start or be refused
    // with 429 start-rate-limited (+ Retry-After). Anything else fails.
    // Runs after the streaming check so these starts cannot rate-limit it.
    if (previewOk) {
      const expectUnlimited =
        process.env.OVERLEAF_E2E_EXPECT_UNLIMITED_STARTS === '1'
      const statuses = []
      let limited = 0
      for (let i = 0; i < 10; i++) {
        lastSession = crypto.randomUUID()
        const rr = await request(
          `/project/${projectId}/live-preview`,
          { source, page: 0, sessionId: lastSession },
          csrf
        )
        const body = await rr.json().catch(() => ({}))
        if (rr.ok && body?.png) statuses.push('ok')
        else if (
          rr.status === 429 &&
          body?.code === 'start-rate-limited' &&
          rr.headers.get('retry-after')
        ) {
          limited++
          statuses.push('start-rate-limited')
        } else
          statuses.push(
            `HTTP ${rr.status} ${body?.code || body?.message || ''}`.trim()
          )
      }
      const bad = statuses.filter(x => x !== 'ok' && x !== 'start-rate-limited')
      check(
        bad.length === 0,
        `rapid new sessionIds are started or refused with start-rate-limited${bad.length ? ': ' + bad.join(' | ') : ''}`
      )
      if (expectUnlimited)
        check(
          statuses.every(x => x === 'ok'),
          `OVERLEAF_E2E_EXPECT_UNLIMITED_STARTS=1: all 10 previews succeed (${statuses.join(', ')})`
        )
      else
        check(
          limited > 0,
          `at least one start-rate-limited (429 + Retry-After) in 10 starts (${limited} refused, ${10 - limited} started)`
        )
    }
  } catch (e) {
    if (requirePreview) fail(`rapid starts threw ${e.message}`)
    else warn(`rapid starts threw ${e.message}`)
  }
  // Close the preview session(s) so no engine container is leaked.
  for (const id of new Set([previewSession, lastSession])) {
    r = await request(
      `/project/${projectId}/live-preview/close`,
      { sessionId: id },
      csrf
    )
    if (requirePreview)
      check(r.status === 204, `close live preview session (HTTP ${r.status})`)
    else console.log(`close live preview session: HTTP ${r.status}`)
  }
} catch (e) {
  fail(`exception: ${e.stack || e}`)
} finally {
  if (user) {
    try {
      await userDeleter.promises.deleteUser(user._id, {
        ipAddress: '127.0.0.1',
        skipEmail: true,
      })
      await userDeleter.promises.expireDeletedUser(user._id)
      console.log('cleanup: disposable user deleted')
    } catch (e) {
      console.log(`cleanup FAILED: ${e}`)
      failures++
    }
  }
  console.log(failures ? `RESULT: FAIL (${failures} failures)` : 'RESULT: PASS')
  process.exit(failures ? 1 : 0)
}
