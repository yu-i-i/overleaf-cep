// The general message delete has no author check, so reviewers must not use it
import { beforeEach, describe, expect, it, vi } from 'vitest'
import sinon from 'sinon'

const APP = '../../../../../app/src'

describe('TrackChanges message delete route', function () {
  beforeEach(async function (ctx) {
    vi.resetModules()

    ctx.AuthorizationMiddleware = {
      blockRestrictedUserFromProject: sinon.stub(),
      ensureUserCanReadProject: sinon.stub(),
      ensureUserCanWriteProjectContent: sinon.stub(),
      ensureUserCanWriteOrReviewProjectContent: sinon.stub(),
      ensureUserCanDeleteOrResolveThread: sinon.stub(),
    }
    ctx.controller = { deleteMessage: sinon.stub() }
    vi.doMock(
      `${APP}/Features/Authorization/AuthorizationMiddleware.mjs`,
      () => ({
        default: ctx.AuthorizationMiddleware,
      })
    )
    vi.doMock('../../../app/src/TrackChangesController.mjs', () => ({
      default: ctx.controller,
    }))

    ctx.router = (
      await import('../../../app/src/TrackChangesRouter.mjs')
    ).default
  })

  it('is limited to users who can write project content', function (ctx) {
    const webRouter = {
      get: sinon.stub(),
      post: sinon.stub(),
      delete: sinon.stub(),
    }
    ctx.router.apply(webRouter)

    const path = '/project/:project_id/thread/:thread_id/messages/:message_id'
    const route = webRouter.delete.args.find(args => args[0] === path)
    expect(route).to.deep.equal([
      path,
      ctx.AuthorizationMiddleware.blockRestrictedUserFromProject,
      ctx.AuthorizationMiddleware.ensureUserCanWriteProjectContent,
      ctx.controller.deleteMessage,
    ])
  })
})
