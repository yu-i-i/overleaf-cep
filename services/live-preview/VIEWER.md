# TeXpresso live preview: protocol and design reference

Engine protocol, streaming HTTP/SSE API, session semantics and client contract. [README.md](README.md) owns
build, settings, limits, deployment, tracing and tests. The engine wire protocol is in the pinned fork's
`PREVIEW-PROTOCOL.md` and `EDITOR-PROTOCOL.md`. HTTP handlers are in `services/web/modules/live-preview/app/src`
(`LivePreviewStreamController.mjs`), the engine sessions are in `services/clsi/app/js/live-preview`
(`LivePreviewSession.mjs`).

## 1. Engine protocol notes

The engine runs `texpresso -headless -json -stream -texlive <root>` and starts paused: `open`, `preview-barrier`,
then `resume`. A `preview-image` JSON header is followed by exactly `byteLength` raw bytes.

- **Demand-driven.** The engine compiles only as far as the requested page, so `preview-state` `pageCount` grows
  with requests. The exact total (`complete:true`) needs a request for a page past the end (`preview-error`).
- **Edits.** `change-range` (LSP line, UTF-16 column) plus `preview-barrier n`. The VFS key must be the exact
  absolute path (`/proj/main.tex`): a relative path silently edits a different file. Edits only invalidate.
- **One render slot.** A newer image request replaces the one in flight (`preview-retry`). The server serializes
  image requests and ignores replies whose request id, revision or sequence differ.
- **SVG or PNG.** `preview-auto` returns PNG for pages with an image (`svgEligible:false`) or a `vectorCost`
  above the limit (server: 200000). With a theme set, output is always PNG.
- **SyncTeX.** `preview-inverse(-precise)` returns an absolute file and line (column `-1` on XeTeX), even for
  margin clicks, so clients reject clicks outside `textBounds`. `preview-search-precise` returns
  `[page, x, y, rects[]]`.
- **BibTeX.** TeXpresso never runs BibTeX: `\cite` stays `[?]` without a `.bbl` (`POST /aux`).

## 2. Streaming API

SSE for events, plain HTTP for commands and images, all under `/project/:id/live-preview/:sessionId`
(`sessionId`: client-generated UUID, else 400). Every endpoint checks project read access, needs CSRF unless GET,
and answers 404 if `OVERLEAF_TEXPRESSO_IMAGE` is unset. A user has one session per project: a new
session ID replaces the old one. Errors are `{code, message, ...extra}`. For a missing session, `/page`,
`/inverse`, `/forward` and `/aux` answer 410 `no-session`, and `/edits` answers 409 `resync`.

### 2.1 Endpoints

#### `GET /events`

Headers: `text/event-stream`, `X-Accel-Buffering: no`. A `: hb` comment is sent every 15 s. The request creates
the session record if needed (it may arrive before `PUT /files`). A late subscriber gets `ready` and the latest
`state` replayed. A browser hides the body of a refused EventSource, so a session refused for a limit is
answered with HTTP 200 and a single `closed` event `{reason:'limit', code, retryAfter, message}` (`retryAfter` in
seconds), after which the response ends. Other failures (auth, 400, 404, 503, `too-many-subscribers`) stay plain
HTTP errors. `PUT /files` and the legacy `POST` answer the same refusals as HTTP 429 with a JSON body
`{code, message, retryAfter}` and a `Retry-After` header. The codes are `capacity` (all engine slots are in use), `user-capacity` (the user
already holds `OVERLEAF_TEXPRESSO_MAX_SESSIONS_PER_USER` sessions and none of them is idle) and
`start-rate-limited` (the per-user or the global engine start rate is used up). Every event carries `generation` and
`incarnation` (section 2.2).

