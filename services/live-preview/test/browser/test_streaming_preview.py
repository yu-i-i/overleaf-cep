#!/usr/bin/env python3
"""Real-browser test of the streaming TeXpresso live preview.

See README.md in this directory. Creates a disposable user inside the web
container (podman exec), drives headless Chromium through Overleaf at
OVERLEAF_URL, and always deletes the user afterwards.
"""
import json, os, re, shutil, subprocess, sys, time
from pathlib import Path
from playwright.sync_api import sync_playwright, TimeoutError as PWTimeout

HERE = Path(__file__).resolve().parent
BASE = os.environ.get("OVERLEAF_URL", "http://127.0.0.1:8080")
CONTAINER = os.environ.get("OVERLEAF_WEB_CONTAINER", "cep-preview-web")
SHOTS = Path(os.environ.get("SHOT_DIR", "/tmp/cep-browser-shots"))
IMAGE = "localhost/overleaf-texpresso:latest"
# Container CLI (podman locally by default; docker for a remote host) and optional ssh host
CLI = os.environ.get("CONTAINER_CLI", "podman")
SSH = os.environ.get("CONTAINER_SSH")
# Multiply the engine-startup waits on a slow or loaded host (e.g. TIMEOUT_SCALE=3)
TS = float(os.environ.get("TIMEOUT_SCALE", "1"))
SHOTS.mkdir(parents=True, exist_ok=True)

results = []  # (name, status, detail)
def record(name, status, detail=""):
    results.append((name, status, detail))
    print(f"{status:5} {name}  {detail}", flush=True)
def check(name, ok, detail=""):
    if ok: record(name, "PASS", detail)
    else: record(name, "FAIL", detail)
    return ok

def sh(*args, **kw):
    return subprocess.run(args, capture_output=True, text=True, **kw)

def cli(*args, stdin=None):
    """Run the container CLI locally or over ssh (CONTAINER_SSH)."""
    if SSH:
        import shlex
        return sh("ssh", SSH, "bash -lc " + shlex.quote(" ".join(shlex.quote(a) for a in (CLI, *args))), input=stdin)
    return sh(CLI, *args, input=stdin)

def engine_count():
    out = cli("ps", "--filter", f"ancestor={IMAGE}", "-q").stdout
    return len([l for l in out.splitlines() if l.strip()])

def in_container(script, *argv):
    dest = f"/tmp/{script}"
    cli("exec", "-i", CONTAINER, "tee", dest, stdin=(HERE / script).read_text())
    return cli("exec", "-w", "/overleaf/services/web", CONTAINER, "node", dest, *argv)

def create_user():
    r = in_container("create-user.mjs")
    for line in reversed(r.stdout.splitlines()):
        if line.startswith("{"):
            return json.loads(line)
    raise RuntimeError("user creation failed: " + r.stdout[-300:] + r.stderr[-300:])

def delete_user(email):
    r = in_container("delete-user.mjs", email)
    return "deleted" in r.stdout or "no such user" in r.stdout

def shot(page, name):
    p = SHOTS / f"{name}.png"
    page.screenshot(path=str(p))
    return str(p)

def main():
    before = engine_count()
    print(f"engine containers before: {before}")
    user = create_user()
    console_errors, failed_reqs, api_log = [], [], []
    try:
        run(user, console_errors, failed_reqs, api_log)
    except BaseException:
        import traceback; traceback.print_exc(); record('test crashed', 'FAIL', 'see traceback')
    finally:
        ok = delete_user(user["email"])
        check("cleanup: disposable user deleted", ok)
        deadline = time.time() + 15
        while time.time() < deadline and engine_count() > before:
            time.sleep(1)
        n = engine_count()
        # other agents/users may run engines concurrently, so this is advisory (WARN) rather than FAIL
        if n <= before: record("cleanup: engine containers back to baseline", "PASS", f"before={before} after={n}")
        else: record("cleanup: engine containers back to baseline", "WARN", f"before={before} after={n} (concurrent sessions by others possible)")
        print("\n--- console errors (%d)" % len(console_errors))
        for e in console_errors[:30]: print("  ", e[:300])
        print("--- failed/4xx/5xx network requests (%d)" % len(failed_reqs))
        for e in failed_reqs[:30]: print("  ", e[:300])
        print("--- live-preview API calls (%d)" % len(api_log))
        skip = [e for e in api_log if "/edits" in e or "-> 409" in e]
        for e in [e for e in api_log if e not in skip][-30:]: print("  ", e)
        print(f"   (+ {sum('/edits' in e for e in api_log)} edit POSTs, {sum('-> 409' in e for e in api_log)} page 409s omitted)")
        print(f"--- screenshots in {SHOTS}")
        bad = [r for r in results if r[1] == "FAIL"]
        print(f"\nRESULT: {'FAIL' if bad else 'PASS'} ({len(bad)} failures)")
        sys.exit(1 if bad else 0)

