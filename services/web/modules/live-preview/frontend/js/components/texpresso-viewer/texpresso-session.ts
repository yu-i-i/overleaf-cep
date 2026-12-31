import { v4 as uuid } from 'uuid'
import type { Text } from '@codemirror/state'
import type {
  PageBounds,
  PageImage,
  PageLink,
  PageRequestOptions,
  ShownImage,
} from './types'
import { hashText, type RangeEdit } from './edits'
import {
  EditPrewarmer,
  type CaretPosition,
  type PrepareResult,
} from './edit-prewarm'

export type SessionFile = {
  path: string
  kind: 'doc' | 'binary'
  hash?: string
  /**
   * Editor document id (docs only, never sent to the server). Pending texts and batches are tracked
   * by it, so a rename follows the doc and a different doc that takes over a path never inherits its text.
   */
  id?: string
}

/** Client-side bound for the engine's TeX error excerpt. */
const MAX_TEX_ERROR_CHARS = 4096

export type SessionState = {
  /** `suspended`: the server closed the session (idle or evicted). It reopens on visible demand. */
  status: 'connecting' | 'ready' | 'error' | 'replaced' | 'suspended'
  /** Increases across restarts of the session and of its engine (see `epoch`). */
  revision: number
  /** Acknowledged edit sequence of the current (session, generation). It never moves backward. */
  sequence: number
  /** Engine generation (restarts of the engine inside one session object). */
  generation: number
  /** Random id of the server's session object (a recreated session starts again at generation 1), or '' from a server that sends none. */
  incarnation?: string
  /** `${sessionId}:${incarnation}:${generation}`, without the incarnation segment for a server that sends none. Everything cached (images, etags) is valid only within one epoch. */
  epoch: string
  pageCount: number
  complete: boolean
  pageSizes?: ReadonlyArray<[number, number]>
  /** An `invalidated` event was seen and no newer `state` has arrived. */
  invalidated: boolean
  error?: string
  /** The engine stopped on a TeX error. `texError` is the log excerpt (text, not HTML). Cleared by the next `state` without it. */
  texStopped?: boolean
  texError?: string
  /** Set with `error` when the server refused to start a session because of a limit (see {@link LIMIT_CODES}). */
  errorCode?: LimitCode
  /** The last /aux request failed upstream (not merely absent files). */
  auxError?: string
}

export type InverseResult = {
  file: string
  line: number
  column?: number
  word?: string
}

export type ForwardResult = {
  page: number
  x: number
  y: number
  rects?: unknown[]
}

export type SessionDeps = {
  projectId: string
  csrfToken: string
  getFiles: () => SessionFile[]
  /** Root document. It is part of the sync identity: another root needs a new snapshot. */
  getRootDocId?: () => string | undefined
  /** Whether the tab is visible (default: `document.visibilityState !== 'hidden'`). */
  isVisible?: () => boolean
  fetchImpl?: typeof fetch
  EventSourceImpl?: typeof EventSource
  sessionId?: string
  /** How long the cursor must rest before the engine is prepared for an edit there (default 200 ms). */
  prewarmDelayMs?: number
}

/**
 * Edits are sent on the leading edge, one POST at a time. The server allows a burst of 200 edit
 * batches, refilled at 100/s (LivePreviewSession buckets.edits), so POST starts are spaced at least
 * this far apart: at most about 83/s sustained. Faster typing is coalesced into the next batch.
 */
export const MIN_EDIT_GAP_MS = 12
/** Pause before re-sending a batch that the server rejected with 429. */
export const EDIT_RATE_LIMIT_RETRY_MS = 250
/** The server rejects batches with more edits than this (LivePreviewSession LIMITS.editsPerBatch). */
export const MAX_EDITS_PER_BATCH = 1000
/** Wait before a snapshot after a 409, so that edits still travelling to the doc updater are included. */
export const RESYNC_SETTLE_MS = 100
/** Continued typing makes snapshots back off up to this far apart. */
const MAX_RESYNC_DELAY_MS = 2000
/** Consecutive 409s answered by adopting the server sequence before a full snapshot (only for servers that do not hash). */
const MAX_SEQUENCE_REPLAYS = 5
/**
 * Consecutive batches that the server rejected (diverged or gap) without an accepted one in between.
 * A snapshot can miss edits that are still travelling to the document updater, so the next batch may
 * diverge again. After this many rejections the client stops sending batches and sends one snapshot
 * per {@link DEGRADED_SNAPSHOT_MS} until typing is quiet.
 */
export const MAX_DIVERGENCES = 6
export const DEGRADED_SNAPSHOT_MS = 1000
const MAX_SUPERSEDED_INCARNATIONS = 16
/** Server limits (LivePreviewSession LIMITS) until the `ready` event announces them. */
const DEFAULT_FILE_BYTES = 20 * 1024 * 1024
const DEFAULT_TOTAL_BYTES = 50 * 1024 * 1024
/** Largest serialized JSON body of PUT /files and POST /edits, until `ready.limits.requestBytes` says otherwise. */
export const DEFAULT_REQUEST_BYTES = 10 * 1024 * 1024
/** The editor event after which the realtime document may have no buffered ops left. */
const ACK_EVENT = 'op:acknowledged'
/** Most `docs` entries that the server accepts in a PUT /files body. */
export const MAX_PUT_DOCS = 500
/** Waits before PUT /files or POST /aux is repeated after a 429 `busy`. */
export const BUSY_RETRY_DELAYS_MS = [300, 800, 2000, 4000]
/** A cursor event this soon after an edit is the edit's own echo, not a caret jump. */
const CURSOR_ECHO_MS = 120
const MAX_RECONNECTS = 8
const FILES_DEBOUNCE_MS = 300
export const MAX_AUTO_RESTARTS = 3
export const AUTO_RESTART_WINDOW_MS = 60_000
/** `closed` reasons after which the session stays closed until the user shows interest again. */
const SUSPEND_REASONS = new Set(['idle', 'evicted'])
/** `closed` reasons after which a fresh session is started silently. */
const RESTART_REASONS = new Set(['engine-exited', 'clsi-lost', 'shutdown'])

/** 429 codes for "no engine can be started for you now": waiting helps, an immediate retry does not. */
export const LIMIT_CODES = [
  'capacity',
  'user-capacity',
  'start-rate-limited',
] as const
export type LimitCode = (typeof LIMIT_CODES)[number]
const isLimitCode = (code: unknown): code is LimitCode =>
  (LIMIT_CODES as readonly unknown[]).includes(code)
/** Shortest and longest wait before a refused session is requested again. */
export const LIMIT_RETRY_MIN_MS = 5000
export const LIMIT_RETRY_MAX_MS = 60_000
/** Automatic retries after a limit refusal; after that the error stays until the user retries. */
export const MAX_LIMIT_RETRIES = 5

export class SessionHttpError extends Error {
  constructor(
    readonly status: number,
    message: string,
    readonly data?: any
  ) {
    super(message)
  }
}

/** The answer belongs to a replaced session or generation, or the session is suspended. */
export class SessionStaleError extends Error {
  readonly stale = true
  constructor(message = 'Stale preview response') {
    super(message)
  }
}

/**
 * The editor's realtime document (Overleaf's DocumentContainer). `hasBufferedOps()` is true while a
 * local op is in flight or pending, that is, until the document updater has acknowledged it.
 * `op:acknowledged` fires once per op.
 */
export type AckSource = {
  hasBufferedOps(): boolean | undefined
  on(event: string, callback: () => void): void
  off(event: string, callback?: () => void): void
}

export type SendEditsOptions = {
  /** Realtime document of the edited doc, the source of acknowledgements of local ops. */
  ack?: AckSource
  /** The change came from a collaborator: there is nothing local to protect. */
  remote?: boolean
  /** Editor document id: the text is tracked by it and sent under the doc's path at that moment. */
  docId?: string
}

/** State is keyed by the editor doc id when known, else by the path. */
const docKey = (path: string, docId?: string) =>
  docId ? `id:${docId}` : `path:${path}`
/** The ids of the tree's docs, by path, for the sync key (`undefined` entries are docs without an id). */
const docIdsOf = (files: SessionFile[]) =>
  files.filter(f => f.kind === 'doc').map(f => f.id ?? null)
const isPathKey = (key: string) => key.startsWith('path:')
const wireFile = (file: SessionFile): SessionFile =>
  file.id === undefined
    ? file
    : {
        path: file.path,
        kind: file.kind,
        ...(file.hash !== undefined ? { hash: file.hash } : {}),
      }

/** The edits of one editor transaction and the document after them (`bytes`: cached JSON size of `edits`). */
type Segment = { edits: RangeEdit[]; doc: Text; bytes?: number }
/** `before`: the document before the first segment (undefined: unknown, so no hashes are sent). */
type PendingDoc = { before?: Text; segs: Segment[] }

/**
 * Client of the streaming live preview API (services/live-preview/VIEWER.md, section 2). It has no
 * React dependency, so it can be tested without React.
 */