| Event | Data |
| --- | --- |
| `ready` | `{svg, dark, synctex, links, limits:{files, totalBytes, fileBytes, requestBytes}}` |
| `state` | `{revision, sequence, pageCount, complete}`. `complete:true` means `pageCount` is exact. When the engine stops on a TeX error (`preview-stopped`) the state also has `stopped:true` and `texError`, the last `! ...` line of the engine log with a few following lines (text, at most 2 KiB). Both are absent from the next state, which starts a new run. Older clients ignore them. |
| `invalidated` | `{revision}` after an accepted edit, file or theme change. Clients keep old images, do not hit-test, and expect a `state` soon. `-1` announces an engine restart. |
| `error` | `{code, message}`, for example `engine-exited`. |
| `closed` | `{reason}` ends the stream: `limit` (the session was refused, see `GET /events`; the body also has `code`, `retryAfter`, `message`), `closed`, `idle`, `replaced`, `evicted`, `superseded`, `shutdown`, `engine-exited`, or `clsi-lost` (sent by web when its connection to clsi, which owns the engines, broke). |

- **TeX errors.** The engine's `log` stream (`append` messages, which carry an offset, so later text can overwrite
  earlier text) is kept per run, at most the last 64 KiB, and reset on a new revision or generation. A stopped
  engine counts as started: `ready` and `state {stopped:true}` are sent instead of waiting for a first page. The
  viewer shows the error text with a hint to use Recompile, above existing pages if there are any. Without a page
  or an error after 60 s it shows a message instead of "Starting".
- `limits.requestBytes` (added to `ready` and any event with `limits`) is the largest JSON body that
  `PUT /files` and `POST /edits` accept: 90 % of `Settings.max_json_request_size` (12 MiB, so 11324620). A
  declared `Content-Length` above it, or a body above the parser limit, is 413 `{code, message, limit}`:
  `edits-too-large` on `/edits`, `request-too-large` on `/files`.
- The exact page count is probed for `discover=1` page requests and once after edits pause for 1.5 s.
- **Subscribers.** A web process allows 4 streams per user and project: a fifth closes the oldest with
  `closed {reason:'superseded'}`, and that client must not reconnect at once. At most 8 per session (429
  `too-many-subscribers`).
- **Slow readers.** While blocked, only the latest `state` and `invalidated` are kept. A reader blocked for 30 s,
  or with over 256 KiB queued, is disconnected.
- **Idle.** Open streams and heartbeats are not activity, but every command is (`PUT /files`, `/edits`, `/aux`,
  `/prepare`, page, meta, `/inverse`, `/forward`). After `OVERLEAF_TEXPRESSO_IDLE_MS` without one, even a
  subscribed session gets `closed {reason:'idle'}`. Clients re-open only on visible demand.

#### `PUT /files`

Body `{}` or `{docs?: {[path]: text}, docIds?: {[path]: docId}}`. The server fetches the project itself
(document-updater including unsaved edits, filestore for binaries) and diffs it against the engine. Reply
`{sequence, incarnation, root, files, restarted, need:[], skipped:[{path,reason}], overridden?, rejectedOverrides?}`.

- Call at start and after file-tree changes. A changed root doc restarts the engine. 422 `no-root` without a
  root doc. Binaries over 20 MB, and files beyond 500 or 50 MB total, go to `skipped`.
- **Admission.** The session is reserved before project data is read, so a refused session (429 `capacity`,
  `user-capacity` or `start-rate-limited`, as for `GET /events`) is answered without touching the project. One collection per user and project runs at a time: PUTs of the same session
  share its result, another session of that project gets 429 `busy` (`Retry-After: 1`), as does the global limit
  of 2 collections. Collections of a project are at least 750 ms apart. The result applies only to the reserved
  session: if it was closed or replaced, the PUT is 410 `no-session` and never recreates it.
- **`docs`**: the editor's current texts, for a forced resync after `diverged` and for docs the document updater
  has not acknowledged. Each replaces the collected copy of a project doc (other paths are ignored) and counts as
  an edit made now. File and project limits apply (413 `file-too-large`, `project-too-large`). At most 500
  string entries (400 otherwise).
- **`docIds`**: only with `docs`, keys are paths of `docs`, values are 1 to 64 characters of `[A-Za-z0-9_-]` (400
  otherwise). The text applies only if the project's doc at that path has that id. Otherwise the path goes to
  `rejectedOverrides` and the client re-resolves the path from the id. Paths without an entry match by path.
