// Reviewers delete their own comment messages through a separate route
import { beforeEach, describe, expect, it, vi } from 'vitest'
import sinon from 'sinon'

const APP = '../../../../../app/src'

class RequestFailedError extends Error {
  constructor(status) {
    super('request failed')
    this.response = { status }
  }
}

describe('TrackChanges own messages', function () {
  beforeEach(async function (ctx) {
    vi.resetModules()

    ctx.userId = 'aaaaaaaaaaaaaaaaaaaaaaaa'
    ctx.req = {
      params: {
        project_id: 'bbbbbbbbbbbbbbbbbbbbbbbb',
        thread_id: 'cccccccccccccccccccccccc',
        message_id: 'dddddddddddddddddddddddd',
      },
      session: {},
    }
    ctx.res = { sendStatus: sinon.stub() }
    ctx.next = sinon.stub()

    ctx.ChatApiHandler = {
      promises: {
        getThreadMessage: sinon.stub().resolves({ user_id: ctx.userId }),
        deleteUserMessage: sinon.stub().resolves(),
      },
    }
    ctx.EditorRealTimeController = { emitToRoom: sinon.stub() }
    ctx.HttpErrorHandler = { forbidden: sinon.stub(), notFound: sinon.stub() }
    ctx.AuthorizationMiddleware = {
      blockRestrictedUserFromProject: sinon.stub(),
      ensureUserCanReadProject: sinon.stub(),
      ensureUserCanWriteProjectContent: sinon.stub(),
      ensureUserCanWriteOrReviewProjectContent: sinon.stub(),
      ensureUserCanDeleteOrResolveThread: sinon.stub(),
    }

    const mock = (path, value) => vi.doMock(path, () => ({ default: value }))
    mock(`${APP}/Features/Chat/ChatApiHandler.mjs`, ctx.ChatApiHandler)
    mock(`${APP}/Features/Chat/ChatManager.mjs`, {})
    mock(
      `${APP}/Features/Editor/EditorRealTimeController.mjs`,
      ctx.EditorRealTimeController
    )
    mock(`${APP}/Features/Authentication/SessionManager.mjs`, {
      getLoggedInUserId: () => ctx.userId,
    })
    mock(`${APP}/Features/User/UserInfoManager.mjs`, {})
    mock(`${APP}/Features/User/UserInfoController.mjs`, {})
    mock(`${APP}/Features/Docstore/DocstoreManager.mjs`, {})
    mock(`${APP}/Features/DocumentUpdater/DocumentUpdaterHandler.mjs`, {})
    mock(`${APP}/Features/Collaborators/CollaboratorsGetter.mjs`, {})
    mock(`${APP}/Features/Errors/HttpErrorHandler.mjs`, ctx.HttpErrorHandler)
    mock(
      `${APP}/Features/Authorization/AuthorizationMiddleware.mjs`,
      ctx.AuthorizationMiddleware
    )
    vi.doMock(`${APP}/models/Project.mjs`, () => ({ Project: {} }))
    vi.doMock('@overleaf/fetch-utils', () => ({ RequestFailedError }))

    ctx.controller = (
      await import('../../../app/src/TrackChangesController.mjs')
    ).default
    ctx.router = (
      await import('../../../app/src/TrackChangesRouter.mjs')
    ).default
  })

  function deleteOwnMessage(ctx) {
    return ctx.controller.deleteOwnMessage(ctx.req, ctx.res, ctx.next)
  }

  function expectNothingDeleted(ctx) {
    expect(ctx.ChatApiHandler.promises.deleteUserMessage.called).to.equal(false)
    expect(ctx.EditorRealTimeController.emitToRoom.called).to.equal(false)
    expect(ctx.res.sendStatus.called).to.equal(false)
    expect(ctx.next.called).to.equal(false)
  }

  it('routes to the controller for writers and reviewers', function (ctx) {
    const webRouter = {
      get: sinon.stub(),
      post: sinon.stub(),
      delete: sinon.stub(),
    }
    ctx.router.apply(webRouter)

    const path =
      '/project/:project_id/thread/:thread_id/own-messages/:message_id'
    const route = webRouter.delete.args.find(args => args[0] === path)
    expect(route).to.deep.equal([
      path,
      ctx.AuthorizationMiddleware.blockRestrictedUserFromProject,
      ctx.AuthorizationMiddleware.ensureUserCanWriteOrReviewProjectContent,
      ctx.controller.deleteOwnMessage,
    ])
    expect(route[3]).to.be.a('function')
  })

  it('deletes the message of the logged-in user', async function (ctx) {
    await deleteOwnMessage(ctx)

    const { project_id, thread_id, message_id } = ctx.req.params
    sinon.assert.calledOnceWithExactly(
      ctx.ChatApiHandler.promises.getThreadMessage,
      project_id,
      thread_id,
      message_id
    )
    sinon.assert.calledOnceWithExactly(
      ctx.ChatApiHandler.promises.deleteUserMessage,
      project_id,
      thread_id,
      ctx.userId,
      message_id
    )
    sinon.assert.calledOnceWithExactly(
      ctx.EditorRealTimeController.emitToRoom,
      project_id,
      'delete-message',
      thread_id,
      message_id
    )
    sinon.assert.calledOnceWithExactly(ctx.res.sendStatus, 204)
    expect(ctx.next.called).to.equal(false)
  })

  it("refuses to delete someone else's message", async function (ctx) {
    ctx.ChatApiHandler.promises.getThreadMessage.resolves({
      user_id: 'eeeeeeeeeeeeeeeeeeeeeeee',
    })

    await deleteOwnMessage(ctx)

    sinon.assert.calledOnceWithExactly(
      ctx.HttpErrorHandler.forbidden,
      ctx.req,
      ctx.res
    )
    expectNothingDeleted(ctx)
  })

  it('answers 404 for a missing message', async function (ctx) {
    ctx.ChatApiHandler.promises.getThreadMessage.rejects(
      new RequestFailedError(404)
    )

    await deleteOwnMessage(ctx)

    sinon.assert.calledOnceWithExactly(
      ctx.HttpErrorHandler.notFound,
      ctx.req,
      ctx.res
    )
    expectNothingDeleted(ctx)
  })

  it('passes on other chat errors', async function (ctx) {
    const error = new RequestFailedError(500)
    ctx.ChatApiHandler.promises.getThreadMessage.rejects(error)

    await deleteOwnMessage(ctx)

    sinon.assert.calledOnceWithExactly(ctx.next, error)
    expect(ctx.ChatApiHandler.promises.deleteUserMessage.called).to.equal(false)
    expect(ctx.EditorRealTimeController.emitToRoom.called).to.equal(false)
  })
})