export class TexpressoSession {
  sessionId: string
  /** Server revisions restart at 0 in a new session or generation. Ours keep increasing. */
  private revOffset = 0
  /** Engine generation of the current session id (events without one are generation 0). */
  private generation = 0
  /** Server session object of the current session id ('' until the server tells us, and always for old servers). */
  private incarnation = ''
  private superseded: string[] = []
  /** A file tree or root change arrived while suspended: it is part of the snapshot taken on demand. */
  private treeDirty = false
  private divergeStreak = 0
  private degraded = false
  private degradedTimer?: ReturnType<typeof setTimeout>
  private sleepers = new Set<{
    timer: ReturnType<typeof setTimeout>
    resolve: () => void
  }>()
  /** Doc key -> path it had in the last successful file sync. A batch for a renamed doc needs a new snapshot. */
  private syncedPaths = new Map<string, string>()
  /** Frozen for the back/forward cache (pagehide persisted): no work until {@link resumeFromPageCache}. */
  private frozen = false
  /** The freeze closed a live server session (as opposed to one that the server had already closed). */
  private frozenByUs = false
  private hashCache = new Map<string, { doc: Text; hash: string }>()
  /** Closed by the server for inactivity or eviction. Reopens on visible demand. */
  private suspended: 'idle' | 'evicted' | null = null
  private wantResume = false
  private visibilityListener?: () => void
  /** The stream broke: the next open must be followed by a full snapshot. */
  private needsSnapshot = false
  private sequenceReplays = 0
  private restarts: number[] = []
  /** A restart happened and its first `state` has not arrived yet. */
  private awaitingState = false
  private state: SessionState = {
    status: 'connecting',
    revision: 0,
    sequence: 0,
    generation: 0,
    epoch: '',
    pageCount: 0,
    complete: false,
    invalidated: false,
  }
  private listeners = new Set<() => void>()
  private source: EventSource | null = null
  private closed = false
  private reconnects = 0
  private limitRetries = 0
  private reconnectTimer?: ReturnType<typeof setTimeout>
  private filesTimer?: ReturnType<typeof setTimeout>
  private filesSynced = false
  private filesInFlight = false
  private filesAgain = false
  private lastFilesKey = ''
  private inFlightKey = ''
  private flushScheduled = false
  private lastEditStart = -Infinity
  private pending = new Map<string, PendingDoc>()
  /** Docs with local editor changes that the document updater has not acknowledged (their text is `latestText`). */
  private unacked = new Map<
    string,
    { source: AckSource; listener: () => void }
  >()
  /** The PDF pane is not visible. Like a suspension (no PUT, no timer), but typing is only recorded. */
  private hidden = false
  private startPending = false
  /** Newest editor text per doc key, from sendEdits (immutable references, stringified only for a forced PUT). */
  private latestText = new Map<string, Text>()
  /** Doc keys whose batches diverged, were pending or were typed during the current resync. */
  private dirtyKeys = new Set<string>()
  /** Texts that the in-flight forced PUT carries (`docs`), by doc key. */
  private sentDocs: Map<string, Text> | null = null
  /** Wire path -> doc key of those texts (the server's answers name paths). */
  private sentPaths: Map<string, string> | null = null
  /** Wire path -> editor doc id of the texts that the in-flight PUT carries (docs known by id only). */
  private sentIds: Record<string, string> | null = null
  /** A dirty doc was left out of `docs` (too large, or too many docs). */
  private omittedDocs = false
  /** Batches typed while the PUT that carries their document's text is in flight (they chain from that text). */
  private deferred = new Map<string, PendingDoc>()
  /** Edits that arrived during a resync and are not covered by the PUT in flight. */
  private droppedEdits = 0
  private limits = {
    fileBytes: DEFAULT_FILE_BYTES,
    totalBytes: DEFAULT_TOTAL_BYTES,
    requestBytes: DEFAULT_REQUEST_BYTES,
  }
  private editsInFlight = false
  private batchCount = 0
  private resyncing = false
  /** Newest build whose .bbl/.aux should reach the engine. */
  private auxWanted: { buildId: string; clsiServerId?: string } | null = null
  /** `${sessionId}:${buildId}` of the last successful /aux request. */
  private auxSentKey = ''
  private auxInFlight = false
  private readonly fetchImpl: typeof fetch
  private readonly ES: typeof EventSource
  /** Page requests in flight (edit preparation must not run ahead of this foreground work). */
  private pagesInFlight = 0
  /** Newest revision for which a page image arrived. */
  private lastPageRevision = -1
  private lastEditAt = -Infinity
  private readonly prewarm: EditPrewarmer

  constructor(private deps: SessionDeps) {
    this.sessionId = deps.sessionId ?? uuid()
    this.state = { ...this.state, epoch: this.epoch }
    this.fetchImpl = deps.fetchImpl ?? ((...args) => fetch(...args))
    this.ES = deps.EventSourceImpl ?? EventSource
    this.prewarm = new EditPrewarmer({
      delayMs: deps.prewarmDelayMs,
      isIdle: () => this.isIdleForPrewarm(),
      epoch: () => this.state.sequence,
      send: (position, epoch) => this.prepare(position, epoch),
    })
  }

  private get base() {
    return `/project/${this.deps.projectId}/live-preview/${this.sessionId}`
  }

  getState() {
    return this.state
  }

  private get epoch() {
    return this.incarnation
      ? `${this.sessionId}:${this.incarnation}:${this.generation}`
      : `${this.sessionId}:${this.generation}`
  }

  /** A timer that {@link cancelSleeps} resolves early. Callers re-check their session state after waking. */
  private sleep(ms: number) {
    return new Promise<void>(resolve => {
      const entry = {
        timer: setTimeout(() => {
          this.sleepers.delete(entry)
          resolve()
        }, ms),
        resolve,
      }
      this.sleepers.add(entry)
    })
  }

  private cancelSleeps() {
    for (const entry of [...this.sleepers]) {
      clearTimeout(entry.timer)
      entry.resolve()
    }
    this.sleepers.clear()
  }

  private visible() {
    if (this.deps.isVisible) return this.deps.isVisible()
    return (
      typeof document === 'undefined' || document.visibilityState !== 'hidden'
    )
  }

  /**
   * The server session object (incarnation) that an event or answer comes from. The first one is
   * adopted. A different one means that the server recreated the session: generation and sequence
   * start over, possibly with the same numbers, so everything held for the old one is dropped and a
   * fresh snapshot follows. Answers from an incarnation we already left are ignored (returns false).
   * A missing incarnation is tolerated as unchanged. `snapshot`: the answer is itself the snapshot of
   * the new incarnation (no extra PUT).
   */
  private observeIncarnation(value: unknown, snapshot = false): boolean {
    if (typeof value !== 'string' || !value) return true
    if (this.superseded.includes(value)) return false
    if (value === this.incarnation) return true
    if (!this.incarnation) {
      this.incarnation = value
      this.setState({ incarnation: value, epoch: this.epoch })
      return true
    }
    this.superseded.push(this.incarnation)
    if (this.superseded.length > MAX_SUPERSEDED_INCARNATIONS)
      this.superseded.shift()
    this.incarnation = value
    this.generation = 0
    this.revOffset = this.state.revision
    this.lastPageRevision = -1
    this.prewarm.cancel()
    this.sequenceReplays = 0
    this.divergeStreak = 0
    this.degraded = false
    clearTimeout(this.degradedTimer)
    this.dropPending()
    this.clearKnownTexts()
    this.hashCache.clear()
    this.auxSentKey = ''
    this.lastFilesKey = ''
    this.filesSynced = false
    this.setState({
      incarnation: value,
      generation: 0,
      epoch: this.epoch,
      sequence: 0,
      invalidated: true,
    })
    if (!snapshot && !this.closed && !this.paused) {
      void this.syncFiles(true)
    }
    return true
  }

  private observeEpoch(incarnation: unknown, generation: unknown) {
    return (
      this.observeIncarnation(incarnation) && this.observeGeneration(generation)
    )
  }

  /**
   * A newer engine generation of this session. Images and etags of the old one remain only as
   * placeholders (everything is scoped to the epoch). Revisions restart low, but ours keep increasing.
   * Returns false for an older generation (a late event to ignore).
   */
  private observeGeneration(value: unknown): boolean {
    const g = Number.isSafeInteger(value) ? (value as number) : 0
    if (g < this.generation) return false
    if (g > this.generation) {
      this.generation = g
      this.revOffset = this.state.revision
      this.lastPageRevision = -1
      this.prewarm.cancel()
      this.sequenceReplays = 0
      this.setState({
        generation: g,
        epoch: this.epoch,
        sequence: 0,
        invalidated: true,
      })
    }
    return true
  }

  /** Raises (never lowers) the acknowledged edit sequence of the current generation. */
  private raiseSequence(sequence: unknown) {
    if (
      Number.isSafeInteger(sequence) &&
      (sequence as number) > this.state.sequence
    ) {
      this.state = { ...this.state, sequence: sequence as number }
    }
  }

  /** Takes the sequence of an HTTP answer, if it still belongs to the (session, generation) it was sent in. */
  private acknowledge(
    sid: string,
    gen0: number,
    inc0: string,
    result: { data: any; generation?: number; incarnation?: string }
  ) {
    if (sid !== this.sessionId || this.closed) return
    // Another incarnation than the one the answer was produced for (or sent in).
    if (result.incarnation !== undefined) {
      if (result.incarnation !== this.incarnation) return
    } else if (inc0 && inc0 !== this.incarnation) return
    const gen = result.generation ?? gen0
    if (gen !== this.generation) return
    this.raiseSequence(result.data?.sequence)
  }