- **Reply contract.** With `docs` in the request (even `{}`), `overridden: [paths]` is always present and lists
  exactly the paths whose text was applied. A client must never treat a path as delivered unless it is in
  `overridden`. `rejectedOverrides: [paths]` is present when an override was refused. Without `docs`, both are
  omitted. An override is rejected as stale if an edit batch for that doc was accepted after this PUT's admission
  (edit sequence above `admittedSequence`): the doc keeps its edited text and the client resends the current editor
  text. If the PUT shared another request's collection but offered different `docs`, nothing applies:
  `overridden: []` and every offered path in `rejectedOverrides`.
- **Snapshots versus edits.** A doc with an edit batch accepted after `admittedSequence` keeps its edited text
  and ignores the snapshot copy, so delayed PUTs cannot undo edits. For a doc edited since its last put, a copy
  equal to the pre-edit text is ignored, one equal to the edited text is adopted, and any other copy is the
  editor's newer state. The project size is re-checked before the volume is written (413 `project-too-large`).

#### `POST /edits`

Body `{doc, baseSeq, edits:[{from:[l,c], to:[l,c], text}], hashes?}` (0-based line, UTF-16 column). Edits apply
in order, each against the previous result, then one barrier.

- Without `hashes`, `baseSeq` must equal the latest known `sequence` (last `/edits` or `/files` reply, or newest
  `state`). Success is 200 `{sequence, incarnation}` with `sequence = baseSeq + 1`. A gap, unknown doc or no
  session is 409 `{code:'resync', resync:true, sequence}`: the client sends `PUT /files`.
- `hashes: {[path]: {before, after}}`: one entry per touched doc (including `doc`), 8 lowercase hex digits (400
  otherwise). Content then decides and `baseSeq` is ignored:
  - All touched docs equal `before`: applied, 200 `{sequence, incarnation}`.
  - All equal `after`: already reflected. Nothing applied, 200 `{sequence, incarnation, duplicate:true}`.
  - Otherwise 409 `{code:'diverged', paths, sequence, incarnation, generation}`, nothing applied (`paths`: docs
    matching neither hash or, in a mixed state, those not at `before`). The client sends a forced `PUT /files` with
    `docs`.
  - Before any engine command, the server applies the batch to a temporary model and compares its hash with
    `hashes[doc].after`. A mismatch is 409 `diverged` (`paths:[doc]`), nothing changed.
- **Hash.** FNV-1a 32 bit over UTF-16 code units (`h = 0x811c9dc5`; per unit `c`: `h ^= c;
  h = imul(h, 0x01000193) >>> 0`), as lowercase 8-digit hex (`fnv1a32`, `LivePreviewProtocol.mjs`). `""` is
  `811c9dc5`, `"😀"` is `cb31c4b8`.
- **Limits.** At most 1000 edits, 1 MiB per text (characters or UTF-8 bytes) and 4 MiB of text per batch, and the
  body must fit `limits.requestBytes`. Exceeding any is 413 `edits-too-large`: the client falls back to a document
  sync (`PUT /files` with `docs`) and shows no error. Section 2.4 has more limits.

#### `POST /aux`

Body `{buildId, clsiServerId?}`: the build id of a normal project compile. The server fetches its `output.bbl`
and `output.aux` from CLSI (404 means absent, any other failure is 502 `clsi-unavailable`). If they differ from
what the engine started with, the engine restarts fully (session and subscribers kept) with
`<rootdir>/<rootstem>.bbl` and `.aux` next to the root (a project file of that name wins). Unsaved edits are
kept, and aux files persist across later restarts until the root stem changes.

- Reply `{restarted, files:['bbl'|'aux'...], sequence?, incarnation}`. `restarted:false`: both absent or
  unchanged. Otherwise subscribers get `invalidated`, `ready`, `state`, and older page requests get 409
  `superseded`.
- 400 bad `buildId` or `clsiServerId`, 410 `no-session`, 409 `not-ready` (no files put yet), all before any CLSI
  fetch.
- The same build applies once: concurrent and repeated posts share the answer, repeats within 60 s return
  `{restarted:false}` without fetching. A different build within 2 s, or while one applies, is 429 `busy`
  (`Retry-After: 2`).
- Caches are keyed by (session id, incarnation, root). `refreshAux` takes `expect: {incarnation, root}`, checked
  again when the queued work runs and after the download. A mismatch is 409 `stale` with the current
  `incarnation`, nothing applied.
