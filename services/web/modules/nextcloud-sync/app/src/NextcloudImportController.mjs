import { expressify } from '@overleaf/promise-utils'
import logger from '@overleaf/logger'
import SessionManager from '../../../../app/src/Features/Authentication/SessionManager.mjs'
import { parseReq, z } from '../../../../app/src/infrastructure/Validation.mjs'
import { safeSegment, SyncError } from '@overleaf/nextcloud-sync/protocol'
import { DavError } from '@overleaf/nextcloud-sync/http'
import { browse, importProject } from './NextcloudImport.mjs'

const sourcePath = z.string().max(1024).refine((value) => value === '' || value.split('/').every(safeSegment))
const account = z.object({ server: z.string().max(2048), uid: z.string().max(1024) })
const listingSchema = z.object({ query: account.extend({ folder: sourcePath }) })
const importSchema = z.object({ body: account.extend({
  source: sourcePath.refine(Boolean),
  id: z.string().min(1).max(1024),
  kind: z.enum(['folder', 'zip']),
  etag: z.string().max(1024).optional(),
}) })
const errors = new Set(['auth', 'changed', 'folder-missing', 'invalid-path', 'empty-folder', 'too-large', 'too-many', 'listing', 'listing-too-large', 'timeout'])

function handle(schema, action) {
  return expressify(async (req, res) => {
    res.set('Cache-Control', 'no-store')
    const parsed = parseReq(req, schema)
    try {
      await action(parsed, res, SessionManager.getLoggedInUserId(req.session))
    } catch (err) {
      if (err instanceof SyncError && errors.has(err.code)) {
        return res.status(err.code === 'auth' ? 403 : ['too-large', 'too-many', 'listing-too-large'].includes(err.code) ? 413 : 409).json({ code: err.code })
      }
      if (err instanceof DavError && [401, 403, 404, 412, 413, 423, 429].includes(err.status)) {
        const code = { 401: 'auth', 403: 'permission', 404: 'changed', 412: 'changed', 413: 'too-large', 423: 'locked', 429: 'rate-limited' }[err.status]
        return res.status(err.status).json({ code })
      }
      const causes = new Set()
      for (let cause = err; cause && !causes.has(cause); cause = cause.cause) {
        causes.add(cause)
        if (['ZipContentsTooLargeError', 'TooManyFilesError'].includes(cause.constructor?.name) ||
            ['ZipContentsTooLargeError', 'TooManyFilesError'].includes(cause.name))
          return res.status(413).json({ code: 'too-large' })
      }
      // Do not log HTTP credentials, archive contents or external file names.
      logger.warn({ type: err.name }, 'Nextcloud import failed')
      return res.status(500).json({ code: 'error' })
    }
  })
}

export default {
  browse: handle(listingSchema, async ({ query }, res, userId) => {
    res.json(await browse(userId, query))
  }),
  import: handle(importSchema, async ({ body }, res, userId) => {
    res.json(await importProject(userId, body))
  }),
}