  subscribe(listener: () => void) {
    this.listeners.add(listener)
    return () => {
      this.listeners.delete(listener)
    }
  }

  private setState(patch: Partial<SessionState>) {
    // The code belongs to one error: any other status change drops it.
    if ('status' in patch && !('errorCode' in patch))
      patch = { ...patch, errorCode: undefined }
    this.state = { ...this.state, ...patch }
    for (const l of [...this.listeners]) l()
  }

  start() {
    if (this.closed) return
    if (this.hidden) {
      // Hidden pane: nothing is opened until it is shown.
      this.startPending = true
      return
    }
    this.connect()
    void this.syncFiles()
  }

  /** Suspended by the server or hidden by the host: no PUT, no timer. */
  private get paused() {
    return !!this.suspended || this.hidden
  }

  /**
   * The PDF pane was hidden (history view, collapsed pane) or shown again. Hidden behaves like a
   * suspension: queued batches become dirty texts, delayed work stops and typing is only recorded.
   * Showing the pane resumes with a snapshot that carries those texts.
   */
  setHidden(hidden: boolean) {
    if (this.closed || hidden === this.hidden) return
    this.hidden = hidden
    if (hidden) {
      clearTimeout(this.filesTimer)
      clearTimeout(this.degradedTimer)
      this.degradedTimer = undefined
      this.dropPending()
      this.prewarm.cancel()
      this.cancelSleeps()
      return
    }
    if (this.startPending) {
      this.startPending = false
      this.start()
      return
    }
    if (this.suspended) {
      this.demand()
      return
    }
    this.treeDirty = false
    this.filesSynced = false
    void this.syncFiles(true)
  }

  // ---- events ----

  private connect() {
    if (this.closed) return
    const source = new this.ES(`${this.base}/events`, {
      withCredentials: true,
    })
    this.source = source
    const on = (
      name: string,
      handler: (data: any) => void,
      { needsData = false } = {}
    ) =>
      source.addEventListener(name, (event: Event) => {
        if (this.source !== source) return
        const raw = (event as MessageEvent).data
        // A native EventSource also dispatches a data-less `error` Event for transport errors.
        if (needsData && (typeof raw !== 'string' || !raw)) return
        let data: any = {}
        try {
          data = JSON.parse(raw || '{}')
        } catch {
          return
        }
        handler(data)
      })
    source.addEventListener('open', () => {
      if (this.source !== source || !this.needsSnapshot) return
      // The stream was interrupted. clsi may have lost the session (it sends no `ready` until
      // files were put), or the engine may have missed edits. Hand over the whole tree again.
      this.needsSnapshot = false
      this.auxSentKey = ''
      this.filesSynced = false
      void this.syncFiles(true)
    })
    on('ready', data => {
      if (!this.observeEpoch(data.incarnation, data.generation)) return
      const { fileBytes, totalBytes, requestBytes } = data.limits ?? {}
      if (Number.isSafeInteger(fileBytes) && fileBytes >= 0)
        this.limits.fileBytes = fileBytes
      if (Number.isSafeInteger(totalBytes) && totalBytes >= 0)
        this.limits.totalBytes = totalBytes
      if (Number.isSafeInteger(requestBytes) && requestBytes > 0)
        this.limits.requestBytes = requestBytes
      this.reconnects = 0
      this.limitRetries = 0
      if (this.state.status !== 'ready')
        this.setState({
          status: 'ready',
          error: undefined,
          errorCode: undefined,
        })
      // A reconnect may have missed edits: resend the tree.
      if (!this.filesSynced && !this.filesInFlight) void this.syncFiles(true)
    })
    on('state', data => {
      if (!this.observeEpoch(data.incarnation, data.generation)) return
      this.reconnects = 0
      this.awaitingState = false
      const complete = data.complete === true
      const pageCount = Number(data.pageCount) || 0
      // While the engine re-discovers the document (after an edit, a rerun pass or a restart) it reports
      // 0, 1, 2... pages before `complete`. Keep the page list we have, because dropping to 0 would
      // unmount it and reset the scroll position. The count follows once it is complete.
      const keep = !complete && pageCount < this.state.pageCount
      this.setState({
        status: 'ready',
        revision: this.revOffset + (Number(data.revision) || 0),
        // Delayed events must not lower what an HTTP answer already acknowledged.
        sequence: Math.max(this.state.sequence, Number(data.sequence) || 0),
        pageCount: keep ? this.state.pageCount : pageCount,
        complete,
        pageSizes: keep
          ? this.state.pageSizes
          : Array.isArray(data.pageSizes)
            ? data.pageSizes
            : undefined,
        invalidated: false,
        error: undefined,
        texStopped: data.stopped === true ? true : undefined,
        texError:
          data.stopped === true && typeof data.texError === 'string'
            ? data.texError.slice(0, MAX_TEX_ERROR_CHARS)
            : undefined,
      })
    })
    on('invalidated', data => {
      if (!this.observeEpoch(data.incarnation, data.generation)) return
      this.setState({
        invalidated: true,
        revision: Math.max(
          this.state.revision,
          this.revOffset + (Number(data.revision) || 0)
        ),
      })
    })
    on(
      'error',
      data => {
        if (!this.observeEpoch(data.incarnation, data.generation)) return
        this.setState({
          status: 'error',
          error: typeof data.message === 'string' ? data.message : 'Error',
        })
      },
      { needsData: true }
    )
    on('closed', data => {
      // The end of a session object that we already left says nothing about the current one.
      if (
        typeof data.incarnation === 'string' &&
        this.superseded.includes(data.incarnation)
      )
        return
      const reason = typeof data.reason === 'string' ? data.reason : 'closed'
      if (reason === 'limit') return this.onLimit(source, data)
      if (reason === 'replaced' || reason === 'superseded') {
        // Superseded: the per-user stream cap closed this one. Never reconnect by ourselves ("Use here" is explicit).
        this.teardown()
        this.setState({ status: 'replaced', error: undefined })
      } else if (SUSPEND_REASONS.has(reason)) {
        this.suspend(reason as 'idle' | 'evicted')
      } else if (RESTART_REASONS.has(reason)) {
        this.restart()
      } else {
        this.setState({ status: 'error', error: 'The preview session ended' })
        this.teardown()
      }
    })
    source.onerror = () => {
      if (this.closed || this.source !== source) return
      // Whatever happened while the stream was down is not known: snapshot after reconnecting.
      this.needsSnapshot = true
      this.filesSynced = false
      // Batches that the stream outage may have lost become dirty texts: the snapshot after reconnecting carries them.
      this.dropPending()
      // EventSource retries by itself unless the connection was refused.
      if (source.readyState !== 2 /* CLOSED */) return
      source.close()
      if (this.reconnects >= MAX_RECONNECTS) {
        this.setState({ status: 'error', error: 'Connection lost' })
        return
      }
      const delay = Math.min(500 * 2 ** this.reconnects++, 5000)
      this.filesSynced = false
      this.reconnectTimer = setTimeout(() => this.connect(), delay)
    }
  }

  /**
   * The server refused a new session for a limit (`closed {reason:'limit'}`). The stream is closed so that
   * EventSource does not reconnect by itself. The next attempt waits for Retry-After, at least
   * {@link LIMIT_RETRY_MIN_MS}, doubling per refusal, at most {@link LIMIT_RETRY_MAX_MS}, up to
   * {@link MAX_LIMIT_RETRIES} times. After that the error stays until the user retries.
   */
  private onLimit(source: EventSource, data: any) {
    source.close()
    clearTimeout(this.reconnectTimer)
    this.dropPending()
    this.needsSnapshot = true
    this.filesSynced = false
    this.setState({
      status: 'error',
      error: String(data.message ?? 'Preview limit reached'),
      errorCode: isLimitCode(data.code) ? data.code : undefined,
    })
    if (this.limitRetries >= MAX_LIMIT_RETRIES) return
    const retryAfter = Number(data.retryAfter)
    const waited = Number.isFinite(retryAfter) ? retryAfter * 1000 : 0
    const delay = Math.min(
      LIMIT_RETRY_MAX_MS,
      Math.max(waited, LIMIT_RETRY_MIN_MS * 2 ** this.limitRetries++)
    )
    this.reconnects = 0
    this.reconnectTimer = setTimeout(() => this.connect(), delay)
  }

  // ---- files ----

  /** Debounced. Call whenever the file tree changes. */
  scheduleFilesSync() {
    if (this.paused) {
      // No PUT, no timer: the snapshot taken when demand reopens the session covers the change.
      this.treeDirty = true
      return
    }
    clearTimeout(this.filesTimer)
    this.filesTimer = setTimeout(() => void this.syncFiles(), FILES_DEBOUNCE_MS)
  }