- Without aux files the engine runs with `(rerun t)`, which emits extra `invalidated` and `state` events while
  `\ref` settles.
- After an edit or restart, `pageCount` may restart at 0, 1, 2... with `complete:false`. Clients shrink their
  page list only on a `complete:true` state.

#### `GET /page/:n`

Returns `image/svg+xml` or `image/png`. `n` is 0-based (0 to 100000). SVG is served only if it passes the safety
check (section 5), else PNG. Bad parameters are 400.

| Query | Meaning |
| --- | --- |
| `w` | PNG width, 1 to 4096 (default 1200). `format=png` forces PNG. |
| `rev` | Optional. A stale value is 409 `{code:'stale', currentRevision}`. |
| `gen` | Optional engine generation (section 2.3). |
| `dark=0\|1` | `1` switches the engine theme (PNG) and bumps the revision (409, retry with the new `state`). |
| `discover=1` | Also probes the exact page count after this page. |
| `have=<etag>` | `X-TP-Etag` of the image shown. If bytes, bounds and links are unchanged: 200, empty body, `X-TP-Unchanged: 1`, other headers still sent. |

- Headers: `X-TP-Revision`, `X-TP-Bounds` (JSON `[x0,y0,x1,y1]`), `X-TP-Links` (JSON `[{bounds,uri}]`, omitted above
  16 KiB with `X-TP-Links-Truncated: 1`), `X-TP-Page-Count`, `X-TP-Complete` (`1`/`0`), `X-TP-Etag` (22 base64url
  characters), `X-TP-Generation`, `X-TP-Incarnation`.
- A newer request for a different page preempts an older one, which gets 409 `{code:'superseded'}`.
- A page past the end is 404 `{code:'no-page', pageCount}`: at once if the known count is final, otherwise after
  the session typesets the undiscovered pages in order. `/inverse` behaves the same.
- **Cancellation.** On client disconnect the controller calls `cancelRequest(ids, {requestId})`, and the session
  stops that page walk before its next probe (internal 499, never sent), unless another caller still waits for it.
  A cancel arriving early is remembered (256 ids).

`GET /page/:n/meta?rev=&gen=` returns `{bounds, textBounds, links, destinations}` for a page served earlier (404
otherwise).

#### `POST /inverse`, `POST /forward`

- `/inverse` body `{rev?, page, x, y, gen?}` (page points). Reply `{file, line, column?, word?}` (`file`
  project-relative, `line` 1-based). 404 `outside-text` for clicks outside `textBounds`, else 404 `no-source`. The
  session first renders the page (`preview-render`, 256 px) unless it did since the last edit, because SyncTeX data
  exists only for pages typeset in the current state.
- `/forward` body `{file, line, column?, gen?}` (`line` 1-based). Reply `{page, x, y, rects:[[x0,y0,x1,y1]...]}`
  (`page` 0-based, points).

#### `POST /prepare`

Body `{doc, line, column, baseSeq?}` (`doc` project-relative, 0-based UTF-16 position). Reply 200
`{status, offset?, incarnation}`. The server converts the position to a UTF-8 offset and sends `preview-prepare`,
so the first key after a caret jump avoids a cold replay. Best effort. Unknown doc is 404 `no-source`, bad
fields 400.

| `status` | Meaning |
| --- | --- |
| `ready`, `cached` | The engine had a checkpoint, or this 64-byte bucket was already prepared at this sequence. |
| `skipped`, `cancelled` | The engine answered so. |
| `busy` | Edits queued, page or SyncTeX request pending, discovery running, or engine behind the last barrier. |
| `stale` | `baseSeq` is not the current sequence. |
| `rate-limited` | Over 20 burst or 5 per second. |
| `timeout` | The 5 s watchdog fired (the engine gets `preview-prepare-cancel`). |

Edits, page requests, `/inverse`, `/forward` and theme changes cancel an outstanding preparation.

`POST /close` takes `{}` and answers 204.

### 2.2 Incarnation and web to clsi API

