// A pass already checked the worker's credentials and membership at startup.
// Read-only operations can reuse that observation briefly; mutations always
// require a fresh check. The independent lease heartbeat remains active.
const READ_CHECK_INTERVAL_MS = 5000

export function createWorkerGuard(check, checkActive, now = () => performance.now()) {
  let lastChecked = now()
  return async (force = true) => {
    checkActive()
    const started = now()
    if (!force && started - lastChecked < READ_CHECK_INTERVAL_MS) return
    lastChecked = -Infinity
    await check()
    checkActive()
    lastChecked = started
  }
}