  /**
   * Every PUT carries the editor's current text of the docs with local changes that the server may not
   * have: the dirty ones and those that the document updater has not acknowledged yet (`docs`).
   * Resolves to the paths that the server confirmed as applied (`overridden` in its reply), if any.
   * Overrides that the server refused (`rejectedOverrides`, because an edit landed after admission)
   * are sent again with the editor text at the time of the retry, bounded by the busy backoff.
   */
  async syncFiles(force = false): Promise<ReadonlySet<string> | undefined> {
    // Resolves to the doc keys that the server confirmed.
    if (this.closed) return
    if (this.paused) {
      this.treeDirty = true
      return
    }
    let treeFiles = this.deps.getFiles()
    const files = treeFiles.map(wireFile)
    const root = this.deps.getRootDocId?.()
    // The root belongs to the identity: switching between two existing roots changes no file.
    // Doc ids belong to the identity too: replacing a doc at the same path changes no wire file.
    const key = JSON.stringify({ files, root, ids: docIdsOf(treeFiles) })
    if (!force && this.filesSynced && key === this.lastFilesKey) return
    if (this.filesInFlight) {
      if (force || key !== this.inFlightKey) this.filesAgain = true
      return
    }
    this.inFlightKey = key
    this.filesInFlight = true
    this.filesAgain = false
    const sid = this.sessionId
    const gen0 = this.generation
    const inc0 = this.incarnation
    let covered: ReadonlySet<string> | undefined
    let skipDocs = false
    try {
      for (let round = 0; ; round++) {
        let attempts = 0
        let attemptSent: Map<string, Text> | null = null
        let attemptPaths: Map<string, string> | null = null
        const result = await this.withBusyRetry(sid, async () => {
          // Built per attempt, so that a retry (429, refused overrides) carries the text of that moment.
          // Doc ids are resolved against the tree of that moment, in case of a rename or path reuse in between.
          const retry = round > 0 || attempts++ > 0
          if (retry) treeFiles = this.deps.getFiles()
          const sendFiles = retry ? treeFiles.map(wireFile) : files
          const docs = skipDocs ? undefined : this.buildDocs(treeFiles)
          const docIds = this.sentIds
          attemptSent = this.sentDocs
          attemptPaths = this.sentPaths
          try {
            return await this.requestFull(
              'PUT',
              '/files',
              docs
                ? {
                    files: sendFiles,
                    docs,
                    ...(docIds && Object.keys(docIds).length ? { docIds } : {}),
                  }
                : { files: sendFiles }
            )
          } catch (error) {
            if (
              docs &&
              error instanceof SessionHttpError &&
              error.status === 413
            ) {
              // Too large for the web parser after all: send a plain PUT. The bounded loop covers the rest.
              skipDocs = true
              attemptSent = this.sentDocs = null
              attemptPaths = this.sentPaths = null
              this.omittedDocs = true
              return await this.requestFull('PUT', '/files', {
                files: sendFiles,
              })
            }
            throw error
          }
        })
        if (sid !== this.sessionId) break
        this.acknowledge(sid, gen0, inc0, result)
        this.lastFilesKey = key
        this.filesSynced = true
        this.syncedPaths = this.docPaths(treeFiles)
        const sameIncarnation =
          !(inc0 && inc0 !== this.incarnation) &&
          (result.incarnation === undefined ||
            result.incarnation === this.incarnation)
        const sent = attemptSent as Map<string, Text> | null
        const sentPaths = attemptPaths as Map<string, string> | null
        const overridden = result.data?.overridden
        const refused = result.data?.rejectedOverrides
        covered = undefined
        let rejected: string[] = []
        if (sameIncarnation && sent && sentPaths) {
          // The answers name wire paths. Everything inside is tracked by doc key.
          const known = (list: unknown[]) =>
            list
              .filter(
                (p: unknown): p is string =>
                  typeof p === 'string' && sentPaths.has(p)
              )
              .map(p => sentPaths.get(p) as string)
          // The two fields are read independently: a reply that refuses everything may omit `overridden`.
          if (Array.isArray(refused)) rejected = known(refused)
          if (Array.isArray(overridden) || Array.isArray(refused)) {
            const refusedSet = new Set(rejected)
            covered = new Set(
              Array.isArray(overridden)
                ? known(overridden).filter(p => !refusedSet.has(p))
                : []
            )
            for (const key of covered) {
              // Positively acknowledged and still the editor text: no longer dirty. An unacknowledged doc
              // stays protected until the editor reports the ack.
              if (this.latestText.get(key) === sent.get(key))
                this.dirtyKeys.delete(key)
            }
          }
          // A reply naming neither field acknowledges nothing: every path stays dirty. An older server that
          // ignores `docs` ends up with them in each PUT, but nothing is resent.
        }
        void this.flushAux()
        if (
          rejected.length &&
          round < BUSY_RETRY_DELAYS_MS.length &&
          !this.closed &&
          !this.paused
        ) {
          for (const key of rejected) {
            if (this.latestText.has(key)) this.dirtyKeys.add(key)
          }
          await this.sleep(BUSY_RETRY_DELAYS_MS[round])
          if (this.closed || this.paused || sid !== this.sessionId) break
          continue
        }
        break
      }
    } catch (error) {
      if (sid !== this.sessionId) {
        // The answer is from a session that we already replaced.
      } else if (this.paused) {
        this.filesSynced = false
        this.treeDirty = true
      } else if (error instanceof SessionStaleError) {
        // The answer is from an incarnation that we left: its replacement snapshot is already on the way.
        this.filesSynced = false
      } else {
        this.filesSynced = false
        if (!this.closed && !this.recoverFrom(error)) this.fail(error)
      }
    } finally {
      this.filesInFlight = false
      // a resync reads what was sent after we return
      if (!this.resyncing) this.sentDocs = this.sentPaths = null
      if (this.filesAgain && !this.closed && !this.paused)
        void this.syncFiles(true)
    }
    return covered
  }

  /** Texts of dirty and unacknowledged docs are kept: they are released only by an acknowledgement. */
  private clearKnownTexts() {
    for (const key of [...this.latestText.keys()]) {
      if (!this.dirtyKeys.has(key) && !this.unacked.has(key))
        this.latestText.delete(key)
    }
    this.deferred.clear()
    this.sentDocs = this.sentPaths = null
    this.omittedDocs = false
  }

  /** Queued batches that will not be sent as such (reconnect, restart, new incarnation, hidden): their docs become dirty. */
  private dropPending() {
    for (const key of this.pending.keys()) {
      if (this.latestText.has(key)) this.dirtyKeys.add(key)
    }
    this.pending.clear()
  }

  /**
   * Tracks a doc with local changes that the document updater has not acknowledged yet. It is released
   * when the editor's realtime document reports no buffered ops after an `op:acknowledged`.
   */
  private markUnacked(path: string, source?: AckSource) {
    if (!source || typeof source.hasBufferedOps !== 'function') return
    let buffered: boolean | undefined
    try {
      buffered = source.hasBufferedOps()
    } catch {
      return
    }
    const existing = this.unacked.get(path)
    if (existing && existing.source === source) {
      if (!buffered) this.releaseUnacked(path)
      return
    }
    if (existing) this.releaseUnacked(path)
    if (!buffered) return
    const listener = () => {
      let still = true
      try {
        still = !!source.hasBufferedOps()
      } catch {
        still = false
      }
      if (!still) this.releaseUnacked(path, source)
    }
    source.on(ACK_EVENT, listener)
    this.unacked.set(path, { source, listener })
  }

  private releaseUnacked(path: string, source?: AckSource) {
    const entry = this.unacked.get(path)
    if (!entry || (source && entry.source !== source)) return
    this.unacked.delete(path)
    try {
      entry.source.off(ACK_EVENT, entry.listener)
    } catch {
      // nothing to detach from
    }
  }

  private releaseAllUnacked() {
    for (const path of [...this.unacked.keys()]) this.releaseUnacked(path)
  }

  /**
   * `docs` of a PUT: the current editor text of the docs that still exist in the project and have local
   * changes that the server may not have (dirty, or not yet acknowledged by the document updater). Docs
   * past the per-file, project or request limit (measured as JSON-encoded bytes, escaping included), or
   * beyond the 500th entry, are left out. Stringifies here and only here. Remembers what was sent in
   * {@link sentDocs}.
   */
  private buildDocs(files: SessionFile[]): Record<string, string> | undefined {
    this.sentDocs = this.sentPaths = this.sentIds = null
    this.omittedDocs = false
    // Doc key -> its path now: a renamed doc is sent under the new path. A text whose doc is gone (or
    // whose path another doc took over) has no entry, so it is never submitted for whatever occupies the path now.
    const current = this.docPaths(files)
    this.evictGone(current)
    // An ack whose event we missed.
    for (const [path, entry] of [...this.unacked]) {
      let buffered = true
      try {
        buffered = !!entry.source.hasBufferedOps()
      } catch {
        buffered = false
      }
      if (!buffered) this.releaseUnacked(path)
    }
    const keys = new Set([...this.dirtyKeys, ...this.unacked.keys()])
    if (!keys.size) return undefined
    const docs: Record<string, string> = {}
    const sent = new Map<string, Text>()
    const sentPaths = new Map<string, string>()
    const ids: Record<string, string> = {}
    let total = 0
    // The request body without docs, and what the docs object adds.
    let encoded =
      utf8Length(JSON.stringify({ files, docs: {} })) + 1 /* slack */
    for (const key of keys) {
      const path = current.get(key)
      const text = this.latestText.get(key)
      if (path === undefined || !text) continue
      // A UTF-16 unit is at least one byte and encoding only adds, so it is too long without measuring.
      if (
        sent.size >= MAX_PUT_DOCS ||
        text.length > this.limits.fileBytes ||
        text.length + encoded > this.limits.requestBytes
      ) {
        this.omittedDocs = true
        continue
      }
      const string = text.toString()
      const bytes = utf8Length(string)
      const entry =
        utf8Length(JSON.stringify(path)) +
        utf8Length(JSON.stringify(string)) +
        2 + // colon, comma
        (isPathKey(key)
          ? 0
          : utf8Length(JSON.stringify(path)) +
            utf8Length(JSON.stringify(key.slice(3))) +
            2)
      if (
        bytes > this.limits.fileBytes ||
        total + bytes > this.limits.totalBytes ||
        encoded + entry > this.limits.requestBytes
      ) {
        this.omittedDocs = true
        continue
      }
      total += bytes
      encoded += entry
      docs[path] = string
      sent.set(key, text)
      sentPaths.set(path, key)
      // The expected doc: the server applies the text only to the doc with this id.
      if (!isPathKey(key)) ids[path] = key.slice(3)
    }
    if (!sent.size) return undefined
    this.sentDocs = sent
    this.sentPaths = sentPaths
    this.sentIds = ids
    return docs
  }