**Incarnation.** A random UUID per session object. Engine restarts bump the generation, not the incarnation, and a
session recreated under the same ids is a new incarnation. It is in every SSE event with `generation`, the JSON of
all POST and PUT replies (including `duplicate`, `diverged` and 409 `stale`) and page meta, and in
`X-TP-Incarnation` on page, meta, inverse and forward responses.

**Contract (version 3).** The engines run in clsi. Web calls them through the internal API below, and the
manager in `services/clsi/app/js/live-preview/LivePreviewManager.mjs` exports `contractVersion = 3`. The HTTP layer
in web accepts `contractVersion >= 2` from its client and calls `cancelRequest` (added in 3) only if present.
`LivePreviewClsiClient.mjs` exports version 3 and implements the operations below one to one. Every field passes
through unchanged.

- `admitFiles(ids) -> {reservation, admittedSequence, incarnation}`: `reservation` and `incarnation` non-empty
  strings, `admittedSequence` a non-negative safe integer.
- `checkSession(ids, {reservation?}) -> {ready, incarnation, root}` (`root` null before the first PUT). Without a
  reservation: 410 for an unknown session, 409 `not-ready` before the first PUT. With one, it checks ownership
  only (410 if not the admitted session) and must return the same incarnation after the spacing delay (410
  `no-session` if different, 503 if missing). `/aux` also needs a non-empty `incarnation`.
- `putFiles(ids, {root, files, reservation, admittedSequence, overridden?}) -> {..., overridden?,
  rejectedOverrides?}`. A file is `{path, kind, content, id?}` (`id`: project doc id, at most 64 characters). An
  accepted edit carries onto a snapshot doc only if the id matches. A different doc at that path takes the
  snapshot text. Files without ids match by path.
- `refreshAux(ids, {files, expect: {incarnation, root}})`.
- `cancelRequest(ids, {requestId}) -> {cancelled}`: never creates a session, is not activity, and returns
  `{cancelled:false}` for a gone session or unknown id.
- Also exported: `renderPreview`, `closePreview`, `subscribe`, `applyEdits`, `getPage`, `getPageMeta`, `inverse`,
  `forward`, `prepare`, `closeSession`.

**Internal API.** Served by clsi under `/live-preview` at `Settings.apis.clsi.url`, with the trust model of the
compile API: no authentication, not reachable from outside. All bodies are JSON. A Buffer travels as
`{"$b64": "<base64>"}`, in requests and replies. Every reply has the header `X-Live-Preview-Contract: <version>`,
and web refuses a clsi whose version is below 3 (or that sends no header) with 503 `clsi-incompatible`.

- `POST /live-preview/rpc` with `{"op": <name>, "args": <args>}` calls one manager operation. The allowed names
  are `renderPreview`, `closePreview`, `admitFiles`, `checkSession`, `putFiles`, `applyEdits`, `refreshAux`,
  `getPage`, `getPageMeta`, `cancelRequest`, `inverse`, `forward`, `prepare` and `closeSession`; any other name is
  400. For `renderPreview` and `closePreview`, `args` is the flat object `{userId, projectId, sessionId, ...}`
  (`renderPreview` also needs `source`, a string of at most 1,000,000 characters, and `page`, an integer from 0 to
  100,000). For the others, `args` is `{ids: {userId, projectId, sessionId}, payload}`, and `payload` is an object
  (absent for `closeSession`). Ids are non-empty strings of at most 128 characters. Success is 200 with
  `{"ok": true, "value": <result or null>}`. The body limit is 100 MB, which covers a base64 encoded project
  snapshot of `putFiles`. If the client closes the connection of a `getPage` that carries `payload.requestId`
  before the reply is complete, clsi calls `cancelRequest` for it.
- `POST /live-preview/subscribe` with `{"ids": {...}}` streams `application/x-ndjson`. The first line is
  `{"ok": true}` (accepted), then one `{"event": ..., "data": ...}` line per engine event, replayed events first,
  and an empty line every 15 s as keep-alive. The subscription ends when either side closes the connection, and
  clsi unsubscribes when the client disconnects. A refused subscription is an error reply (below) instead of the
  stream.

