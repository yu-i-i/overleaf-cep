import Settings from '@overleaf/settings'
import logger from '@overleaf/logger'
import { fetchNothing } from '@overleaf/fetch-utils'

// The result has already been committed. A notification failure must never
// change that result or cause the worker to retry a completed transfer.
export async function notifyStatusChanged(job) {
  try {
    const { url, user, pass } = Settings.apis.web
    await fetchNothing(
      new URL(
        `project/${job.projectId}/nextcloud/status-changed`,
        url.replace(/\/?$/, '/')
      ),
      {
        method: 'POST',
        basicAuth: { user, password: pass },
        json: { userId: String(job.userId) },
        redirect: 'error',
        signal: AbortSignal.timeout(3000),
      }
    )
  } catch (err) {
    logger.warn(
      { type: err.name },
      'Could not notify editor of Nextcloud status change'
    )
  }
}