  /** Doc key -> current path of every doc in the tree. */
  private docPaths(files: SessionFile[]) {
    const map = new Map<string, string>()
    for (const f of files) {
      if (f.kind === 'doc') map.set(docKey(f.path, f.id), f.path)
    }
    return map
  }

  /** The path that a doc key resolves to now (a path key is its own path), or undefined if the doc is gone. */
  private resolvePath(key: string, current: Map<string, string>) {
    return isPathKey(key) ? key.slice(5) : current.get(key)
  }

  /** Forget everything held for docs that no longer exist (deleted, or whose id left the tree). */
  private evictGone(current: Map<string, string>) {
    for (const key of [
      ...this.latestText.keys(),
      ...this.dirtyKeys,
      ...this.deferred.keys(),
      ...this.unacked.keys(),
      ...this.pending.keys(),
      ...this.hashCache.keys(),
      ...this.syncedPaths.keys(),
    ]) {
      if (current.has(key)) continue
      this.latestText.delete(key)
      this.dirtyKeys.delete(key)
      this.deferred.delete(key)
      this.releaseUnacked(key)
      this.hashCache.delete(key)
      this.syncedPaths.delete(key)
      // Queued batches of a path key are the sender's business (it may be a doc that the tree does not list yet).
      if (!isPathKey(key)) this.pending.delete(key)
    }
  }

  /** 429 `busy` (the server is collecting for another request): retry with bounded backoff. */
  private async withBusyRetry<T>(
    sid: string,
    send: () => Promise<T>
  ): Promise<T> {
    for (let attempt = 0; ; attempt++) {
      try {
        return await send()
      } catch (error) {
        if (
          !(error instanceof SessionHttpError) ||
          error.status !== 429 ||
          // a limit does not clear within the busy backoff: report it
          isLimitCode(error.data?.code) ||
          attempt >= BUSY_RETRY_DELAYS_MS.length ||
          this.closed ||
          sid !== this.sessionId
        ) {
          throw error
        }
        await this.sleep(BUSY_RETRY_DELAYS_MS[attempt])
        if (this.closed || this.paused || sid !== this.sessionId) throw error
      }
    }
  }

  // ---- bibliography (.bbl/.aux of a normal compile) ----

  /**
   * Hands the .bbl/.aux of a finished compile to the engine, which restarts with them. Waits for the
   * first file sync, is sent once per build and session, and is re-sent to a replacement session.
   */
  refreshAux(params: { buildId: string; clsiServerId?: string }) {
    if (this.closed || !params.buildId) return
    this.auxWanted = { ...params }
    void this.flushAux()
  }

  private async flushAux() {
    if (this.closed || this.paused || !this.auxWanted || !this.filesSynced)
      return
    if (this.auxInFlight) return
    const sid = this.sessionId
    const gen0 = this.generation
    const inc0 = this.incarnation
    const { buildId, clsiServerId } = this.auxWanted
    if (this.auxSentKey === `${sid}:${buildId}`) return
    this.auxInFlight = true
    try {
      const result = await this.withBusyRetry(sid, () =>
        this.requestFull('POST', '/aux', {
          buildId,
          ...(clsiServerId ? { clsiServerId } : {}),
        })
      )
      if (sid === this.sessionId) {
        this.acknowledge(sid, gen0, inc0, result)
        this.auxSentKey = `${sid}:${buildId}`
        if (this.state.auxError) this.setState({ auxError: undefined })
      }
    } catch (error) {
      // 410: the restart re-syncs the files, which sends this again.
      // An upstream failure (502 clsi-unavailable) is not "no aux files": report it. The preview still works.
      if (
        sid === this.sessionId &&
        !this.closed &&
        !this.paused &&
        !(error instanceof SessionStaleError) &&
        !this.recoverFrom(error, sid)
      ) {
        if (error instanceof SessionHttpError && error.status !== 404) {
          this.setState({
            auxError: String(error.data?.message ?? error.message),
          })
        }
      }
    } finally {
      this.auxInFlight = false
      const wanted = this.auxWanted
      if (
        !this.closed &&
        !this.paused &&
        wanted &&
        (sid !== this.sessionId || wanted.buildId !== buildId)
      ) {
        void this.flushAux()
      }
    }
  }

  // ---- edits ----

  /**
   * Queues edits of one open document (path relative to the project root). `doc` is the document after
   * them and `before` the one they apply to (both immutable CodeMirror texts, so keeping them is cheap).
   * With `before`, the batch carries content hashes that the server verifies. Without it, none are sent.
   */
  sendEdits(
    path: string,
    edits: RangeEdit[],
    doc: Text,
    before?: Text,
    options: SendEditsOptions = {}
  ) {
    if (this.closed || this.state.status === 'error' || !edits.length) return
    // Everything is tracked by doc: the path is resolved when something is sent.
    const key = docKey(path, options.docId)
    // Record the text first, whatever state the session is in: it travels in the next PUT. An edit that
    // wakes a suspended session, or is typed while hidden, would otherwise exist only in the editor.
    this.latestText.set(key, doc)
    if (!options.remote) this.markUnacked(key, options.ack)
    if (this.paused) {
      if (!options.remote) this.dirtyKeys.add(key)
      // An edit is demand: the snapshot taken after reopening carries it.
      if (this.suspended) this.demand()
      return
    }
    // Typing wins over preparation (the server cancels the engine side on the edit itself).
    this.lastEditAt = Date.now()
    this.prewarm.cancel()
    if (this.resyncing) {
      this.dirtyKeys.add(key)
      const sent = this.sentDocs?.get(key)
      if (sent && (before === undefined || before === sent)) {
        // The PUT in flight carries the text that these edits apply to: they follow it as a batch.
        const entry = this.deferred.get(key)
        if (entry) entry.segs.push({ edits: [...edits], doc })
        else
          this.deferred.set(key, {
            before,
            segs: [{ edits: [...edits], doc }],
          })
        return
      }
      this.droppedEdits++
    }
    if (!this.filesSynced || this.resyncing) {
      // The server reads current contents when it syncs files. Edits made in the meantime are covered by
      // one more sync once the first completes (a resync loop takes its own follow-up snapshot).
      if (this.filesInFlight && !this.resyncing) this.filesAgain = true
      return
    }
    if (this.degraded) {
      // The batches kept diverging: send only snapshots until the server agrees with the editor again.
      if (!this.degradedTimer) {
        const sid = this.sessionId
        this.degradedTimer = setTimeout(() => {
          this.degradedTimer = undefined
          void this.degradedSnapshot(sid)
        }, DEGRADED_SNAPSHOT_MS)
      }
      return
    }
    const entry = this.pending.get(key)
    if (entry) {
      entry.segs.push({ edits: [...edits], doc })
    } else {
      this.pending.set(key, { before, segs: [{ edits: [...edits], doc }] })
    }
    if (!this.editsInFlight && !this.flushScheduled) {
      // Microtask: edits of one transaction or keystroke stay in one batch.
      this.flushScheduled = true
      queueMicrotask(() => {
        this.flushScheduled = false
        void this.flushEdits()
      })
    }
  }

  private async degradedSnapshot(sid: string) {
    if (this.closed || this.paused || sid !== this.sessionId) return
    await this.resync()
    if (this.closed || sid !== this.sessionId || !this.filesSynced) return
    // Quiet again: try batches once more. One more rejection brings the degraded mode straight back.
    this.degraded = false
    this.divergeStreak = MAX_DIVERGENCES - 1
  }

  private hashOf(key: string, doc: Text) {
    const cached = this.hashCache.get(key)
    if (cached?.doc === doc) return cached.hash
    const hash = hashText(doc)
    this.hashCache.set(key, { doc, hash })
    return hash
  }