Errors use the HTTP status of the error and the body
`{"ok": false, "status", "error": <message>, "code"?, "extra"?}`. `extra` carries `retryAfter` (seconds, 429 refusals
only) and `limit`. Web rebuilds an Error with `status`, `code`, `message` and `extra`, and the HTTP layer reads
`error.retryAfter ?? error.extra.retryAfter` for the `Retry-After` header. A clsi without `OVERLEAF_TEXPRESSO_IMAGE`
answers 503 `disabled`. If clsi cannot be reached or sends something that is not this format, web raises 503. A
request that takes longer than its timeout (95 s, 120 s for `putFiles`, 5 s for `cancelRequest`, 30 s until a
subscription is accepted) raises 504. A subscription that breaks after it was accepted ends with
`closed {reason:'clsi-lost'}`.

A missing `admitFiles` or `checkSession`, an incomplete admission, or an old version fails closed with 503
`{code:'clsi-incompatible'}` before project data or CLSI output is fetched (`PUT /files`, `/aux`).

Engine sessions live in the memory of one clsi process, so web must reach the same clsi instance for all calls of a
session. Several clsi instances behind a load balancer are not supported.

**Shutdown.** After `close()`, every call and queued admission fails with 503 `shutting-down`, and an earlier
reservation never validates.

### 2.3 Engine generation

Revisions are engine-local, so a revision alone never identifies an image. The integer generation is 1 for the
first launch and +1 for every later one. An engine that dies after serving, fails to fork or reaches 75 % of its
process limit restarts in place from the current text of every file, as do aux and root changes. More than 3
restarts in 2 minutes end the session with an `engine-exited` error.

- `invalidated {revision:-1}` announces a restart with the new generation. A client drops everything held for
  older generations.
- **Responses.** Page, meta, inverse and forward carry `X-TP-Generation` (inverse and forward also in the JSON). A
  client discards a response whose generation differs from the one it asked for or now holds, after reading the
  body.
- **Requests.** `gen` (query on page and meta, body field on inverse and forward) is an optional integer (400
  otherwise). A `gen` that is not current, or a restart during the request, is 409
  `{code:'stale', currentRevision, generation:<current>}` without touching the engine.
- The barrier `sequence` never restarts.

### 2.4 Edit and snapshot integrity

The server validates `/edits` completely before the first `change-range`. A rejected batch changes nothing, and
the same `baseSeq` stays valid.

- Positions are never clamped: a line or column past the end (UTF-16, against the document as changed by earlier
  edits in the batch) is 400 `bad-position`.
- A file above 20 MiB, or a project above 50 MiB (counting edits made since the last `PUT /files`), is 413
  `file-too-large` or `project-too-large`, checked after every edit.
- A batch over its work budget (64M units) is 413 `edits-too-expensive`. Queued batch bytes are capped at 8 MiB.
  That cap and the token buckets (edits 200 burst at 100/s, pages 100 burst at 50/s) return 429 `rate-limited`.
- **Stdin backpressure.** A batch is written whole or refused: 429 `engine-busy` if unwritten command bytes plus
  the batch exceed 32 MiB (always accepted when nothing is outstanding). A write that fails or exceeds
  `OVERLEAF_TEXPRESSO_STDIN_TIMEOUT_MS` marks the engine broken (503 `engine-stalled` for later writers) and
  restarts it. A batch already handed over counts as accepted, so the client sees a generation change, not an
  error.

### 2.5 Image and theme integrity

- Each engine image must echo the request's id, revision, sequence and page. PNG commands must return a valid PNG.
  SVG is accepted only for `preview-auto`, must pass the sanitizer and a well-formedness guard, and is served
  sanitized. A failing page is 502 `bad-image` and is not counted as rendered. An unsafe or malformed SVG falls
  back to one PNG request under the same rules.
- The session keeps the wanted theme (`dark` of the last page request) and replays it to each new engine process
  (which starts light) before the first barrier.

## 3. Project files in the engine

Docs and binaries go into a per-session Docker volume before the engine starts, mounted read-only at `/proj`.
Text files are also opened in the VFS as `/proj/<path>` (the renderer re-reads images from disk, so binaries must
be real files). Later binary updates are written to the volume, then `rescan`. The engine runs on `/proj/<root>`.
Limits: 50 MB total, 20 MB per file, 500 files.

