import { timingSafeEqual } from 'node:crypto'
import express from 'express'
import { importRequest } from './Import.mjs'

export function applyRoutes(app, store, { user, pass }, shutdown) {
  if (!user || !pass)
    throw new Error('Configure WEB_API_USER and WEB_API_PASSWORD')
  const expected = Buffer.from(
    'Basic ' + Buffer.from(user + ':' + pass).toString('base64')
  )

  function authenticate(req, res, next) {
    const actual = Buffer.from(req.get('Authorization') || '')
    if (
      actual.length !== expected.length ||
      !timingSafeEqual(actual, expected)
    ) {
      return res.sendStatus(401)
    }
    next()
  }

  async function queue(req, res, next) {
    const { projectId } = req.params
    const { linkId, action, folderConflictId } = req.body ?? {}
    if (
      !/^[a-f0-9]{24}$/i.test(projectId) ||
      typeof linkId !== 'string' ||
      !/^[a-f0-9]{8}(-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(linkId) ||
      !['sync', 'resume', 'new-folder', 'overwrite-folder', 'rename-folder'].includes(action) ||
      (['overwrite-folder', 'rename-folder'].includes(action) &&
        (typeof folderConflictId !== 'string' || !/^[a-f0-9]{64}$/.test(folderConflictId)))
    ) {
      return res.sendStatus(400)
    }
    try {
      await store.queue({ linkId }, projectId, action, folderConflictId)
      res.sendStatus(202)
    } catch (err) {
      if (err.code === 'changed') return res.sendStatus(409)
      next(err)
    }
  }

  app.get('/status', (_req, res) =>
    res.json({ status: 'nextcloud-sync is up' })
  )
  app.post(
    '/project/:projectId/sync',
    authenticate,
    express.json({ limit: '1kb' }),
    queue
  )
  app.post(
    '/import/:operation',
    authenticate,
    express.json({ limit: '16kb' }),
    async (req, res, next) => {
      try {
        await importRequest(store, req.params.operation, req.body, res, shutdown)
      } catch {
        // Do not expose HTTP errors containing Nextcloud credentials.
        next(new Error('Nextcloud import request failed'))
      }
    }
  )
}