  private async flushEdits() {
    if (this.closed || this.editsInFlight) return
    this.editsInFlight = true
    try {
      while (
        this.pending.size &&
        !this.closed &&
        !this.paused &&
        !this.resyncing
      ) {
        const wait = this.lastEditStart + MIN_EDIT_GAP_MS - Date.now()
        if (wait > 0 && wait <= MIN_EDIT_GAP_MS) {
          // Stay under the server's rate limit. Edits made meanwhile coalesce.
          await this.sleep(wait)
          continue
        }
        const sid = this.sessionId
        const gen0 = this.generation
        const inc0 = this.incarnation
        const [key, entry] = this.pending.entries().next().value as [
          string,
          PendingDoc,
        ]
        // The path that the doc has now (never the one it had when the edit was typed).
        const current = this.docPaths(this.deps.getFiles())
        const path = this.resolvePath(key, current)
        if (path === undefined) {
          // The doc is gone from the tree: nothing to send. The next snapshot has the tree as it is.
          this.pending.delete(key)
          this.evictGone(current)
          continue
        }
        if (!isPathKey(key) && this.syncedPaths.get(key) !== path) {
          // Renamed (or new) since the last snapshot: the server has no such file yet, so hand it the text instead.
          this.pending.delete(key)
          await this.resync([key])
          continue
        }
        const { before } = entry
        // Never exceed the server's per-batch limits (edit count, serialized request size): send whole
        // transactions up to them (their end documents are known). A rejected batch is retried together with newer edits.
        const limit = this.limits.requestBytes
        let taken: Segment[] = []
        let count = 0
        // Path, hashes and the object around `edits`. JSON escaping can multiply the path by 6.
        let bytes = utf8Length(JSON.stringify(path)) * 2 + 200
        for (const seg of entry.segs) {
          const segBytes = this.segmentBytes(seg)
          if (
            taken.length &&
            (count + seg.edits.length > MAX_EDITS_PER_BATCH ||
              bytes + segBytes > limit)
          )
            break
          taken.push(seg)
          count += seg.edits.length
          bytes += segBytes
        }
        let restSegs = entry.segs.slice(taken.length)
        if (bytes > limit) {
          // A single transaction (a large paste) that cannot travel as a batch: bounded document sync.
          this.pending.delete(key)
          await this.resync([key])
          continue
        }
        if (count > MAX_EDITS_PER_BATCH) {
          // A single transaction larger than a batch (replace all): its intermediate documents are unknown.
          if (before) {
            this.pending.delete(key)
            await this.resync([key])
            continue
          }
          const only = taken[0]
          taken = [
            { edits: only.edits.slice(0, MAX_EDITS_PER_BATCH), doc: only.doc },
          ]
          restSegs = [
            { edits: only.edits.slice(MAX_EDITS_PER_BATCH), doc: only.doc },
            ...restSegs,
          ]
        }
        const edits = taken.flatMap(seg => seg.edits)
        const after = taken[taken.length - 1].doc
        this.pending.delete(key)
        if (restSegs.length) {
          this.pending.set(key, {
            before: before ? after : undefined,
            segs: restSegs,
          })
        }
        this.batchCount++
        const body: Record<string, unknown> = {
          doc: path,
          baseSeq: this.state.sequence,
          edits,
        }
        if (before) {
          body.hashes = {
            [path]: {
              before: this.hashOf(key, before),
              after: this.hashOf(key, after),
            },
          }
        }
        this.lastEditStart = Date.now()
        // Put the batch back in front of whatever was queued meanwhile.
        const requeue = () => {
          const newer = this.pending.get(key)
          this.pending.delete(key)
          this.pending.set(key, {
            before,
            segs: [...taken, ...(newer?.segs ?? [])],
          })
        }
        try {
          const result = await this.requestFull('POST', '/edits', body)
          // `{duplicate: true}`: the server already had this change, so only its sequence is adopted.
          this.acknowledge(sid, gen0, inc0, result)
          this.sequenceReplays = 0
          this.divergeStreak = 0
        } catch (error) {
          if (sid !== this.sessionId || error instanceof SessionStaleError) {
            // An answer from a session that is gone: its edits are covered by the new session's snapshot.
          } else if (
            error instanceof SessionHttpError &&
            error.status === 429
          ) {
            // Rejected before being applied: keep the edits, in order, and retry.
            if (!this.closed) {
              this.batchCount--
              requeue()
              await this.sleep(EDIT_RATE_LIMIT_RETRY_MS)
            }
          } else if (
            error instanceof SessionHttpError &&
            error.status === 413
          ) {
            // `edits-too-large`: the request limit is below what we measured. Use the same bounded document sync
            // as for an oversized transaction, not an error state.
            this.sequenceReplays = 0
            await this.resync([key])
          } else if (
            error instanceof SessionHttpError &&
            error.status === 409
          ) {
            const seq = error.data?.sequence
            if (
              // Only a server that does not verify hashes (it sends no incarnation) cannot tell whether the
              // batch was applied. Replaying on its word could duplicate the edit.
              !this.incarnation &&
              error.data?.code !== 'diverged' &&
              Number.isSafeInteger(seq) &&
              seq > this.state.sequence &&
              this.sequenceReplays < MAX_SEQUENCE_REPLAYS
            ) {
              // The engine moved on (barrier of a sync, an aux restart, ...) but still has everything we sent:
              // nothing is lost by sending the same edits against its sequence.
              this.sequenceReplays++
              this.raiseSequence(seq)
              requeue()
            } else {
              // Diverged (or no usable base): the editor text is the truth, so hand over a snapshot of it. The
              // batch is dropped. The snapshot is taken after the last local edit and covers it.
              this.sequenceReplays = 0
              this.divergeStreak++
              await this.resync([
                key,
                ...this.keysOfPaths(error.data?.paths, this.deps.getFiles()),
              ])
              if (this.divergeStreak >= MAX_DIVERGENCES) this.degraded = true
            }
          } else if (!this.closed && !this.recoverFrom(error)) {
            this.fail(error)
          }
        }
      }
    } finally {
      this.editsInFlight = false
      // Paused meanwhile: what is still queued is known only as text.
      if (this.paused) this.dropPending()
    }
  }

  /** Doc keys of the paths that the server named (unknown ones are taken as path keys). */
  private keysOfPaths(paths: unknown, files: SessionFile[]): string[] {
    if (!Array.isArray(paths)) return []
    const byPath = new Map<string, string>()
    for (const [key, path] of this.docPaths(files)) byPath.set(path, key)
    return paths
      .filter((p): p is string => typeof p === 'string')
      .map(p => byPath.get(p) ?? docKey(p))
  }

  /** JSON-encoded size of a segment's edits, measured once */
  private segmentBytes(seg: Segment) {
    if (seg.bytes === undefined) {
      seg.bytes = utf8Length(JSON.stringify(seg.edits)) + 1
    }
    return seg.bytes
  }

  /**
   * The server has no usable base for our edits: hand it a snapshot. `paths` (doc keys) are the docs
   * whose batches were rejected. The PUT carries the editor's current text of them, and of the docs that
   * were pending or typed meanwhile, so ShareJS lag cannot leave them out. A server that confirms it
   * applied them (`overridden`) now has exactly the editor text. The queued batches are dropped, batches
   * typed during the PUT follow it (chained from the text that was sent), and nothing else is sent.
   *
   * With an older server, the snapshot may miss edits that are still travelling to the document updater.
   * Queued edits are dropped only because a snapshot that starts after the last local edit (and after a
   * settling time that grows with consecutive rejections) covers them. Otherwise another snapshot
   * follows. A missing edit makes the next batch diverge again, and that loop is bounded by the backoff
   * here and by {@link MAX_DIVERGENCES}.
   */
  private async resync(paths: Iterable<unknown> = []) {
    const sid = this.sessionId
    this.resyncing = true
    for (const key of [...paths, ...this.pending.keys()]) {
      if (typeof key === 'string' && this.latestText.has(key))
        this.dirtyKeys.add(key)
    }
    this.pending.clear()
    try {
      for (let round = 0; ; round++) {
        const settle = Math.min(
          RESYNC_SETTLE_MS * 2 ** (round + Math.max(0, this.divergeStreak - 1)),
          MAX_RESYNC_DELAY_MS
        )
        await this.sleep(settle)
        while (this.filesInFlight && !this.closed && !this.paused) {
          await this.sleep(20)
        }
        if (this.closed || this.paused || sid !== this.sessionId) return
        const startedAt = Date.now()
        const dropped0 = this.droppedEdits
        this.deferred.clear()
        const covered = await this.syncFiles(true)
        // Typing during the snapshot: take another one that starts after it.
        if (!this.filesSynced || sid !== this.sessionId) return
        const sent = this.sentDocs
        this.sentDocs = this.sentPaths = null
        const confirmed =
          !!covered &&
          !!sent &&
          !this.omittedDocs &&
          [...sent.keys()].every(key => covered.has(key))
        if (confirmed) {
          // server text == editor text at the moment the PUT was built
          for (const [key, text] of sent) {
            if (this.latestText.get(key) === text) this.dirtyKeys.delete(key)
          }
          this.divergeStreak = 0
          this.sequenceReplays = 0
          if (this.droppedEdits === dropped0) {
            for (const [key, entry] of this.deferred) {
              this.pending.set(key, entry)
            }
            this.deferred.clear()
            this.dirtyKeys.clear()
            // A resync started outside the edit loop (degraded mode) must send them itself.
            if (this.pending.size && !this.editsInFlight) {
              queueMicrotask(() => void this.flushEdits())
            }
            return
          }
          // An edit not covered by what was sent: its text is in latestText, so send another snapshot.
          this.deferred.clear()
          continue
        }
        this.deferred.clear()
        if (this.lastEditAt <= startedAt) {
          // A server that reports nothing cannot confirm anything. The snapshot taken after the last local
          // edit is all there is, and unconfirmed texts stay dirty until an acknowledgement.
          return
        }
      }
    } finally {
      this.sentDocs = this.sentPaths = null
      this.deferred.clear()
      if (sid === this.sessionId) this.resyncing = false
    }
  }