## 4. Client contract

The client is in `services/web/modules/live-preview/frontend/js`.

- **Edits.** One `/edits` POST at a time, at least 12 ms apart. Faster typing coalesces into the next batch.
- **Epoch** `(sessionId, incarnation, generation)`. A different incarnation (even with an equal or lower
  generation) resets the acknowledged sequence, generation, image epoch and page caches, and forces `PUT /files`
  plus `/aux`. Answers from an incarnation the client left are ignored. A missing incarnation counts as unchanged.
- **Hashes.** Batches carry `hashes`. `duplicate:true` drops the batch. A 409 `diverged` is never replayed: the
  client sends a forced `PUT /files` and drops the batch once a snapshot started after the last local edit is
  acknowledged. Consecutive rejections back off 100 ms doubling to 2 s. After 6, the client sends at most one
  snapshot per second until the server agrees. `busy` on `PUT /files` and `/aux` retries after 300, 800, 2000,
  4000 ms.
- **Limit refusals.** `capacity`, `user-capacity` and `start-rate-limited` are never retried on the `busy` schedule.
  On `closed {reason:'limit'}` the client closes the stream (so EventSource does not reconnect by itself), shows
  a message for the code and reconnects after `retryAfter`, at least 5 s, doubling per refusal up to 60 s, at
  most 5 times. After that the error stays until the user presses retry. A `PUT /files`
  refused this way is reported at once.
- **`closed` reasons.** `limit` is handled as described above. `idle` and `evicted` suspend the session until visible demand. `engine-exited`,
  `clsi-lost` and `shutdown` start a fresh session silently (at most 3 per 60 s). `replaced`, `superseded` and
  terminal errors show the stock PDF viewer with Retry.
- **Suspension.** A suspended session or hidden pane only marks the file tree dirty (no PUT, aux request or timer)
  until demand reopens it with one snapshot. `pagehide` with `persisted` sends `/close` and suspends.
- **Unacknowledged texts.** Every `PUT /files` carries `docs` for dirty docs (diverged, queued during an outage,
  restart or suspension, typed while hidden) and docs whose ops the document updater has not acknowledged
  (`DocumentContainer.hasBufferedOps()`, `op:acknowledged`). A text is released only when listed in `overridden`.
  Rejected paths are resent with their then-current text. Texts survive restarts, new incarnations and
  reconnects. State is keyed by editor doc id and resolved to a path when sending. A text whose doc is gone, or
  whose path another doc took, is dropped.
- **Size.** The client measures the UTF-8 JSON body against `ready.limits.requestBytes` (default 10 MiB). A doc
  that does not fit is left out of `docs`, and an oversized transaction (or a 413) becomes a document sync.
- **Other.** The injected page source is `requestPage(page, pixelWidth, {signal, revision, dark}) => {mime,
  bytes, bounds, links}`. Double click posts `/inverse`. `/prepare` goes out 200 ms after the caret rests, is
  dropped on every edit, and retries `busy` or `skipped` twice.

## 5. Security

- SVG is untrusted output of arbitrary TeX (`\special`, TikZ). The viewer renders it only as
  `<img src="blob:...">` (no scripts, no external loads), never with `dangerouslySetInnerHTML`, `<object>`,
  `<embed>` or `srcdoc`.
- Defense in depth: the server falls back to PNG for an SVG that lacks an `<svg>` root, or contains `<script`,
  `foreignObject`, `<!ENTITY`, `<iframe`, `<embed`, `<object`, `<audio`, `<video`, event-handler attributes
  (`on\w+=`), `javascript:`, `@import`, a `url()` not pointing to `#`, or an `href` that is neither `#...` nor a
  `data:image/(png|jpeg|gif|webp);base64,` URI.
- Limits: 16 MiB per engine image, 1 MiB per JSON header line, 4096 links per page. Only `http`, `https`,
  `mailto` and `#destination` links are kept, opened with `noopener,noreferrer`.
- A deployment Content-Security-Policy must allow `img-src blob:`. Engine containers are isolated (README,
  "Isolation").
- Every endpoint authorizes by project membership. Session IDs are random UUIDs bound to `(user, project)`.
