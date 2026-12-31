/**
 * Cursor-guided edit preparation (see services/live-preview/VIEWER.md, `POST /prepare`).
 *
 * While nothing else is going on, the engine replays the document up to a checkpoint just before the
 * caret. The first key typed after a caret jump in a long document then avoids a cold replay (27 pages,
 * mid-document: 1069 ms without, 67 ms with). Scheduling follows the VS Code extension: wait until the
 * cursor has rested for `delayMs` and the foreground page has loaded, never run ahead of edits or page
 * requests, and remember what is prepared (a bounded cache per edit epoch and 64-byte position bucket).
 */

export type CaretPosition = {
  /** path of the document relative to the project root */
  doc: string
  /** 0-based line */
  line: number
  /** 0-based UTF-16 column (the server converts it to the UTF-8 byte offset the engine wants) */
  column: number
}

export type PrepareStatus =
  | 'ready'
  | 'cached'
  | 'skipped'
  | 'cancelled'
  | 'busy'
  | 'stale'
  | 'rate-limited'
  | 'timeout'

export type PrepareResult = { status: PrepareStatus; offset?: number }

export const PREWARM_DELAY_MS = 200
export const PREWARM_RETRY_MS = 400
export const PREWARM_MAX_ATTEMPTS = 3
export const PREWARM_CACHE_SIZE = 16
/** The engine aligns its checkpoints to 64 source bytes. Columns are a close enough stand-in before sending. */
export const PREWARM_BUCKET = 64

type Options = {
  delayMs?: number
  retryMs?: number
  /** nothing in flight (edits, page requests) and the foreground page of the current state is loaded */
  isIdle: () => boolean
  /** current edit epoch (the engine's barrier sequence): a new one invalidates everything prepared */
  epoch: () => number
  send: (position: CaretPosition, epoch: number) => Promise<PrepareResult>
}

export class EditPrewarmer {
  private timer: ReturnType<typeof setTimeout> | undefined
  private position: CaretPosition | null = null
  private attempts = 0
  private sending = false
  private disposed = false
  private cache = new Map<string, true>()
  /** an edit or a newer cursor position retired the request that is in flight */
  private generation = 0
  private readonly delayMs: number
  private readonly retryMs: number

  constructor(private options: Options) {
    this.delayMs = options.delayMs ?? PREWARM_DELAY_MS
    this.retryMs = options.retryMs ?? PREWARM_RETRY_MS
  }

  private key(position: CaretPosition, epoch: number) {
    return `${position.doc}\0${epoch}\0${position.line}\0${Math.floor(position.column / PREWARM_BUCKET)}`
  }

  /** The caret moved (or was placed): prepare for an edit there once it rests. */
  notify(position: CaretPosition) {
    if (this.disposed) return
    this.position = position
    this.attempts = 0
    this.generation++
    this.arm(this.delayMs)
  }

  /** An edit was typed (or foreground work started): drop the pending preparation. */
  cancel() {
    this.generation++
    this.position = null
    clearTimeout(this.timer)
    this.timer = undefined
  }

  /** Foreground work finished: a preparation that waited for it may go now. */
  kick() {
    if (this.disposed || !this.position || this.timer || this.sending) return
    this.arm(0)
  }

  dispose() {
    this.disposed = true
    this.cancel()
  }

  private arm(ms: number) {
    clearTimeout(this.timer)
    this.timer = setTimeout(() => {
      this.timer = undefined
      void this.run()
    }, ms)
  }

  private async run() {
    const position = this.position
    if (this.disposed || !position || this.sending) return
    if (!this.options.isIdle()) return // kick() resumes when the foreground work is done
    const epoch = this.options.epoch()
    const key = this.key(position, epoch)
    if (this.cache.has(key)) return
    const generation = this.generation
    this.sending = true
    let result: PrepareResult | undefined
    try {
      result = await this.options.send(position, epoch)
    } catch {
      // best effort: a failed preparation only costs the cold first key
    } finally {
      this.sending = false
    }
    if (this.disposed || generation !== this.generation) return
    if (result?.status === 'ready' || result?.status === 'cached') {
      this.remember(key)
      return
    }
    // The engine was busy, cancelled the request (foreground work arrived) or skipped it (no usable state yet): retry a few times later.
    if (
      (result?.status === 'busy' ||
        result?.status === 'cancelled' ||
        result?.status === 'skipped') &&
      ++this.attempts < PREWARM_MAX_ATTEMPTS
    ) {
      this.arm(this.retryMs)
    }
  }

  private remember(key: string) {
    this.cache.delete(key)
    this.cache.set(key, true)
    if (this.cache.size > PREWARM_CACHE_SIZE) {
      this.cache.delete(this.cache.keys().next().value as string)
    }
  }
}