  // ---- edit prewarming ----

  /**
   * The editor caret moved to `row`/`column` (0-based, UTF-16) of `path`. Once it rests, the engine is
   * prepared for an edit there. The cursor event that an edit itself produces is ignored.
   */
  notifyCursor(path: string, row: number, column: number) {
    if (this.closed || this.paused || this.state.status !== 'ready') return
    if (Date.now() - this.lastEditAt < CURSOR_ECHO_MS) return
    this.prewarm.notify({ doc: path, line: row, column })
  }

  private isIdleForPrewarm() {
    return (
      this.state.status === 'ready' &&
      !this.paused &&
      this.filesSynced &&
      !this.resyncing &&
      !this.editsInFlight &&
      this.pending.size === 0 &&
      this.pagesInFlight === 0 &&
      !this.state.invalidated &&
      // The foreground page of the current state has loaded.
      this.lastPageRevision >= this.state.revision
    )
  }

  private async prepare(
    position: CaretPosition,
    epoch: number
  ): Promise<PrepareResult> {
    const epoch0 = this.epoch
    const { data: result } = await this.requestFull('POST', '/prepare', {
      doc: position.doc,
      line: position.line,
      column: position.column,
      baseSeq: epoch,
    })
    if (epoch0 !== this.epoch) return { status: 'cancelled' }
    return {
      status: result?.status ?? 'skipped',
      offset: typeof result?.offset === 'number' ? result.offset : undefined,
    }
  }

  // ---- pages and sync ----

  async requestPage(
    page: number,
    pixelWidth: number,
    options: PageRequestOptions
  ): Promise<PageImage> {
    // Foreground work: a preparation waits for it (and the server cancels one that is running).
    this.pagesInFlight++
    try {
      return await this.fetchPage(page, pixelWidth, options)
    } finally {
      this.pagesInFlight--
      if (this.pagesInFlight === 0) this.prewarm.kick()
    }
  }

  private async fetchPage(
    page: number,
    pixelWidth: number,
    {
      signal,
      revision,
      dark,
      format,
      have,
      discover,
      epoch,
    }: PageRequestOptions
  ): Promise<PageImage> {
    let rev = revision
    let recovered = false
    const epoch0 = this.epoch
    const gen0 = this.generation
    // The revision belongs to an epoch that is already gone.
    if (epoch !== undefined && epoch !== epoch0) throw new SessionStaleError()
    const assertCurrent = () => {
      if (this.closed || this.suspended || this.epoch !== epoch0) {
        throw new SessionStaleError()
      }
    }
    for (let attempt = 0; ; attempt++) {
      assertCurrent()
      const sid = this.sessionId
      const url = `${this.base}/page/${page}?rev=${Math.max(0, rev - this.revOffset)}&gen=${gen0}&w=${pixelWidth}&dark=${dark ? 1 : 0}${format === 'png' ? '&format=png' : ''}${discover ? '&discover=1' : ''}${have ? `&have=${encodeURIComponent(have)}` : ''}`
      const response = await this.fetchImpl(url, {
        credentials: 'same-origin',
        signal,
      })
      this.observeResponseGeneration(sid, response)
      assertCurrent()
      if (response.status === 409 && attempt < 3) {
        // Stale revision: use the newest one that the session has seen.
        const body = await response.json().catch(() => null)
        if (
          sid === this.sessionId &&
          !this.observeIncarnation(body?.incarnation)
        )
          throw new SessionStaleError()
        if (typeof body?.generation === 'number') {
          this.observeGeneration(body.generation)
          assertCurrent()
        }
        const latest = this.state.revision
        if (latest === rev) {
          await this.sleep(150)
          assertCurrent()
        }
        rev = Math.max(this.state.revision, latest)
        continue
      }
      if (response.status === 410 && !recovered) {
        // The server forgot the session: start a new one and retry once against it, instead of failing
        // the page.
        const restarted =
          sid === this.sessionId &&
          !this.closed &&
          this.recoverFrom(new SessionHttpError(410, 'no session'), sid)
        if (this.suspended) throw new SessionStaleError()
        if (restarted || sid !== this.sessionId) {
          if (await this.waitForState(signal)) {
            recovered = true
            rev = Math.max(rev, this.state.revision)
            // The new session is another epoch: the caller asks again with its revision.
            throw new SessionStaleError()
          }
        }
      }
      if (!response.ok) {
        throw new SessionHttpError(
          response.status,
          `Page request failed (${response.status})`
        )
      }
      const bytes = await response.arrayBuffer()
      // Reject answers of a replaced session or generation even after the body arrived.
      assertCurrent()
      const header = response.headers.get('X-TP-Generation')
      if (header !== null && Number(header) !== gen0)
        throw new SessionStaleError()
      const incHeader = response.headers.get('X-TP-Incarnation')
      if (incHeader && this.incarnation && incHeader !== this.incarnation)
        throw new SessionStaleError()
      const mime = (response.headers.get('Content-Type') ?? '')
        .split(';')[0]
        .trim()
      const bounds = parseHeader<PageBounds>(response, 'X-TP-Bounds')
      if (!bounds) throw new Error('Missing page bounds')
      const shownEngine = Number(response.headers.get('X-TP-Revision'))
      const revisionShown = Number.isFinite(shownEngine)
        ? this.revOffset + shownEngine
        : undefined
      if (revisionShown !== undefined) {
        this.lastPageRevision = Math.max(this.lastPageRevision, revisionShown)
      }
      const etag = response.headers.get('X-TP-Etag') ?? undefined
      const unchanged = response.headers.get('X-TP-Unchanged') === '1'
      let links: PageLink[] | undefined = parseHeader<PageLink[]>(
        response,
        'X-TP-Links'
      )
      if (response.headers.get('X-TP-Links-Truncated') === '1') {
        // The header could not hold them all. An unchanged page keeps the links it has.
        links = unchanged
          ? undefined
          : await this.fetchLinks(page, shownEngine, signal)
        assertCurrent()
      }
      return {
        mime,
        bytes,
        bounds,
        epoch: epoch0,
        ...(links ? { links } : unchanged ? {} : { links: [] }),
        ...(revisionShown !== undefined ? { revision: revisionShown } : {}),
        ...(etag ? { etag } : {}),
        ...(unchanged ? { unchanged } : {}),
      }
    }
  }

  /** Links of the page at the revision it was served (the page header is too small for them). */
  private async fetchLinks(
    page: number,
    engineRevision: number,
    signal?: AbortSignal
  ): Promise<PageLink[]> {
    try {
      const rev = Number.isFinite(engineRevision)
        ? `?rev=${engineRevision}`
        : ''
      const response = await this.fetchImpl(
        `${this.base}/page/${page}/meta${rev}`,
        {
          credentials: 'same-origin',
          signal,
        }
      )
      if (!response.ok) return []
      const meta = await response.json()
      return Array.isArray(meta?.links) ? (meta.links as PageLink[]) : []
    } catch {
      return []
    }
  }

  /** Resolves true once the session has a `state` (after a restart). */
  private waitForState(signal?: AbortSignal): Promise<boolean> {
    return new Promise(resolve => {
      let timer: ReturnType<typeof setTimeout> | undefined
      let unsubscribe = () => {}
      const finish = (ok: boolean) => {
        clearTimeout(timer)
        unsubscribe()
        signal?.removeEventListener('abort', onAbort)
        resolve(ok)
      }
      const onAbort = () => finish(false)
      const check = () => {
        if (this.closed || this.state.status === 'error') return finish(false)
        if (!this.awaitingState) return finish(true)
      }
      unsubscribe = this.subscribe(check)
      signal?.addEventListener('abort', onAbort)
      timer = setTimeout(() => finish(false), 15_000)
      check()
    })
  }

  async inverse(
    page: number,
    x: number,
    y: number,
    shown?: ShownImage
  ): Promise<InverseResult> {
    const epoch0 = this.epoch
    // The click was made on an image of another epoch: its coordinates mean nothing now.
    if (shown && shown.epoch !== epoch0) throw new SessionStaleError()
    const view = shown?.revision ?? this.state.revision
    const { data } = await this.requestFull('POST', '/inverse', {
      rev: Math.max(0, view - this.revOffset),
      gen: this.generation,
      page,
      x,
      y,
    })
    if (this.epoch !== epoch0) throw new SessionStaleError()
    return data
  }

