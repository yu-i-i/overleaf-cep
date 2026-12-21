// The admin update endpoint accepts only the fields that the admin UI sends
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import sinon from 'sinon'

const MODULE_PATH = '../../../app/src/UserListController.mjs'
const APP = '../../../../../app/src'

describe('UserListController.updateUser', function () {
  async function load(ctx, settings) {
    vi.resetModules()
    vi.stubEnv('EXTERNAL_AUTH', 'oidc')

    ctx.actorId = 'aaaaaaaaaaaaaaaaaaaaaaaa'
    ctx.userId = 'bbbbbbbbbbbbbbbbbbbbbbbb'
    ctx.user = {
      email: 'user@example.com',
      first_name: 'Old',
      last_name: 'Name',
      isAdmin: false,
      thirdPartyIdentifiers: [],
      save: sinon.stub().resolves(),
    }
    ctx.User = {
      findById: sinon.stub().returns({ exec: sinon.stub().resolves(ctx.user) }),
    }
    ctx.UserUpdater = {
      promises: {
        changeEmailAddress: sinon.stub().resolves(),
        suspendUser: sinon.stub().resolves(),
        unsuspendUser: sinon.stub().resolves(),
      },
    }
    ctx.UserAuditLogHandler = {
      promises: { addEntry: sinon.stub().resolves() },
    }
    ctx.HttpErrorHandler = {
      unprocessableEntity: sinon.stub(),
      conflict: sinon.stub(),
      legacyInternal: sinon.stub(),
    }
    ctx.SessionManager = {
      getLoggedInUserId: sinon.stub().returns(ctx.actorId),
      setInSessionUser: sinon.stub(),
    }

    vi.doMock('@overleaf/settings', () => ({
      default: { siteUrl: 'https://overleaf.example.com', ...settings },
    }))
    vi.doMock(`${APP}/models/User.mjs`, () => ({ User: ctx.User }))
    vi.doMock(`${APP}/models/DeletedUser.mjs`, () => ({ DeletedUser: {} }))
    vi.doMock(`${APP}/models/DeletedProject.mjs`, () => ({ DeletedProject: {} }))
    vi.doMock(`${APP}/Features/Authentication/SessionManager.mjs`, () => ({
      default: ctx.SessionManager,
    }))
    for (const path of [
      'Features/User/UserRegistrationHandler.mjs',
      'Features/Email/EmailHandler.mjs',
      'Features/Security/OneTimeTokenHandler.mjs',
      'Features/User/UserGetter.mjs',
      'Features/User/UserDeleter.mjs',
      'Features/Project/UserSettingsHelper.mjs',
      'Features/Project/ProjectDeleter.mjs',
      'Features/Collaborators/OwnershipTransferHandler.mjs',
      'Features/Errors/ErrorController.mjs',
    ]) {
      vi.doMock(`${APP}/${path}`, () => ({ default: {} }))
    }
    vi.doMock(`${APP}/Features/User/UserUpdater.mjs`, () => ({
      default: ctx.UserUpdater,
    }))
    vi.doMock(`${APP}/Features/User/UserAuditLogHandler.mjs`, () => ({
      default: ctx.UserAuditLogHandler,
    }))
    vi.doMock(`${APP}/Features/Errors/HttpErrorHandler.mjs`, () => ({
      default: ctx.HttpErrorHandler,
    }))
    vi.doMock(`${APP}/Features/Errors/Errors.js`, async () => {
      const OError = (await import('@overleaf/o-error')).default
      class EmailExistsError extends OError {}
      return { default: { EmailExistsError }, OError }
    })
    vi.doMock(`${APP}/infrastructure/mongodb.mjs`, () => ({ db: {} }))

    ctx.UserListController = (await import(MODULE_PATH)).default
  }

  afterEach(function () {
    vi.unstubAllEnvs()
  })

  async function call(ctx, body, { expectError = false } = {}) {
    ctx.req = {
      params: { userId: ctx.userId },
      session: {},
      body,
      ip: '192.0.2.1',
      logger: { addFields: sinon.stub() },
      i18n: { translate: key => key },
    }
    ctx.res = { json: sinon.stub() }
    ctx.next = sinon.stub()
    await ctx.UserListController.updateUser(ctx.req, ctx.res, ctx.next)
    expect(ctx.next.called, 'next(err) called').to.equal(expectError)
  }

  function expectNoWrite(ctx) {
    expect(ctx.user.save.called).to.equal(false)
    expect(ctx.UserUpdater.promises.changeEmailAddress.called).to.equal(false)
    expect(ctx.UserUpdater.promises.suspendUser.called).to.equal(false)
    expect(ctx.UserUpdater.promises.unsuspendUser.called).to.equal(false)
    expect(ctx.UserAuditLogHandler.promises.addEntry.called).to.equal(false)
    expect(ctx.res.json.called).to.equal(false)
  }

  describe('with an OIDC admin attribute (isAdmin is set on login)', function () {
    beforeEach(async function (ctx) {
      await load(ctx, { oidc: { attAdmin: 'email', valAdmin: 'admin@example.com' } })
    })

    it('rejects hashedPassword and writes nothing', async function (ctx) {
      await call(ctx, { hashedPassword: '$2a$12$abcdefghijklmnopqrstuv' })
      expect(ctx.HttpErrorHandler.unprocessableEntity.calledOnce).to.equal(true)
      expect(ctx.User.findById.called).to.equal(false)
      expectNoWrite(ctx)
    })

    it('rejects thirdPartyIdentifiers and writes nothing', async function (ctx) {
      await call(ctx, {
        thirdPartyIdentifiers: [{ providerId: 'oidc', externalUserId: 'x' }],
      })
      expect(ctx.HttpErrorHandler.unprocessableEntity.calledOnce).to.equal(true)
      expectNoWrite(ctx)
    })

    it('rejects an unknown field before changing the email', async function (ctx) {
      await call(ctx, { email: 'new@example.com', samlIdentifiers: [] })
      expect(ctx.HttpErrorHandler.unprocessableEntity.calledOnce).to.equal(true)
      expectNoWrite(ctx)
    })

    it('rejects a non-boolean isAdmin', async function (ctx) {
      await call(ctx, { isAdmin: 'true' })
      expect(ctx.HttpErrorHandler.unprocessableEntity.calledOnce).to.equal(true)
      expectNoWrite(ctx)
    })

    it('rejects a non-boolean suspended', async function (ctx) {
      await call(ctx, { suspended: 'true' })
      expect(ctx.HttpErrorHandler.unprocessableEntity.calledOnce).to.equal(true)
      expectNoWrite(ctx)
    })

    it('rejects isAdmin for an OIDC user when the login updates it', async function (ctx) {
      ctx.user.thirdPartyIdentifiers = [{ providerId: 'oidc', externalUserId: 'x' }]
      await call(ctx, { isAdmin: true })
      expect(ctx.HttpErrorHandler.unprocessableEntity.calledOnce).to.equal(true)
      expectNoWrite(ctx)
    })

    it('treats an empty hashedPassword as no local login', async function (ctx) {
      ctx.user.hashedPassword = ''
      ctx.user.thirdPartyIdentifiers = [{ providerId: 'oidc', externalUserId: 'x' }]
      await call(ctx, { isAdmin: true })
      expect(ctx.HttpErrorHandler.unprocessableEntity.calledOnce).to.equal(true)
      expectNoWrite(ctx)
    })

    it('allows isAdmin for a user with a local password and an OIDC login', async function (ctx) {
      ctx.user.hashedPassword = '$2a$12$abcdefghijklmnopqrstuv'
      ctx.user.thirdPartyIdentifiers = [{ providerId: 'oidc', externalUserId: 'x' }]
      await call(ctx, { isAdmin: true })
      expect(ctx.HttpErrorHandler.unprocessableEntity.called).to.equal(false)
      expect(ctx.user.isAdmin).to.equal(true)
      expect(ctx.user.save.calledOnce).to.equal(true)
    })

    it('accepts an empty body (bulk action, isAdmin removed by the UI)', async function (ctx) {
      ctx.user.thirdPartyIdentifiers = [{ providerId: 'oidc', externalUserId: 'x' }]
      await call(ctx, {})
      expect(ctx.HttpErrorHandler.unprocessableEntity.called).to.equal(false)
      expect(ctx.res.json.calledOnceWith({})).to.equal(true)
      expect(ctx.user.save.called).to.equal(false)
      expect(ctx.UserAuditLogHandler.promises.addEntry.called).to.equal(false)
    })

    it('updates the name of an OIDC user with an audit log entry', async function (ctx) {
      ctx.user.thirdPartyIdentifiers = [{ providerId: 'oidc', externalUserId: 'x' }]
      await call(ctx, { firstName: ' New ', lastName: 'Name' })
      expect(ctx.UserAuditLogHandler.promises.addEntry.calledOnceWith(
        ctx.userId, 'admin-update-user', ctx.actorId, '192.0.2.1', { fields: ['first_name'] }
      )).to.equal(true)
      expect(ctx.user.first_name).to.equal('New')
      expect(ctx.user.save.calledOnce).to.equal(true)
      expect(ctx.res.json.calledOnceWith({ firstName: 'New' })).to.equal(true)
    })

    it('suspends via UserUpdater, not as a plain field', async function (ctx) {
      await call(ctx, { suspended: true })
      expect(ctx.UserUpdater.promises.suspendUser.calledOnceWith(
        ctx.userId, { initiatorId: ctx.actorId, ip: '192.0.2.1' }
      )).to.equal(true)
      expect(ctx.UserUpdater.promises.unsuspendUser.called).to.equal(false)
      expect(ctx.UserAuditLogHandler.promises.addEntry.called).to.equal(false)
      expect(ctx.user.save.called).to.equal(false)
      expect(ctx.res.json.calledOnceWith({ suspended: true })).to.equal(true)
    })

    it('lifts a suspension via UserUpdater', async function (ctx) {
      ctx.user.suspended = true
      await call(ctx, { suspended: false })
      expect(ctx.UserUpdater.promises.unsuspendUser.calledOnce).to.equal(true)
      expect(ctx.UserUpdater.promises.suspendUser.called).to.equal(false)
      expect(ctx.user.save.called).to.equal(false)
      expect(ctx.res.json.calledOnceWith({ suspended: false })).to.equal(true)
    })

    it('does not suspend if the audit log entry of another field fails', async function (ctx) {
      ctx.UserAuditLogHandler.promises.addEntry.rejects(new Error('audit log unavailable'))
      await call(ctx, { firstName: 'New', suspended: true }, { expectError: true })
      expect(ctx.UserUpdater.promises.suspendUser.called).to.equal(false)
      expect(ctx.user.save.called).to.equal(false)
      expect(ctx.res.json.called).to.equal(false)
    })
  })

  describe('without login-time updates (local user)', function () {
    beforeEach(async function (ctx) {
      await load(ctx, {})
      ctx.user.hashedPassword = '$2a$12$abcdefghijklmnopqrstuv'
    })

    it('allows isAdmin for a local user and writes an audit log entry', async function (ctx) {
      await call(ctx, { isAdmin: true })
      expect(ctx.UserAuditLogHandler.promises.addEntry.calledOnceWith(
        ctx.userId, 'admin-update-user', ctx.actorId, '192.0.2.1',
        { fields: ['isAdmin'], isAdmin: true }
      )).to.equal(true)
      expect(ctx.user.isAdmin).to.equal(true)
      expect(ctx.user.save.calledOnce).to.equal(true)
    })

    it('writes the audit log entry before changing the email', async function (ctx) {
      await call(ctx, { email: 'New@Example.com', firstName: 'New' })
      const addEntry = ctx.UserAuditLogHandler.promises.addEntry
      const changeEmailAddress = ctx.UserUpdater.promises.changeEmailAddress
      expect(addEntry.calledOnceWith(
        ctx.userId, 'admin-update-user', ctx.actorId, '192.0.2.1', { fields: ['first_name'] }
      )).to.equal(true)
      expect(changeEmailAddress.calledOnceWith(ctx.userId, 'new@example.com')).to.equal(true)
      expect(addEntry.calledBefore(changeEmailAddress)).to.equal(true)
      expect(ctx.user.save.calledOnce).to.equal(true)
      expect(ctx.res.json.calledOnceWith({ firstName: 'New', email: 'new@example.com' })).to.equal(true)
    })

    it('changes nothing, the email included, if the audit log entry fails', async function (ctx) {
      ctx.UserAuditLogHandler.promises.addEntry.rejects(new Error('audit log unavailable'))
      await call(ctx, { email: 'new@example.com', isAdmin: true }, { expectError: true })
      expect(ctx.UserUpdater.promises.changeEmailAddress.called).to.equal(false)
      expect(ctx.user.save.called).to.equal(false)
      expect(ctx.user.isAdmin).to.equal(false)
      expect(ctx.res.json.called).to.equal(false)
    })

    it('changes only the email without an admin-update-user entry', async function (ctx) {
      await call(ctx, { email: 'new@example.com', firstName: 'Old', isAdmin: false })
      expect(ctx.UserAuditLogHandler.promises.addEntry.called).to.equal(false)
      expect(ctx.UserUpdater.promises.changeEmailAddress.calledOnce).to.equal(true)
      expect(ctx.user.save.called).to.equal(false)
      expect(ctx.res.json.calledOnceWith({ email: 'new@example.com' })).to.equal(true)
    })
  })

  describe('with updateUserDetailsOnLogin set', function () {
    beforeEach(async function (ctx) {
      await load(ctx, { oidc: { updateUserDetailsOnLogin: true } })
    })

    it('rejects the name for an OIDC user when the login updates it', async function (ctx) {
      ctx.user.thirdPartyIdentifiers = [{ providerId: 'oidc', externalUserId: 'x' }]
      await call(ctx, { firstName: 'New' })
      expect(ctx.HttpErrorHandler.unprocessableEntity.calledOnce).to.equal(true)
      expectNoWrite(ctx)
    })
  })
})
