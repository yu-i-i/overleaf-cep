export type FollowTarget = {
  row: number
  column: number
  docId?: string | null
}

export type CursorFollowerOptions = {
  /** Runs one forward sync. Never called concurrently. */
  run: (target: FollowTarget) => Promise<unknown>
  /** Quiet time after the last cursor change before a sync is started. */
  debounceMs?: number
  /** How long following stays off after `suspend()`. */
  suspendMs?: number
  now?: () => number
}

/**
 * Debounces and coalesces cursor changes into forward syncs. At most one sync
 * is in flight, because the preview engine has a single request slot. While it
 * runs, only the latest cursor position is kept and sent afterwards. Following
 * is suspended for a while after the user scrolls or zooms the preview.
 */
export class CursorFollower {
  private latest: FollowTarget | null = null
  private lastSent: FollowTarget | null = null
  private timer: ReturnType<typeof setTimeout> | undefined
  private inFlight = false
  private suspendedUntil = 0
  private disposed = false
  private readonly debounceMs: number
  private readonly suspendMs: number
  private readonly now: () => number

  constructor(private readonly options: CursorFollowerOptions) {
    this.debounceMs = options.debounceMs ?? 150
    this.suspendMs = options.suspendMs ?? 1500
    this.now = options.now ?? (() => Date.now())
  }

  /** A new cursor position (only the latest one matters). */
  notify(target: FollowTarget) {
    if (this.disposed) return
    this.latest = target
    clearTimeout(this.timer)
    this.timer = setTimeout(() => this.fire(), this.debounceMs)
  }

  /** The user scrolled, zoomed or jumped in the preview: leave the view alone. */
  suspend() {
    this.suspendedUntil = this.now() + this.suspendMs
  }

  /** Forgets the pending cursor position and its timer (the pane is hidden). A running sync is not interrupted. */
  cancel() {
    clearTimeout(this.timer)
    this.timer = undefined
    this.latest = null
  }

  dispose() {
    this.disposed = true
    clearTimeout(this.timer)
    this.latest = null
  }

  private fire() {
    if (this.disposed || !this.latest) return
    if (this.now() < this.suspendedUntil) {
      // Drop it: the user is looking at something else.
      this.latest = null
      return
    }
    if (this.inFlight) return // sent when the running one finishes
    const target = this.latest
    this.latest = null
    if (
      this.lastSent &&
      this.lastSent.docId === target.docId &&
      this.lastSent.row === target.row &&
      this.lastSent.column === target.column
    ) {
      return
    }
    this.lastSent = target
    this.inFlight = true
    Promise.resolve()
      .then(() => this.options.run(target))
      .catch(() => {})
      .finally(() => {
        this.inFlight = false
        if (this.latest && !this.disposed) {
          clearTimeout(this.timer)
          this.fire()
        }
      })
  }
}