def run(user, console_errors, failed_reqs, api_log):
    with sync_playwright() as p:
        exe = os.environ.get("CHROMIUM") or shutil.which("chromium")
        kw = {"executable_path": exe} if exe else {}
        browser = p.chromium.launch(headless=True, args=["--no-sandbox"], **kw)
        ctx = browser.new_context(viewport={"width": 1700, "height": 1000}, bypass_csp=True)
        # trace every SSE event the client receives (name, key state fields, ms since load)
        ctx.add_init_script("""(() => { const t0 = performance.now(); window.__sseT0 = t0; window.__sse = []; window.__esCount = 0; const O = window.EventSource;
          window.EventSource = function (url, o) { window.__esCount++; const es = new O(url, o);
            for (const n of ['ready', 'state', 'invalidated', 'closed', 'error']) es.addEventListener(n, e => { let d = {}; try { d = JSON.parse(e.data || '{}') } catch {}
              window.__sse.push(n === 'state' ? `state(r${d.revision} pages=${d.pageCount}${d.complete ? ' complete' : ''} @${Math.round(performance.now() - t0)})` : `${n}(@${Math.round(performance.now() - t0)})`) });
            return es }; window.EventSource.prototype = O.prototype; })()""")
        page = ctx.new_page()
        t0 = time.time()
        lp = []  # (t, method, url, status)
        inv_bodies = []  # parsed 200 /inverse answers
        p0log = []  # page-0 responses: (t, rev, have?, status, X-TP-Revision, etag, unchanged)
        page.on("console", lambda m: console_errors.append(f"[{m.type}] {m.text}") if m.type == "error" else None)
        page.on("pageerror", lambda e: console_errors.append(f"[pageerror] {e}"))
        page.on("requestfailed", lambda r: failed_reqs.append(f"FAILED {r.method} {r.url} {r.failure}"))
        def on_resp(r):
            if r.status >= 400 and "/socket.io" not in r.url:
                failed_reqs.append(f"HTTP {r.status} {r.request.method} {r.url}")
            if "/live-preview/page/" in r.url or re.search(r"/live-preview/[^/]+/page/", r.url):
                try:
                    m = re.search(r"/page/(\d+)\?rev=(\d+)", r.url)
                    ext = "svg" if "svg" in (r.headers.get("content-type") or "") else "bin"
                    (SHOTS / f"resp-page{m.group(1)}-rev{m.group(2)}-{len(lp)}.{ext}").write_bytes(r.body())
                except Exception: pass
            if re.search(r"/live-preview/[^/]+/page/0\?", r.url) or "/live-preview/page/0?" in r.url:
                h = r.headers
                p0log.append((time.time(), re.search(r"rev=(\d+)", r.url).group(1), "have" if "have=" in r.url else "-", r.status,
                              h.get("x-tp-revision"), (h.get("x-tp-etag") or "")[:6], "unchanged" if h.get("x-tp-unchanged") == "1" else ""))
            if r.url.endswith("/inverse") and r.status == 200:
                try: inv_bodies.append(json.loads(r.text()))
                except Exception: pass
            if "/live-preview/" in r.url:
                lp.append((time.time(), r.request.method, r.url, r.status))
                api_log.append(f"{r.request.method} {re.sub(r'.*/live-preview/', '', r.url)[:90]} -> {r.status}")
        page.on("response", on_resp)
        page.on("request", lambda r: lp.append((time.time(), r.method + "_REQ", r.url, 0)) if "/live-preview/" in r.url else None)

        # 1. login, project, xelatex
        page.goto(BASE + "/login")
        page.fill("input[name=email]", user["email"]); page.fill("input[name=password]", user["password"])
        page.click("button[type=submit]")
        page.wait_for_url("**/project", timeout=20000)
        csrf = page.locator("meta[name=ol-csrfToken]").get_attribute("content")
        pid = page.evaluate("""async c => (await (await fetch('/project/new',{method:'POST',headers:{'content-type':'application/json','x-csrf-token':c},body:JSON.stringify({projectName:'browser streaming',template:'example'})})).json()).project_id""", csrf)
        st = page.evaluate("""async ([c,id]) => (await fetch('/project/'+id+'/settings',{method:'POST',headers:{'content-type':'application/json','x-csrf-token':c},body:JSON.stringify({compiler:'xelatex'})})).status""", [csrf, pid])
        check("1 login + example project + xelatex", bool(pid) and st in (200, 204), f"project={pid} settings HTTP {st}")
        page.goto(f"{BASE}/project/{pid}")
        page.wait_for_selector(".cm-content", timeout=30000)
        page.wait_for_selector("text=Recompile", timeout=30000)

        toggle = page.get_by_label("Toggle compile options menu")
        live_btn = page.get_by_role("button", name="Live preview", exact=True)
        # Recompile dropdown: only the Follow cursor / Restart preview items are used from it (they exist while preview is on)
        def open_menu():
            toggle.click(); page.locator(".dropdown-menu .dropdown-item", has_text="Restart preview").wait_for(timeout=5000)
        def switch_state():
            return live_btn.get_attribute("aria-pressed") == "true"
        def click_switch():
            live_btn.click()
        imgs = page.locator("[data-testid=texpress-preview] [data-testid^=texpresso-page-] img")

        # pane geometry helper: where content starts relative to the PDF top bar
        def geom(sel):
            return page.evaluate("""sel => {
              const bar = document.querySelector('#toolbar-pdf-controls').closest('.toolbar');
              const r = e => e && e.getBoundingClientRect();
              const bb = r(bar).bottom, pv = r(document.querySelector('.pdf-viewer')), el = document.querySelector(sel);
              const er = r(el);
              const hit = document.elementFromPoint(er.left + er.width / 2, er.top + 2);
              return {barBottom: bb, pdfViewerTop: pv.top, scrollTop: er.top, hitInside: !!hit && el.contains(hit)};
            }""", sel)

        # 2. enable
        t = time.time()
        click_switch()
        try:
            page.wait_for_selector("[data-testid=texpress-preview]", timeout=int(15000*TS))
            page.wait_for_function("document.querySelectorAll('[data-testid=texpress-preview] [data-testid^=texpresso-page-] img').length>=2", timeout=int(15000*TS))
            # the engine reports 1, 2, 3... pages before `complete`: wait for the settled page count
            page.wait_for_function("document.querySelectorAll('[data-testid^=texpresso-page-]:not([data-testid=texpresso-page-list])').length>=3", timeout=int(15000*TS))
            n = imgs.count(); ok = True
        except PWTimeout:
            n = imgs.count(); ok = False
        # pages are lazy (visible +- 1 viewport): scroll to the bottom to load the rest
        lst0 = page.locator("[data-testid=texpresso-page-list]")
        npages = page.locator("[data-testid^=texpresso-page-]:not([data-testid=texpresso-page-list])").count()
        lst0.evaluate("e=>e.scrollTop=e.scrollHeight"); page.wait_for_timeout(2500)
        n_all = imgs.count(); lst0.evaluate("e=>e.scrollTop=0"); page.wait_for_timeout(800)
        print("   SSE trace:", page.evaluate("window.__sse.join(' ')"))
        if os.environ.get("DIAG_SLOTS"):
            for _ in range(6):
                print("   slot HTML:", [x[:160] for x in page.locator("[data-testid^=texpresso-page-]:not([data-testid=texpresso-page-list])").evaluate_all("els=>els.map(e=>e.innerText+\"/\"+e.getBoundingClientRect().top+\"/\"+e.getBoundingClientRect().height)")]); print("   slots/imgs now:", page.locator("[data-testid^=texpresso-page-]:not([data-testid=texpresso-page-list])").count(), imgs.count(), "preview count text:", page.locator("[data-testid=texpress-preview]").inner_text()[:80].replace("\n"," | ")); page.wait_for_timeout(1000)
        if os.environ.get("DIAG_PDF"):
            print("   output.pdf pages:", page.evaluate("""async ([c,id]) => { const r = await (await fetch('/project/'+id+'/compile',{method:'POST',headers:{'content-type':'application/json','x-csrf-token':c},body:'{}'})).json();
              const f = (r.outputFiles||[]).find(x=>x.path==='output.pdf'); const b = new TextDecoder('latin1').decode(await (await fetch(f.url)).arrayBuffer());
              return [(b.match(/\\/Type\\s*\\/Page[^s]/g)||[]).length, (b.match(/\\/Count (\\d+)/)||[])[1]] }""", [csrf, pid]))
        check("2 enable switch -> >=3 page images (lazy-loaded)", ok and n_all >= 3 and npages >= 3, f"{n} images after {time.time()-t:.1f}s, {n_all}/{npages} after scrolling to bottom")
        page.wait_for_timeout(1500)
        shot(page, "02-preview-on")
        srcs = imgs.evaluate_all("els=>els.map(e=>e.src.slice(0,20))")
        print("   img src prefixes:", srcs)
        top = page.locator("#toolbar-pdf-controls")
        top.locator(".pdfjs-zoom-controls").wait_for(timeout=10000)
        print("   top bar buttons:", top.locator("button").evaluate_all("b=>b.map(x=>x.getAttribute('aria-label'))"))
        check("2b regular controls toolbar in the top bar, no inner toolbar",
              top.locator(".pdfjs-page-number-input input").count() == 1 and top.locator("#pdf-zoom-dropdown").count() == 1
              and page.locator("[data-testid=texpress-preview] nav").count() == 0 and page.locator("[data-testid=texpress-preview] .pdfjs-viewer-controls").count() == 0,
              f"page input={top.locator('.pdfjs-page-number-input input').input_value()} zoom={top.locator('#pdf-zoom-dropdown').inner_text()}")
        recompile_btn = page.get_by_role("button", name=re.compile("^Recompile$"))
        # The project's automatic first compile (stock xelatex in the web container, 12-16 s on a cold host) is still
        # running here on a slow host: the button then reads "Compiling…" and, when that compile ends, the preview is
        # handed the new .aux/.bbl and re-creates its session, which would hit the edit measurements below mid-typing.
        # Wait for the compile and for that session turnover to finish before checking the label or editing.
        try: recompile_btn.wait_for(timeout=int(60000*TS))
        except PWTimeout: pass
        quiet_until = time.time() + 30 * TS
        while time.time() < quiet_until and not (lp and time.time() - lp[-1][0] > 3): page.wait_for_timeout(250)
        page.wait_for_function("document.querySelectorAll('[data-testid=texpress-preview] [data-testid^=texpresso-page-] img').length>=2", timeout=int(15000*TS))
        check("2c primary button is the stock 'Recompile' while live preview is on (no 'Refresh preview')",
              recompile_btn.count() == 1 and page.get_by_role("button", name="Refresh preview").count() == 0)
        sw_on = switch_state()
        open_menu()
        menu_text = page.locator(".dropdown-menu").filter(has_text="Restart preview").first.inner_text()
        page.keyboard.press("Escape")
        check("2c2 live preview toolbar button pressed (on); Recompile dropdown has 'Live preview' header, Follow cursor and Restart preview",
              sw_on and "Live preview" in menu_text and "Follow cursor" in menu_text and "Restart preview" in menu_text,
              f"aria-pressed on={sw_on} menu={[x.strip()[:30] for x in menu_text.splitlines() if x.strip()]}")
        g = geom("[data-testid=texpresso-page-list]")
        check("2d page list starts directly under the top bar (no extra band)",
              abs(g["scrollTop"] - g["barBottom"]) <= 2 and abs(g["pdfViewerTop"] - g["barBottom"]) <= 2 and g["hitInside"], str(g))

        # 4. frog page: per-image non-white fraction
        stats = page.evaluate("""async () => {
          const out = [];
          for (const el of document.querySelectorAll('[data-testid^=texpresso-page-] img')) {
            await el.decode().catch(()=>{}); if(!el.naturalWidth){out.push({broken:true,src:el.src.slice(0,40),colorful:0});continue;}
            const c = document.createElement('canvas'); c.width = el.naturalWidth||el.width; c.height = el.naturalHeight||el.height;
            const g = c.getContext('2d'); g.drawImage(el,0,0,c.width,c.height);
            const d = g.getImageData(0,0,c.width,c.height).data; let nw=0;
            for (let i=0;i<d.length;i+=4*7) if (d[i+3]>10 && (d[i]<240||d[i+1]<240||d[i+2]<240)) nw++;
            // colorful pixels (frog is green)
            let col=0; for (let i=0;i<d.length;i+=4*7) if (d[i+3]>10 && Math.abs(d[i]-d[i+1])>40) col++;
            const rx=Math.floor(c.width*.42), rw=Math.floor(c.width*.16), ry=Math.floor(c.height*.77), rh=Math.floor(c.height*.11);
            const rd=g.getImageData(rx,ry,rw,rh).data; let rn=0; for(let i=0;i<rd.length;i+=4) if(rd[i+3]>10&&(rd[i]<225||rd[i+1]<225||rd[i+2]<225)) rn++;
            out.push({w:c.width,h:c.height,frogRegion:rn/(rw*rh),nonwhite:nw*7/(c.width*c.height),colorful:col*7/(c.width*c.height)});
          } return out; }""")
        print("   page stats:", stats)
        page.locator("[data-testid=texpresso-page-0]").scroll_into_view_if_needed()
        for i in range(min(3, len(stats))):
            el = page.locator(f"[data-testid=texpresso-page-{i}]"); el.scroll_into_view_if_needed(); page.wait_for_timeout(600)
            el.screenshot(path=str(SHOTS / f"04-page-{i}.png"))
        broken = [i for i, s in enumerate(stats) if s.get("broken")]
        check("4a no broken <img> elements", not broken, f"broken={broken}")
        frog = [i for i, s in enumerate(stats) if s.get("frogRegion", 0) > 0.6]
        check("4 frog figure area is not blank", bool(frog), f"pages with filled figure region={frog} regions={[round(s.get('frogRegion',0),2) for s in stats]}")

        # 3. edit latency
        page.evaluate("document.querySelector('[data-testid=texpresso-page-list]').scrollTop=0")
        # poll the page-0 <img> src from the page (robust against React re-mounting the element)
        page.evaluate("""() => { window.__srcLog=[]; let last=null;
          setInterval(()=>{ const i=document.querySelector('[data-testid=texpresso-page-0] img'); const src=i&&i.src;
            if(src!==last){ last=src; window.__srcLog.push([performance.timeOrigin+performance.now(), src]); } }, 10); }""")
        # Pixel fingerprint of the displayed page-0 image, and of a fresh server render of it (same URL without `have`).
        # An image that is already up to date is (correctly) not replaced, so "the <img> src changed after the last
        # keystroke" is not a valid criterion: the last keystroke may not change the page (typing over an auto-closed
        # brace). What matters is that the displayed image equals the current render and differs from the pre-edit one.
        page.evaluate("""() => { const f = window.fetch; window.__lastP0 = null;
          window.fetch = function (u) { const s = typeof u === 'string' ? u : u.url; if (/\\/page\\/0\\?/.test(s)) window.__lastP0 = s; return f.apply(this, arguments) };
          window.__fp = async src => { const im = new Image(); im.src = src; await im.decode(); const c = document.createElement('canvas'); c.width = im.naturalWidth; c.height = im.naturalHeight;
            const g = c.getContext('2d'); g.drawImage(im, 0, 0); const d = g.getImageData(0, 0, c.width, c.height).data; let h = 0;
            for (let i = 0; i < d.length; i += 4) h = (h * 31 + d[i] + d[i + 1] * 3 + d[i + 2] * 7) | 0; return c.width + 'x' + c.height + ':' + h };
          window.__shownFp = () => window.__fp(document.querySelector('[data-testid=texpresso-page-0] img').src);
          window.__freshFp = async () => { if (!window.__lastP0) return null; const r = await fetch(window.__lastP0.replace(/&have=[^&]*/, '')); if (!r.ok) return 'http-' + r.status; return window.__fp(URL.createObjectURL(await r.blob())) } }""")
        content = page.locator(".cm-content")
        content.click(); page.keyboard.press("Control+Home")
        for _ in range(80):
            if "\\begin{document}" in page.locator(".cm-activeLine").first.inner_text(): break
            page.keyboard.press("ArrowDown")
        else:
            check("3 locate \\begin{document}", False)
        page.keyboard.press("End"); page.keyboard.press("Enter")
        shot(page, "03-before-edit")
        fp_before = page.evaluate("window.__shownFp()")
        page.wait_for_timeout(300)
        mark = time.time()
        sse_n = page.evaluate("window.__sse.length")
        page.keyboard.type("\\section{Browser streaming check}", delay=25)
        t_last = page.evaluate("performance.timeOrigin+performance.now()")
        # wait until page 0 has been quiet for 1.5s, then measure first and last src change after the last keystroke
        t_deadline = time.time() + 12; lat = settle = None
        while time.time() < t_deadline:
            log = page.evaluate("window.__srcLog")
            late = [e for e in log if e[0] > t_last]
            now = page.evaluate("performance.timeOrigin+performance.now()")
            if late and now - late[-1][0] > 1500:
                lat = (late[0][0] - t_last) / 1000; settle = (late[-1][0] - t_last) / 1000; break
            page.wait_for_timeout(50)
        print("   SSE during edit (typing ended at @%d ms):" % page.evaluate("t => Math.round(t - performance.timeOrigin - window.__sseT0)", t_last), page.evaluate("n => window.__sse.slice(n).filter(x => !x.startsWith('invalidated')).slice(-14).join(' ')", sse_n))
        edits = [x for x in lp if x[1] == "POST" and x[2].endswith("/edits")]
        fp_shown = page.evaluate("window.__shownFp()"); fp_fresh = page.evaluate("window.__freshFp()")
        print("   page-0 responses around the edit (ms rel. to last keystroke):", [(int(e[0] * 1000 - t_last), *e[1:]) for e in p0log if e[0] * 1000 > t_last - 400])
        check("3a typing is streamed to the engine (POST /edits sent, page-0 re-render fetched)", len(edits) > 0 and fp_fresh is not None,
              f"/edits POSTs={len(edits)}, page-0 fetches seen after patch={'yes' if fp_fresh is not None else 'none'}")
        # converged = shown image is the current render, it shows the edit, and any image change after the last keystroke came < 2s later
        check("3 edit -> page 1 shows the edit, converged to the current render < 2s",
              fp_shown == fp_fresh and fp_shown != fp_before and (settle is None or settle < 2),
              f"shown==fresh:{fp_shown == fp_fresh} edited:{fp_shown != fp_before}; first change {lat}s, last change {settle}s after last keystroke (None = image was already final); /edits POSTs={len(edits)} statuses={sorted({e[3] for e in edits})}")
        # 3b: single keystroke -> page-0 update latency (idle engine)
        fp_pre = page.evaluate("window.__shownFp()")
        t_key = page.evaluate("performance.timeOrigin+performance.now()")
        n_p0 = len(p0log)
        page.keyboard.press("x")
        t_dead = time.time() + 6; one = None
        while time.time() < t_dead:
            late = [e for e in page.evaluate("window.__srcLog") if e[0] > t_key]
            if late: one = (late[0][0] - t_key) / 1000; break
            page.wait_for_timeout(10)
        if one is None: print("   3b page-0 responses:", [(int(e[0] * 1000 - t_key), *e[1:]) for e in p0log[n_p0:]], "SSE:", page.evaluate("window.__sse.slice(-8).join(' ')"))
        check("3b single keystroke -> page 1 image change < 2s", one is not None and one < 2, f"{None if one is None else round(one,3)}s (includes ~1 CDP round trip)")
        page.keyboard.press("Backspace"); page.wait_for_timeout(500)
        page.wait_for_timeout(800)
        shot(page, "03-after-edit")
        page.wait_for_timeout(3000)
        shot(page, "03-after-edit-settled")
        page.locator("[data-testid=texpresso-page-0]").screenshot(path=str(SHOTS / "03-after-edit-page0.png"))
        src_changes_during_typing = len([e for e in page.evaluate("window.__srcLog") if e[0] < t_last])
        print(f"   page-0 src changes while typing: {src_changes_during_typing}")

        # PDF -> code helpers. The caret rests first so that edit prewarming (preview-prepare, which rewinds the
        # engine and its SyncTeX data) has run or is running when the double click arrives.
        def active_line():
            # no auto-wait: while an inverse jump swaps the editor to another file the active line is briefly gone
            return page.evaluate("document.querySelector('.cm-activeLine')?.innerText ?? ''")
        def pdf_to_code(pg, fys, fx=0.4, rest_ms=700, after=lambda: None):
            content.click(); page.keyboard.press("Control+End")
            for _ in range(3): page.keyboard.press("ArrowUp")
            page.wait_for_timeout(rest_ms)   # > the 200 ms caret-rest delay of the prewarm
            before = active_line()
            el = page.locator(f"[data-testid=texpresso-page-{pg}]"); el.scroll_into_view_if_needed(); page.wait_for_timeout(1500)
            n0 = len(api_log)
            for fy in fys:
                el.scroll_into_view_if_needed(); b = el.bounding_box()
                page.mouse.dblclick(b["x"] + b["width"] * fx, b["y"] + b["height"] * fy)
                for _ in range(40):
                    page.wait_for_timeout(100)
                    cur = active_line()
                    if cur and cur != before: break
                if cur and cur != before:
                    return fy, cur, [e for e in api_log[n0:] if "/inverse" in e]
            return None, active_line(), [e for e in api_log[n0:] if "/inverse" in e]
        def inverse_line(pg, fys):
            n = len(inv_bodies); fy, cur, inv = pdf_to_code(pg, fys)
            return (inv_bodies[-1] if len(inv_bodies) > n else None), fy, inv

        # 5a. inverse sync via double click
        page.keyboard.press("Control+Home")
        line_before = page.locator(".cm-activeLine").first.inner_text()
        pg0 = page.locator("[data-testid=texpresso-page-0]"); pg0.scroll_into_view_if_needed()
        box = pg0.bounding_box()
        moved = None
        for fy in (0.30, 0.34, 0.26, 0.42, 0.5):
            page.mouse.dblclick(box["x"] + box["width"] * 0.5, box["y"] + box["height"] * fy)
            page.wait_for_timeout(1200)
            cur = page.locator(".cm-activeLine").first.inner_text()
            if cur != line_before: moved = (fy, cur); break
        check("5a double-click page 1 -> editor jumps", moved is not None, f"before={line_before[:40]!r} after={(moved[1][:60] if moved else None)!r}")
        shot(page, "05a-inverse-sync")

        # 5a2. inverse sync on every page and on raster pages, with the caret at rest (prewarm outstanding/finished)
        for pg, fys in ((0, (0.55, 0.5, 0.45, 0.6, 0.65, 0.4)), (1, (0.2, 0.3, 0.4, 0.5, 0.1)), (2, (0.2, 0.3, 0.1, 0.4))):
            fy, cur, inv = pdf_to_code(pg, fys)
            check(f"5a2 double-click page {pg + 1} text with the caret at rest -> editor jumps", fy is not None,
                  f"fy={fy} line={cur[:50]!r} /inverse={inv[-3:]}")
        page.wait_for_timeout(300)

        # 5b. forward sync with cursor at end of doc
        content.click(); page.keyboard.press("Control+End")
        for _ in range(3): page.keyboard.press("ArrowUp")
        lst = page.locator("[data-testid=texpresso-page-list]")
        lst.evaluate("e=>e.scrollTop=0"); page.wait_for_timeout(300)
        top0 = lst.evaluate("e=>e.scrollTop")
        fwd_btn = page.get_by_label(re.compile(r"^Go to code location in PDF"))
        check("5b0 editor 'Go to code location in PDF' arrow is available", fwd_btn.count() == 1)
        fwd_btn.first.click()
        try:
            page.wait_for_selector(".texpresso-highlight", timeout=5000); hl = True
        except PWTimeout: hl = False
        page.wait_for_timeout(600)
        top1 = lst.evaluate("e=>e.scrollTop")
        # (cursor following may already have scrolled there before the click: only require the final position)
        check("5b go to code location in PDF -> highlight + scroll", hl and top1 > 0, f"highlight={hl} scrollTop {top0}->{top1}")
        shot(page, "05b-forward-sync")
        # 6. zoom with the top bar controls
        top = page.locator("#toolbar-pdf-controls")
        w = lambda: page.locator("[data-testid=texpresso-page-0]").bounding_box()["width"]
        def fit(kind="Fit to width"):
            top.locator("#pdf-zoom-dropdown").click(); page.get_by_role("menuitem", name=kind).click(); page.wait_for_timeout(500)
        fit(); w0 = w()
        top.get_by_role("button", name="Zoom in").click(); page.wait_for_timeout(400); w1 = w()
        top.get_by_role("button", name="Zoom out").click(); top.get_by_role("button", name="Zoom out").click(); page.wait_for_timeout(400); w2 = w()
        fit(); w3 = w()
        fit("Fit to height"); h_fit = page.locator("[data-testid=texpresso-page-0]").bounding_box()["height"]; lh = page.locator("[data-testid=texpresso-page-list]").bounding_box()["height"]
        check("6 top bar zoom in/out/fit-width/fit-height change page size", w1 > w0 and w2 < w0 and abs(w3 - w0) < 3 and h_fit <= lh,
              f"fit={w0:.0f} in={w1:.0f} out2={w2:.0f} fit-again={w3:.0f}; fit-height page h={h_fit:.0f} <= pane {lh:.0f}")
        # page number control scrolls the list
        fit()
        top.locator(".pdfjs-page-number-input input").fill("2"); top.locator(".pdfjs-page-number-input input").press("Enter"); page.wait_for_timeout(500)
        st = page.locator("[data-testid=texpresso-page-list]").evaluate("e=>e.scrollTop")
        check("6b page number input scrolls to the page", st > 300, f"scrollTop={st}")
        shot(page, "06-zoomed")
        page.locator("[data-testid=texpresso-page-list]").evaluate("e=>e.scrollTop=0")

        # 6c/6d browser-zoom capture (like the regular viewer)
        lst = page.locator("[data-testid=texpresso-page-list]")
        vv = lambda: page.evaluate("[window.visualViewport.scale, window.devicePixelRatio, window.innerWidth]")
        vv0 = vv(); fit(); wa = w()
        box = lst.bounding_box(); page.mouse.move(box["x"] + box["width"] / 2, box["y"] + box["height"] / 2)
        pg_reqs = []
        on_req = lambda r: pg_reqs.append(r.url) if "/page/" in r.url else None
        page.on("request", on_req)
        page.keyboard.down("Control")
        for _ in range(10):
            page.mouse.wheel(0, -2); page.wait_for_timeout(20)
        page.keyboard.up("Control"); burst_reqs = len(pg_reqs)
        page.wait_for_timeout(900)
        wb = w(); vv1 = vv()
        settled_reqs = len(pg_reqs)
        page.remove_listener("request", on_req)
        check("6c ctrl+wheel zooms the preview, not the page", wa * 1.5 < wb < wa * 6 and vv1 == vv0, f"page width {wa:.0f}->{wb:.0f}; visualViewport.scale/dpr/innerWidth {vv0}->{vv1}")
        check("6c2 /page requests are coalesced during the gesture", burst_reqs <= 3 and settled_reqs <= 12, f"during burst={burst_reqs}, total after settle={settled_reqs} (10 wheel events)")
        lst.click(position={"x": 5, "y": 5}); wc = w()
        page.keyboard.press("Control+="); page.wait_for_timeout(400); wd = w()
        vv2 = vv()
        page.keyboard.press("Control+-"); page.keyboard.press("Control+-"); page.wait_for_timeout(400); we = w()
        page.keyboard.press("Control+0"); page.wait_for_timeout(500); wf = w()
        check("6d ctrl+= / ctrl+- / ctrl+0 with focus in the preview", wd > wc * 1.1 and we < wd and abs(wf - wa) < 3 and vv2 == vv0, f"widths {wc:.0f} -> = {wd:.0f} -> -- {we:.0f} -> 0 {wf:.0f}; visualViewport {vv2}")

        # 6e. follow cursor: move the editor cursor to the end of the document (later page). The very last line
        # (after \\end{document}) has no PDF position, so stop three lines above it.
        def to_end():
            page.keyboard.press("Control+End")
            for _ in range(3): page.keyboard.press("ArrowUp")
        lst.evaluate("e=>e.scrollTop=0"); page.wait_for_timeout(1700)
        content.click(); page.keyboard.press("Control+Home"); page.wait_for_timeout(300); lst.evaluate("e=>e.scrollTop=0"); page.wait_for_timeout(300)
        to_end(); t_f = time.time(); moved_ms = None
        while time.time() - t_f < 4:
            if lst.evaluate("e=>e.scrollTop") > 200: moved_ms = (time.time() - t_f) * 1000; break
            page.wait_for_timeout(25)
        check("6e follow cursor: cursor to end of document -> preview scrolls there", moved_ms is not None and moved_ms < 1500, f"scrolled after {None if moved_ms is None else round(moved_ms)} ms, scrollTop={lst.evaluate('e=>e.scrollTop')}")
        # user scroll suspends following
        lst.evaluate("e=>e.scrollTop=0"); page.wait_for_timeout(1700)
        page.mouse.move(box["x"] + box["width"] / 2, box["y"] + 100); page.mouse.wheel(0, 40); page.wait_for_timeout(100)
        before_s = lst.evaluate("e=>e.scrollTop")
        content.click(); page.keyboard.press("Control+Home"); page.wait_for_timeout(50); to_end(); page.wait_for_timeout(500)
        # (the editor click above is not a preview interaction: wheel at 0.1s earlier is within the 1.5 s suspension)
        check("6f following is suspended right after the user scrolled the preview", abs(lst.evaluate("e=>e.scrollTop") - before_s) < 5, f"scrollTop {before_s} -> {lst.evaluate('e=>e.scrollTop')}")
        # toggle off
        toggle.click(); page.locator(".dropdown-menu .dropdown-item", has_text="Follow cursor").click(); page.keyboard.press("Escape")
        flag = page.evaluate("Object.entries(localStorage).filter(([k]) => k.startsWith('texpresso_follow_cursor')).map(x => x[1])")
        lst.evaluate("e=>e.scrollTop=0"); page.wait_for_timeout(1700)
        content.click(); page.keyboard.press("Control+Home"); page.wait_for_timeout(400); lst.evaluate("e=>e.scrollTop=0"); page.wait_for_timeout(300)
        to_end(); page.wait_for_timeout(1800)
        st_off = lst.evaluate("e=>e.scrollTop")
        check("6g follow off -> moving the cursor does not scroll the preview", st_off == 0 and flag == ["false"], f"scrollTop={st_off} stored={flag}")
        toggle.click(); page.locator(".dropdown-menu .dropdown-item", has_text="Follow cursor").click(); page.keyboard.press("Escape")
        flag2 = page.evaluate("Object.entries(localStorage).filter(([k]) => k.startsWith('texpresso_follow_cursor')).length")
        check("6h follow cursor switched on again (default state, key removed)", flag2 == 0)

        # 6i. Restart preview (Recompile dropdown) = new session only; Recompile / Ctrl+Enter compile only and the
        # preview picks up the bibliography by itself (refreshAux on a new build)
        content.click()
        def preview_text():
            # the viewer only loads the visible pages (+1 neighbour) and drops the rest: visit every page slot and read its image while it is shown
            slots = "[data-testid^=texpresso-page-]:not([data-testid=texpresso-page-list])"
            out = ""
            try: page.wait_for_function("document.querySelectorAll('[data-testid^=texpresso-page-]:not([data-testid=texpresso-page-list])').length>=3", timeout=int(15000*TS))
            except PWTimeout: pass
            if os.environ.get('DIAG_TEXT'): print('   DIAG slots:', page.locator(slots).count(), page.locator(slots+' img').count())
            for i in range(page.locator(slots).count()):
                lst.evaluate(f"e=>e.querySelectorAll('{slots}')[{i}].scrollIntoView({{block:'start'}})")
                for _ in range(10):
                    page.wait_for_timeout(400)
                    if page.locator(slots).nth(i).locator("img").count(): break
                page.wait_for_timeout(300)
                if os.environ.get('DIAG_TEXT'): print('   DIAG slot', i, page.locator(slots+' img').count(), lst.evaluate('e=>e.scrollTop'))
                out += page.evaluate("""async i => { let out = ''; for (const el of document.querySelectorAll('[data-testid^=texpresso-page-]:not([data-testid=texpresso-page-list]) img')) { if (!el.closest('[data-testid^=texpresso-page-]:not([data-testid=texpresso-page-list])') ) continue; try { const t = await (await fetch(el.src)).text(); if (t.startsWith('\\x89PNG') || t.charCodeAt(0) === 0xfffd) continue; const a = [...t.matchAll(/data-text="([^"]*)"/g)].map(m => m[1]).join(''); out += (a || t.replace(/<[^>]+>/g, '')).replace(/\\s+/g, '') + ' ' } catch (e) {} } return out }""", i)
            lst.evaluate("e=>e.scrollTop=0"); page.wait_for_timeout(300)
            if os.environ.get('DIAG_TEXT'): print('   DIAG text:', len(out), out[:3000])
            return out
        es0 = page.evaluate("window.__esCount"); comp = []
        on_c = lambda r: comp.append(r.url) if r.method == "POST" and "/compile" in r.url else None
        page.on("request", on_c)
        # plain Recompile first: compiles, keeps the session, and the aux refresh resolves the citations
        recompile_btn.click()
        t_c = time.time()
        while time.time() - t_c < 60 and not comp: page.wait_for_timeout(100)
        page.wait_for_timeout(int(9000 * TS))
        txt = preview_text()
        check("6i Recompile: compile request sent, no session restart, preview stays", len(comp) >= 1 and page.evaluate("window.__esCount") == es0 and page.locator("[data-testid=texpress-preview]").count() == 1,
              f"EventSources {es0}->{page.evaluate('window.__esCount')}, compile POSTs={len(comp)}")
        check("6j citations resolved after a plain Recompile (automatic aux refresh)", "[?]" not in txt and bool(re.search(r"\[(Gre93|1)\]", txt)), f"cites={re.findall(r'[[](?:[?]|Gre93|1)[]]', txt)}")
        # Restart preview from the dropdown
        n_comp0 = len(comp); es0 = page.evaluate("window.__esCount")
        open_menu(); page.locator(".dropdown-menu .dropdown-item", has_text="Restart preview").click()
        try:
            page.wait_for_function(f"window.__esCount > {es0}", timeout=10000); restarted = True
        except PWTimeout: restarted = False
        page.wait_for_selector("[data-testid=texpress-preview]", timeout=5000)
        page.wait_for_function("document.querySelectorAll('[data-testid=texpress-preview] [data-testid^=texpresso-page-] img').length>=2", timeout=int(20000*TS))
        page.wait_for_timeout(int(6000 * TS))
        txt = preview_text()
        still = page.locator("[data-testid=texpress-preview]").count() == 1 and page.evaluate("Object.keys(localStorage).some(k => k.startsWith('texpresso_live_preview'))")
        check("6i2 Restart preview: new session, preview stays active, no compile triggered", restarted and still and len(comp) == n_comp0 and page.get_by_role("button", name=re.compile("^Recompile$")).count() == 1,
              f"EventSources {es0}->{page.evaluate('window.__esCount')}, compile POSTs during restart={len(comp) - n_comp0}")
        check("6j2 citations still resolved after Restart preview (aux re-applied from the last build)", "[?]" not in txt and bool(re.search(r"\[(Gre93|1)\]", txt)), f"cites={re.findall(r'[[](?:[?]|Gre93|1)[]]', txt)}")
        es1 = page.evaluate("window.__esCount"); n_comp = len(comp)
        content.click(); page.keyboard.press("Control+Enter"); page.wait_for_timeout(int(6000 * TS))
        page.remove_listener("request", on_c)
        check("6k Ctrl+Enter compiles only: preview stays, no session restart", len(comp) > n_comp and page.evaluate("window.__esCount") == es1 and page.locator("[data-testid=texpress-preview]").count() == 1 and page.get_by_role("button", name=re.compile("^Recompile$")).count() == 1, f"compile POSTs {n_comp}->{len(comp)}, EventSources {es1}->{page.evaluate('window.__esCount')}")
        # 6l. inverse sync after Restart preview and after Ctrl+Enter, on a later page
        r6, fy6, inv6 = inverse_line(1, (0.2, 0.3, 0.4, 0.5, 0.1))
        check("6l double-click page 2 after Restart preview/Recompile -> editor jumps", r6 is not None and bool(r6.get("file")), f"fy={fy6} answer={r6} /inverse={inv6[-3:]}")
        # 6m. unsaved streaming edits shift the lines: two new lines at the top -> the same click maps 2 lines further
        r_before, fy_b, _ = inverse_line(0, (0.55, 0.5, 0.45, 0.6, 0.65))
        content.click(); page.keyboard.press("Control+Home"); page.keyboard.press("Enter"); page.keyboard.press("Enter")
        page.wait_for_timeout(2500)
        r_after, fy_a, inv_a = inverse_line(0, (fy_b,) if fy_b else (0.55,))
        shifted = bool(r_before and r_after and r_after["file"] == r_before["file"] and r_after["line"] == r_before["line"] + 2)
        check("6m double-click after unsaved edits maps to the shifted line", shifted, f"before={r_before} after={r_after} /inverse={inv_a[-3:]}")
        content.click(); page.keyboard.press("Control+Home"); page.keyboard.press("Delete"); page.keyboard.press("Delete"); page.wait_for_timeout(2500)
        fit(); page.wait_for_timeout(300)
        lst.evaluate("e=>e.scrollTop=0")
        page.screenshot(path=str(SHOTS / "topbar.png"))

        # 7. off / on
        n_close = len([x for x in lp if x[2].endswith("/close")])
        click_switch(); page.wait_for_timeout(1500)
        gone = page.locator("[data-testid=texpress-preview]").count() == 0
        closes = [x for x in lp if x[2].endswith("/close") and x[1].startswith("POST")]
        check("7a switch off -> regular viewer, POST /close sent", gone and len(closes) > n_close and switch_state() is False,
              f"previewGone={gone} closes={len(closes)} closeStatuses={[c[3] for c in closes]}")
        shot(page, "07-off")
        # 7a2. regular (pdf.js) viewer: double click in the PDF -> editor jumps (preview switched off)
        try:
            page.wait_for_selector(".pdfjs-viewer .textLayer span", timeout=int(40000*TS)); page.wait_for_timeout(1500)
            content.click(); page.keyboard.press("Control+Home"); page.wait_for_timeout(300)
            before_r = active_line(); moved_r = None
            spans = page.locator(".pdfjs-viewer .textLayer span")
            for i in (8, 12, 20, 30, 40):
                sp = spans.nth(i); sp.scroll_into_view_if_needed(); bb = sp.bounding_box()
                page.mouse.dblclick(bb["x"] + bb["width"] / 2, bb["y"] + bb["height"] / 2); page.wait_for_timeout(2000)
                cur = active_line()
                if cur != before_r: moved_r = cur; break
            check("7a2 regular viewer: double-click text in the PDF -> editor jumps", moved_r is not None, f"before={before_r[:30]!r} after={(moved_r or '')[:50]!r}")
        except PWTimeout:
            check("7a2 regular viewer: double-click text in the PDF -> editor jumps", False, "pdf.js text layer did not appear")
        click_switch()
        try:
            page.wait_for_function("document.querySelectorAll('[data-testid=texpress-preview] [data-testid^=texpresso-page-] img').length>=2", timeout=15000); ok = True
        except PWTimeout: ok = False
        check("7b switch on again -> pages", ok, f"{imgs.count()} images")

        # 8. reload persisted
        page.reload(); page.wait_for_selector(".cm-content", timeout=30000)
        try:
            page.wait_for_function("document.querySelectorAll('[data-testid=texpress-preview] [data-testid^=texpresso-page-] img').length>=2", timeout=25000); ok = True
        except PWTimeout: ok = False
        body = page.inner_text("body")
        check("8 reload -> preview back (persisted)", ok, f"{imgs.count()} images; 'capacity' in page text: {'capacity' in body.lower()}")
        check("8b no capacity/5xx errors", not any(("capacity" in e.lower()) for e in failed_reqs + console_errors) and not any(re.search(r"HTTP 5\d\d .*live-preview", e) for e in failed_reqs), "")
        shot(page, "08-reload")

        # 9. narrow pane: controls collapse into the "..." popup; no band above the pages, popup fully usable
        tag = os.environ.get("BAND_TAG", "after")
        page.set_viewport_size({"width": 1000, "height": 800}); page.wait_for_timeout(1200)
        more = page.locator("#toolbar-pdf-controls .pdfjs-toolbar-popover-button")
        shot_to = lambda name: page.screenshot(path=str(SHOTS / name))
        check("9a narrow pane collapses controls into the overflow button", more.count() == 1, f"overflow buttons={more.count()}")
        g = geom("[data-testid=texpresso-page-list]")
        check("9b narrow: page list starts directly under the top bar", abs(g["scrollTop"] - g["barBottom"]) <= 2 and g["hitInside"], str(g))
        pw = lambda: page.locator("[data-testid=texpresso-page-0]").bounding_box()["width"]
        if more.count() == 1:
            more.click(); page.wait_for_selector("#pdf-toolbar-popover-menu", timeout=5000); page.wait_for_timeout(500)
            shot_to(f"band-{tag}.png")
            cov = page.evaluate("""() => { const out = [];
              for (const b of document.querySelectorAll('#pdf-toolbar-popover-menu button, #pdf-toolbar-popover-menu input')) {
                const r = b.getBoundingClientRect(); const hit = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
                out.push({label: b.getAttribute('aria-label') || b.tagName, w: r.width, h: r.height, visible: r.width > 0 && r.height > 0, top: Math.round(r.top), ok: !!hit && b.contains(hit)}); }
              return out; }""")
            check("9c popup controls are visible and not covered", len(cov) >= 4 and all(c["visible"] and c["ok"] for c in cov), str(cov))
            before_w = pw()
            page.locator("#pdf-toolbar-popover-menu").get_by_role("button", name="Zoom in").click(); page.wait_for_timeout(700)
            after_w = pw()
            check("9d popup zoom + grows the page width", after_w > before_w * 1.05, f"{before_w:.0f}->{after_w:.0f}")
            page.keyboard.press("Escape"); page.wait_for_timeout(300)
        # same width, regular viewer, for comparison
        click_switch(); page.wait_for_timeout(2500)
        reg_more = page.locator("#toolbar-pdf-controls .pdfjs-toolbar-popover-button")
        try: page.wait_for_selector(".pdfjs-viewer", timeout=10000)
        except PWTimeout: pass
        shot_to("regular-narrow.png")
        if page.locator(".pdfjs-viewer").count():
            gr = geom(".pdfjs-viewer")
            check("9e regular viewer starts directly under the top bar", abs(gr["scrollTop"] - gr["barBottom"]) <= 2, str(gr))

        # 9f. multi-file project: double click text that comes from an \\input file -> that file opens at the line
        page.set_viewport_size({"width": 1700, "height": 1000})
        main2 = "\\documentclass{article}\n\\begin{document}\n\\section{Main}\nMain text of the root file.\n\\input{part}\n\\end{document}\n"
        part2 = "\n\n".join(f"Paragraph {i} of the included file with enough words in it to fill at least a full line of the page." for i in range(1, 25))
        pid2 = page.evaluate("""async c => (await (await fetch('/project/new',{method:'POST',headers:{'content-type':'application/json','x-csrf-token':c},body:JSON.stringify({projectName:'browser multifile',template:'example'})})).json()).project_id""", csrf)
        page.evaluate("""async ([c,id]) => (await fetch('/project/'+id+'/settings',{method:'POST',headers:{'content-type':'application/json','x-csrf-token':c},body:JSON.stringify({compiler:'xelatex'})})).status""", [csrf, pid2])
        r2 = in_container("put-docs.mjs", pid2, user["id"], __import__("base64").b64encode(json.dumps({"main.tex": main2, "part.tex": part2}).encode()).decode())
        page.goto(f"{BASE}/project/{pid2}"); page.wait_for_selector(".cm-content", timeout=30000); page.wait_for_selector("text=Recompile", timeout=30000)
        click_switch()
        try:
            page.wait_for_function("document.querySelectorAll('[data-testid=texpress-preview] [data-testid^=texpresso-page-] img').length>=1", timeout=int(30000*TS)); page.wait_for_timeout(2500)
            n_i = len(inv_bodies)
            fy9, cur9, inv9 = pdf_to_code(0, (0.35, 0.3, 0.4, 0.45, 0.25, 0.5), fx=0.3)
            ans9 = inv_bodies[-1] if len(inv_bodies) > n_i else None
            for _ in range(50):  # the other file opens asynchronously (its text is then in the editor)
                cur9 = content.first.inner_text()
                if "Paragraph" in cur9: break
                page.wait_for_timeout(100)
            check("9f double-click text of an \\input file -> editor opens that file", bool(ans9) and ans9.get("file") == "part.tex" and "Paragraph" in cur9,
                  f"fy={fy9} answer={ans9} editor shows={cur9[:40]!r} setup={"ok" if r2.stdout.strip().endswith("ok") else r2.stderr.strip()[-200:]}")
        except PWTimeout as e:
            check("9f double-click text of an \\input file -> editor opens that file", False, f"timeout ({str(e).splitlines()[0][:100]}); preview images={page.locator('[data-testid^=texpresso-page-] img').count()}; setup={r2.stdout.strip()[-60:]} {r2.stderr.strip()[-120:]}")

        browser.close()

if __name__ == "__main__":
    main()