  async forward(
    file: string,
    line: number,
    column?: number
  ): Promise<ForwardResult> {
    // No engine work for a pane nobody sees, a suspended session or a frozen one (its text is out of date as well).
    if (this.closed || this.paused || this.frozen) throw new SessionStaleError()
    const epoch0 = this.epoch
    const { data } = await this.requestFull('POST', '/forward', {
      file,
      line,
      column,
    })
    if (this.epoch !== epoch0) throw new SessionStaleError()
    return data
  }

  // ---- lifecycle ----

  private fail(error: unknown) {
    const message =
      (error as SessionHttpError)?.data?.message ??
      (error instanceof Error ? error.message : 'Request failed')
    const code = (error as SessionHttpError)?.data?.code
    this.setState({
      status: 'error',
      error: String(message),
      errorCode: isLimitCode(code) ? code : undefined,
    })
  }

  /**
   * A 410 means that the server forgot our session: start a new one. Returns whether the error was
   * handled (no error state should be shown).
   */
  private recoverFrom(error: unknown, sid = this.sessionId): boolean {
    if (!(error instanceof SessionHttpError) || error.status !== 410) {
      return false
    }
    // A suspended session is not replaced until there is visible demand.
    if (sid === this.sessionId && !this.closed && !this.paused) {
      this.restart()
    }
    return true
  }

  /**
   * Silently replaces the server session: new id, new event stream, files uploaded again. State (page
   * count, sizes, revision) is kept so that the displayed pages stay until newer ones arrive. Bounded
   * per time window.
   */
  private restart(count = true) {
    if (this.closed) return
    const now = Date.now()
    this.restarts = this.restarts.filter(t => now - t < AUTO_RESTART_WINDOW_MS)
    if (count && this.restarts.length >= MAX_AUTO_RESTARTS) {
      this.setState({ status: 'error', error: 'The preview session ended' })
      this.teardown()
      return
    }
    if (count) this.restarts.push(now)
    clearTimeout(this.reconnectTimer)
    clearTimeout(this.filesTimer)
    clearTimeout(this.degradedTimer)
    this.degradedTimer = undefined
    this.cancelSleeps()
    this.source?.close()
    this.source = null
    // Dirty and unacknowledged texts survive: the new session's snapshot carries them.
    this.dropPending()
    this.clearKnownTexts()
    this.hashCache.clear()
    this.prewarm.cancel()
    this.lastPageRevision = -1
    this.revOffset = this.state.revision
    this.sessionId = uuid()
    this.generation = 0
    this.incarnation = ''
    this.superseded = []
    this.treeDirty = false
    this.divergeStreak = 0
    this.degraded = false
    this.needsSnapshot = false
    this.sequenceReplays = 0
    this.awaitingState = true
    this.filesSynced = false
    this.lastFilesKey = ''
    this.reconnects = 0
    this.resyncing = false
    this.setState({
      status: 'connecting',
      sequence: 0,
      generation: 0,
      incarnation: undefined,
      epoch: this.epoch,
      invalidated: false,
      error: undefined,
    })
    this.connect()
    void this.syncFiles(true)
  }

  /**
   * The server closed the session for inactivity or to make room. Do not compete for an engine again
   * until the user shows interest in a visible tab. The pages on screen stay as they are.
   */
  private suspend(reason: 'idle' | 'evicted') {
    if (this.closed) return
    clearTimeout(this.reconnectTimer)
    clearTimeout(this.filesTimer)
    clearTimeout(this.degradedTimer)
    this.degradedTimer = undefined
    // Delayed retries (PUT/aux busy backoff, edit retries, page retries, resync settling) end here.
    this.suspended = reason
    this.cancelSleeps()
    this.source?.close()
    this.source = null
    this.dropPending()
    this.prewarm.cancel()
    this.filesSynced = false
    this.needsSnapshot = false
    this.setState({ status: 'suspended', error: undefined })
  }

  /**
   * Visible demand (an edit, or the user working in the preview) reopens a suspended session. In a
   * hidden tab it waits until the tab is shown again.
   */
  demand() {
    if (!this.suspended || this.closed || this.hidden || this.frozen) return
    if (!this.visible()) {
      this.wantResume = true
      if (!this.visibilityListener && typeof document !== 'undefined') {
        this.visibilityListener = () => {
          if (this.wantResume && this.visible()) this.demand()
        }
        document.addEventListener('visibilitychange', this.visibilityListener)
      }
      return
    }
    this.unwatchVisibility()
    this.suspended = null
    this.restart(false)
  }

  private unwatchVisibility() {
    this.wantResume = false
    if (this.visibilityListener) {
      document.removeEventListener('visibilitychange', this.visibilityListener)
      this.visibilityListener = undefined
    }
  }

  private teardown() {
    this.unwatchVisibility()
    this.closed = true
    clearTimeout(this.reconnectTimer)
    clearTimeout(this.filesTimer)
    clearTimeout(this.degradedTimer)
    this.cancelSleeps()
    this.source?.close()
    this.source = null
    this.pending.clear()
    this.releaseAllUnacked()
    this.prewarm.dispose()
  }

  /**
   * The page goes into the back/forward cache (`pagehide` with `persisted`): free the server's engine
   * now, but keep the client state (dirty and unacknowledged texts, file tree, pages on screen).
   * Nothing runs until {@link resumeFromPageCache}.
   */
  suspendForPageCache() {
    if (this.closed || this.frozen) return
    if (this.state.status === 'error' || this.state.status === 'replaced') {
      this.frozen = true
      return
    }
    this.frozen = true
    this.frozenByUs = false
    if (this.suspended || this.startPending) return // no server session is open
    this.frozenByUs = true
    this.sendClose()
    this.suspend('idle')
  }

  /** The page came back from the back/forward cache: a fresh server session gets one snapshot with the kept texts. */
  resumeFromPageCache() {
    if (this.closed || !this.frozen) return
    this.frozen = false
    if (!this.frozenByUs) return
    this.frozenByUs = false
    this.demand()
  }

  close() {
    if (this.closed) return
    this.teardown()
    this.sendClose()
  }

  private sendClose() {
    try {
      void this.fetchImpl(`${this.base}/close`, {
        method: 'POST',
        keepalive: true,
        credentials: 'same-origin',
        headers: {
          'Content-Type': 'application/json',
          'X-CSRF-Token': this.deps.csrfToken,
        },
        body: '{}',
      }).catch(() => {})
    } catch {
      // Best effort: idle sessions are evicted by the server.
    }
  }

  private request(method: 'POST' | 'PUT', path: string, body: unknown) {
    return this.requestFull(method, path, body).then(result => result.data)
  }

  /**
   * A response carries the incarnation and generation that it was produced in. A newer generation
   * means that the engine restarted before the SSE event arrived, and another incarnation means that
   * the server recreated the session. Throws {@link SessionStaleError} for an incarnation we already left.
   */
  private observeResponseGeneration(sid: string, response: Response) {
    if (sid !== this.sessionId) return undefined
    const incarnation = response.headers.get('X-TP-Incarnation')
    if (incarnation && !this.observeIncarnation(incarnation))
      throw new SessionStaleError()
    const header = response.headers.get('X-TP-Generation')
    if (header === null) return undefined
    const generation = Number(header)
    if (!Number.isSafeInteger(generation)) return undefined
    this.observeGeneration(generation)
    return generation
  }

  private async requestFull(
    method: 'POST' | 'PUT',
    path: string,
    body: unknown
  ): Promise<{ data: any; generation?: number; incarnation?: string }> {
    const sid = this.sessionId
    const response = await this.fetchImpl(`${this.base}${path}`, {
      method,
      credentials: 'same-origin',
      headers: {
        'Content-Type': 'application/json',
        'X-CSRF-Token': this.deps.csrfToken,
      },
      body: JSON.stringify(body),
    })
    let data: any = null
    try {
      data = await response.json()
    } catch {
      // empty body
    }
    // The answer of a PUT /files is itself the snapshot of whatever incarnation produced it.
    const incarnation =
      response.headers.get('X-TP-Incarnation') ||
      (typeof data?.incarnation === 'string' && data.incarnation
        ? data.incarnation
        : undefined)
    if (
      sid === this.sessionId &&
      incarnation &&
      !this.observeIncarnation(
        incarnation,
        method === 'PUT' && path === '/files'
      )
    ) {
      throw new SessionStaleError()
    }
    const generation = this.observeResponseGeneration(sid, response)
    if (!response.ok) {
      const error = new SessionHttpError(
        response.status,
        data?.message ?? `Request failed (${response.status})`,
        data
      )
      if (
        response.status === 410 &&
        (path === '/inverse' || path === '/forward')
      ) {
        this.recoverFrom(error, sid)
      }
      throw error
    }
    return { data, generation, incarnation }
  }
}

function utf8Length(string: string) {
  let bytes = 0
  for (let i = 0; i < string.length; i++) {
    const c = string.charCodeAt(i)
    if (c < 0x80) bytes += 1
    else if (c < 0x800) bytes += 2
    else if (c >= 0xd800 && c < 0xdc00 && i + 1 < string.length) {
      bytes += 4
      i++
    } else bytes += 3
  }
  return bytes
}

function parseHeader<T>(response: Response, name: string): T | undefined {
  const value = response.headers.get(name)
  if (!value) return undefined
  try {
    return JSON.parse(value) as T
  } catch {
    return undefined
  }
}
