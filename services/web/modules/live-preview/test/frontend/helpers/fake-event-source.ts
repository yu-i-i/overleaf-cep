export class FakeEventSource {
  static instances: FakeEventSource[] = []
  readyState = 1
  onerror: (() => void) | null = null
  listeners = new Map<string, Array<(e: any) => void>>()
  closed = false
  constructor(
    public url: string,
    public init?: any
  ) {
    FakeEventSource.instances.push(this)
  }
  addEventListener(name: string, fn: (e: any) => void) {
    this.listeners.set(name, [...(this.listeners.get(name) ?? []), fn])
  }
  close() {
    this.closed = true
    this.readyState = 2
  }
  /** A native EventSource transport error: a data-less `error` Event, then onerror. */
  transportError(autoReconnect = true) {
    this.readyState = autoReconnect ? 0 : 2
    for (const fn of this.listeners.get('error') ?? []) fn({})
    this.onerror?.()
  }
  /** The (re)connection succeeded. */
  open() {
    this.readyState = 1
    for (const fn of this.listeners.get('open') ?? []) fn({})
  }
  emit(name: string, data: unknown = {}) {
    for (const fn of this.listeners.get(name) ?? [])
      fn({ data: JSON.stringify(data) })
  }
}
