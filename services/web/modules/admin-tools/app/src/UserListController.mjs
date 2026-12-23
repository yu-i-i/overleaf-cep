import Path from 'node:path'
import { fileURLToPath } from 'node:url'
import crypto from 'crypto'
import Settings from '@overleaf/settings'
import logger from '@overleaf/logger'
import { User } from '../../../../app/src/models/User.mjs'
import { DeletedUser } from '../../../../app/src/models/DeletedUser.mjs'
import { DeletedProject } from '../../../../app/src/models/DeletedProject.mjs'
import { expressify, promiseMapWithLimit } from '@overleaf/promise-utils'
import SessionManager from '../../../../app/src/Features/Authentication/SessionManager.mjs'
import UserRegistrationHandler from '../../../../app/src/Features/User/UserRegistrationHandler.mjs'
import EmailHandler from '../../../../app/src/Features/Email/EmailHandler.mjs'
import OneTimeTokenHandler from '../../../../app/src/Features/Security/OneTimeTokenHandler.mjs'
import UserGetter from '../../../../app/src/Features/User/UserGetter.mjs'
import UserUpdater from '../../../../app/src/Features/User/UserUpdater.mjs'
import UserAuditLogHandler from '../../../../app/src/Features/User/UserAuditLogHandler.mjs'
import UserDeleter from '../../../../app/src/Features/User/UserDeleter.mjs'
import UserSettingsHelper from '../../../../app/src/Features/Project/UserSettingsHelper.mjs'
import ProjectDeleter from '../../../../app/src/Features/Project/ProjectDeleter.mjs'
import OwnershipTransferHandler from '../../../../app/src/Features/Collaborators/OwnershipTransferHandler.mjs'
import HttpErrorHandler from '../../../../app/src/Features/Errors/HttpErrorHandler.mjs'
import ErrorController from '../../../../app/src/Features/Errors/ErrorController.mjs'
import Errors, { OError } from '../../../../app/src/Features/Errors/Errors.js'
import { db } from '../../../../app/src/infrastructure/mongodb.mjs'
import { getTotalFromPage } from './ListPagination.mjs'
import {
  buildOwnerSearchPipeline,
  buildUserListPipeline,
  buildUserQuery,
  formatUserIdentity,
  parseOwnerSearchRequest,
  parseUserListRequest,
} from './UserListQuery.mjs'

const __dirname = Path.dirname(fileURLToPath(import.meta.url))
const NAME_COLLATION = { locale: 'en', strength: 1 }

const externalAuth = process.env.EXTERNAL_AUTH ?
                     process.env.EXTERNAL_AUTH.split(/\s+/).filter(m => m && m !== 'none') : []
const availableAuthMethods = ['local', ...externalAuth]

const userIsAdminUpdatedOnLogin = Object.fromEntries(
  availableAuthMethods.map(m => [
    m,
    Boolean(Settings[m]?.attAdmin) && Boolean(Settings[m]?.valAdmin)
  ])
)
const userDetailsUpdatedOnLogin = Object.fromEntries(
  availableAuthMethods.map(m => [
    m,
    Boolean(Settings[m]?.updateUserDetailsOnLogin)
  ])
)

async function _sendActivationEmail(idString) {
  const user = await User.findById(idString, { email: 1, _id: 0 }).lean()
  if (!user) {
    throw new OError('User does not exist, cannot send activation email', { userId: idString })
  }
  const ONE_WEEK = 7 * 24 * 60 * 60 // seconds
  const token = await OneTimeTokenHandler.promises.getNewToken(
    'password',
    { user_id: idString, email: user.email },
    { expiresIn: ONE_WEEK }
  )
  const setNewPasswordUrl = `${Settings.siteUrl}/user/activate?token=${token}&user_id=${idString}`
  await EmailHandler.promises.sendEmail('registered', { to: user.email, setNewPasswordUrl })
    .catch(error => {
      throw new OError('Failed to send activation email', { error: error.message, email: user.email })
    })
  return
}

function cleanupSession(req) {
  // cleanup redirects at the end of the redirect chain
  delete req.session.postCheckoutRedirect
  delete req.session.postLoginRedirect
  delete req.session.postOnboardingRedirect
}

async function manageUsersPage(req, res, next) {
  cleanupSession(req)

  const userId = SessionManager.getLoggedInUserId(req.session)
  const user = await User.findById(userId, 'ace signUpDate')

  const userSettings = await UserSettingsHelper.buildUserSettings(
    req,
    res,
    user
  )

  res.render(Path.resolve(__dirname, '../views/manage-users-react'), {
    title: 'Manage Users',
    userSettings,
    initialTheme: UserSettingsHelper.getInitialTheme(userSettings.overallTheme),
    availableAuthMethods,
    userDetailsUpdatedOnLogin,
    userIsAdminUpdatedOnLogin,
  })
}

async function registerNewUser(req, res, next) {
  const { email, isExternal, isAdmin } = req.body
  if (email == null || email === '') {
    return HttpErrorHandler.unprocessableEntity(req, res, 'Email address is empty')
  }
  delete req.body.isExternal
  req.body.password = crypto.randomBytes(32).toString('hex')
  req.body.analyticsId = crypto.randomUUID()

 let user
 let emailIsNotSent = false
  try {
    user = await UserRegistrationHandler.promises.registerNewUser(req.body)
  } catch (err) {
    if (err.message == 'EmailAlreadyRegistered') {
      return HttpErrorHandler.conflict(req, res, 'email_already_registered')
    }
    if (err.message === 'InvalidEmailError') {
      return HttpErrorHandler.unprocessableEntity(req, res, 'email_address_is_invalid')
    }
    if (err.message === 'InvalidPasswordError') {
      return HttpErrorHandler.unprocessableEntity(req, res, 'try_again')
    }
    OError.tag(err, 'error user registration', {
      email,
    })
    throw err
  }

  try {
    const reversedHostname = user.email
      .split('@')[1]
      .split('')
      .reverse()
      .join('')
    const update = {
      $set: { isAdmin, emails: [{ email, reversedHostname, confirmedAt: Date.now() }] },
    }
    if (isExternal) {
      update.$unset = { hashedPassword: "" }
    }
    await User.updateOne({ _id: user._id }, update).exec()

    if (!isExternal) {
      try {
        await _sendActivationEmail(user._id.toString())
      } catch (error) {
        logger.warn({ error })
        emailIsNotSent = true
      }
    }
  } catch (err) {
    OError.tag(err, 'error finishing user registration', {
      email: user.email,
    })
    throw err
  }

  const authMethods = isExternal ? [] : ['local']
  const { id, first_name, last_name, signUpDate } = user
  const newUser = { id, email, firstName: first_name, lastName: last_name, isAdmin, signUpDate, inactive: true, deleted: false, authMethods }
  res.json({ user: newUser, emailIsNotSent })
}

async function sendActivationEmail(req, res, next) {
  const { userId } = req.params
  try {
    await _sendActivationEmail(userId)
  } catch (err) {
    logger.warn({ err })
    return HttpErrorHandler.unprocessableEntity(req, res, 'Error sending activation email. Please check your SMTP configuration.')
  }
  res.sendStatus(200)
}

function getUserListQuery(req) {
  const options = parseUserListRequest(req)
  const deleted = options.filter === 'deleted'
  const model = deleted ? DeletedUser : User
  const yearAgo = new Date()
  yearAgo.setFullYear(yearAgo.getFullYear() - 1)

  const query = buildUserQuery(options, yearAgo, availableAuthMethods)
  return { options, deleted, model, yearAgo, query }
}

async function getUserCountJson(req, res) {
  const { model, query } = getUserListQuery(req)
  const start = performance.now()
  const totalSize = await model.countDocuments(query).exec()
  res.append('Server-Timing', `user-count;dur=${(performance.now() - start).toFixed(1)}`)
  res.json({ totalSize })
}

async function getUsersJson(req, res) {
  const { options, deleted, model, yearAgo, query } = getUserListQuery(req)
  const { sort, page } = options
  const start = performance.now()
  const pipeline = buildUserListPipeline(options, query, page.number)
  const collation = sort.by === 'name' ? NAME_COLLATION
    : sort.by === 'email' ? { locale: 'en', strength: 2 } : { locale: 'simple' }
  const rows = await model.aggregate(pipeline).collation(collation).allowDiskUse(true).exec()
  res.append('Server-Timing', `user-page;dur=${(performance.now() - start).toFixed(1)}`)
  res.json({
    page,
    totalSize: getTotalFromPage(page, rows.length),
    users: rows.map(row =>
      deleted
        ? _formatUserInfo(row.user, yearAgo, true, row.deleterData?.deletedAt)
        : _formatUserInfo(row, yearAgo, false)
    ),
  })
}

async function searchOwners(req, res) {
  const options = parseOwnerSearchRequest(req)
  const rows = await User.aggregate(buildOwnerSearchPipeline(options))
    .collation(NAME_COLLATION)
    .allowDiskUse(true)
    .exec()
  res.json({ users: rows.map(formatUserIdentity) })
}

async function activateAccountPage(req, res, next) {
  // An 'activation' is actually just a password reset on an account that
  // was set with a random password originally.
  if (req.query.user_id == null || req.query.token == null) {
    return ErrorController.notFound(req, res)
  }

  if (typeof req.query.user_id !== 'string') {
    return ErrorController.forbidden(req, res)
  }

  const user = await UserGetter.promises.getUser(req.query.user_id, {
    email: 1,
  })

  if (!user) {
    return ErrorController.notFound(req, res)
  }

  req.session.doLoginAfterPasswordReset = true

  res.render(Path.resolve(__dirname, '../views/activate'), {
    title: 'activate_account',
    email: user.email,
    token: req.query.token,
  })
}

function _getAuthMethods(user) {
  let authMethods = []
  if (availableAuthMethods.includes('local') && user.hasLocalPassword) authMethods.push('local')
  if (availableAuthMethods.includes('saml') && user.hasSaml) authMethods.push('saml')
  if (availableAuthMethods.includes('oidc') && user.hasOidc) authMethods.push('oidc')
// If none of the above, mark as LDAP
  if (availableAuthMethods.includes('ldap') && authMethods.length === 0 && user.loginCount !== 0) authMethods.push('ldap')
  return authMethods
}

// if not all user's authentications methods update a property on login, allow admin to update that property
function _getUpdatePermissions(authMethods) {
  const allowUpdateDetails = authMethods.length === 0 || !authMethods.every(m => userDetailsUpdatedOnLogin[m])
  const allowUpdateIsAdmin = authMethods.length === 0 || !authMethods.every(m => userIsAdminUpdatedOnLogin[m])
  return { allowUpdateDetails, allowUpdateIsAdmin }
}

function _formatUserInfo(user, maxDate, deleted, deletedAt) {
  const authMethods = _getAuthMethods(user)
  const { allowUpdateDetails, allowUpdateIsAdmin } = _getUpdatePermissions(authMethods)

  return {
    ...formatUserIdentity(user),
    isAdmin: user.isAdmin,
    loginCount: user.loginCount,
    signUpDate: user.signUpDate,
    lastActive: user.lastActive,
    lastLoggedIn: user.lastLoggedIn,
    authMethods,
    allowUpdateDetails,
    allowUpdateIsAdmin,
    ...(user.suspended && { suspended: user.suspended }),
    inactive: !user.lastActive || user.lastActive < maxDate,
    ...(deletedAt && { deletedAt }),
    deleted,
  }
}

async function deleteUser(req, res, next) {
  const deleterUserId = SessionManager.getLoggedInUserId(req.session)
  const { userId } = req.params
  const { sendEmail, toUserId } = req.body

  logger.debug({ deleterUserId, userId }, 'admin is trying to delete user account')

  if (toUserId) {
    try {
      await OwnershipTransferHandler.promises.transferAllProjectsToUser({
        fromUserId: userId,
        toUserId,
        ipAddress: req.ip,
      })
    } catch (err) {
      logger.warn({ userId, toUserId }, err.message)
      const message = 'Failed to transfer projects ownership'
      return HttpErrorHandler.unprocessableEntity(req, res, message)
    }
  }

  try {
    await UserDeleter.promises.deleteUser(userId, {
      deleterUser: { '_id': deleterUserId },
      ipAddress: req.ip,
      skipEmail: !sendEmail,
    })
  } catch (err) {
    logger.warn({ err, deleterUserId, userId, toUserId }, 'Failed to delete user account')
    // A bulk transfer back would also move projects the recipient already owned.
    const message = toUserId
      ? 'Account deletion failed after the ownership transfer completed.'
      : 'Something went wrong. Does the account still exist?'
    return HttpErrorHandler.unprocessableEntity(req, res, message)
  }

  const deletedUser = await DeletedUser.findOne(
    { 'user._id': userId }, { 'deleterData.deletedAt': 1 }
  ).lean()

  res.json({ deletedAt: deletedUser.deleterData.deletedAt })
}

async function purgeDeletedUser(req, res, next) {
  const deleterUserId = SessionManager.getLoggedInUserId(req.session)
  const userId = req.params.userId

  logger.debug({ deleterUserId, userId }, 'admin is trying to purge deleted user account')
  try {
    await UserDeleter.promises.expireDeletedUser(userId)
  } catch (err) {
    logger.warn({ err, deleterUserId, userId }, 'Failed to purge deleted user account')
    const message = 'Something went wrong. The user is already deleted?'
    return HttpErrorHandler.unprocessableEntity(req, res, message)
  }
  res.sendStatus(200)
}

async function restoreDeletedUser(req, res, next) {
  const restorerId = SessionManager.getLoggedInUserId(req.session)
  const userId = req.params.userId

  logger.debug({ restorerId, userId }, 'admin is trying to restore deleted user')

  let userData
  try {
    const deletedEntry = await DeletedUser.findOne( { "user._id": userId }).lean()
    userData = deletedEntry?.user
    if (!userData) {
      const message = 'Something went wrong. The user is purged?'
      return HttpErrorHandler.unprocessableEntity(req, res, message)
    }

    const exists = await User.findOne({ email: userData.email }, { _id: 1 }).lean()
    if (exists) {
      const message = req.i18n.translate('email_already_registered')
      return HttpErrorHandler.conflict(req, res, message)
    }

    userData.suspended = false
    await User.create(userData)
    await DeletedUser.deleteOne({ "user._id": userId })

  } catch (err) {
    const message = req.i18n.translate('generic_something_went_wrong')
    return HttpErrorHandler.legacyInternal(
      req, res, message,
      OError.tag(err, 'problem restoring deleted user', {
        userId,
      })
    )
  }

  try {
    const projects = await DeletedProject.find(
      { 'project.owner_ref': userId },
      { 'deleterData.deletedProjectId': 1, _id: 0 }
    ).lean().exec()
    logger.info(
      { userId, projectCount: projects.length },
      'found user projects to restore'
    )
    await promiseMapWithLimit(5, projects, project =>
      ProjectDeleter.promises.undeleteProject(project.deleterData.deletedProjectId, { suffix: "" }))
  } catch (err) {
    logger.info({ userId }, err.message)
  }

  return res.json({
    restoredId: userData._id.toString(),
    email: userData.email,
  })
}

// The admin UI (update-user and flag-user modals) sends only these fields. Anything else
// (hashedPassword, thirdPartyIdentifiers, samlIdentifiers, emails, features, ...) is rejected,
// so the endpoint cannot be used to set another user's password or to move an SSO binding
// to another account.
const ADMIN_UPDATABLE_FIELDS = {
  firstName: 'string',
  lastName: 'string',
  email: 'string',
  isAdmin: 'boolean',
  suspended: 'boolean',
}

async function updateUser(req, res, next) {
  const userId = req.params.userId
  const actorUserId = SessionManager.getLoggedInUserId(req.session)
  req.logger.addFields({ actorUserId })
  const { body } = req

  // validate everything before writing anything
  if (body == null || typeof body !== 'object' || Array.isArray(body)) {
    return HttpErrorHandler.unprocessableEntity(req, res, 'invalid request body')
  }
  for (const [key, value] of Object.entries(body)) {
    if (!Object.hasOwn(ADMIN_UPDATABLE_FIELDS, key)) {
      return HttpErrorHandler.unprocessableEntity(req, res, `field cannot be updated: ${key}`)
    }
    if (typeof value !== ADMIN_UPDATABLE_FIELDS[key]) {
      return HttpErrorHandler.unprocessableEntity(req, res, `${key} must be a ${ADMIN_UPDATABLE_FIELDS[key]}`)
    }
  }
  const has = key => Object.hasOwn(body, key)

  const user = await User.findById(userId, {
    email: 1,
    first_name: 1,
    last_name: 1,
    isAdmin: 1,
    suspended: 1,
    loginCount: 1,
    hashedPassword: 1,
    samlIdentifiers: 1,
    thirdPartyIdentifiers: 1,
  }).exec()

  if (!user) {
    throw new OError('problem updating user settings', { userId })
  }

  // the same rule as the UI (allowUpdateDetails / allowUpdateIsAdmin): a property that every
  // login method of the user overwrites on login is not updatable by an admin
  // the same flags as the user list query (UserListQuery userListProjection)
  const authMethods = _getAuthMethods({
    hasLocalPassword: typeof user.hashedPassword === 'string' && user.hashedPassword !== '',
    hasSaml: Array.isArray(user.samlIdentifiers) && user.samlIdentifiers.length > 0,
    hasOidc: Array.isArray(user.thirdPartyIdentifiers) && user.thirdPartyIdentifiers.length > 0,
    loginCount: user.loginCount,
  })
  const { allowUpdateDetails, allowUpdateIsAdmin } = _getUpdatePermissions(authMethods)
  if (!allowUpdateDetails && (has('firstName') || has('lastName'))) {
    return HttpErrorHandler.unprocessableEntity(req, res, 'name is updated on login for this user')
  }
  if (!allowUpdateIsAdmin && has('isAdmin')) {
    return HttpErrorHandler.unprocessableEntity(req, res, 'isAdmin is updated on login for this user')
  }

  const newEmail = has('email') ? body.email.trim().toLowerCase() : null
  const emailIsChanged = newEmail != null && newEmail !== user.email
  if (emailIsChanged && newEmail.indexOf('@') === -1) {
    const message = req.i18n.translate('email_address_is_invalid')
    return HttpErrorHandler.unprocessableEntity(req, res, message)
  }

  const update = {}
  if (has('firstName') && body.firstName.trim() !== (user.first_name ?? '')) {
    update.first_name = body.firstName.trim()
  }
  if (has('lastName') && body.lastName.trim() !== (user.last_name ?? '')) {
    update.last_name = body.lastName.trim()
  }
  if (has('isAdmin') && body.isAdmin !== Boolean(user.isAdmin)) {
    update.isAdmin = body.isAdmin
  }
  const suspensionIsChanged = has('suspended') && body.suspended !== Boolean(user.suspended)

  // audit log entry before any change (the email change and the suspension below included):
  // if it cannot be written, the request fails and nothing is changed
  if (Object.keys(update).length > 0) {
    await UserAuditLogHandler.promises.addEntry(
      userId,
      'admin-update-user',
      actorUserId,
      req.ip,
      {
        fields: Object.keys(update),
        ...(Object.hasOwn(update, 'isAdmin') && { isAdmin: update.isAdmin }),
      }
    )
  }

  let emailIsUpdated = false
  if (emailIsChanged) { // has its own audit log entry (changeEmailAddress)
    const auditLog = { initiatorId: actorUserId, ipAddress: req.ip }

    try {
      await UserUpdater.promises.changeEmailAddress(userId, newEmail, auditLog)
      emailIsUpdated = true
    } catch (err) {
      if (err instanceof Errors.EmailExistsError) {
        const message = req.i18n.translate('email_already_registered')
        return HttpErrorHandler.conflict(req, res, message)
      } else {
        const message = req.i18n.translate('problem_changing_email_address')
        return HttpErrorHandler.legacyInternal(
          req, res, message,
          OError.tag(err, 'problem changing email address', {
            userId,
            newEmail,
          })
        )
      }
    }
    if (userId == actorUserId) {
      SessionManager.setInSessionUser(req.session, { email: newEmail })
    }
  }

  // suspension: via UserUpdater (own audit log entry, sessions removed, hooks), not as a plain field
  if (suspensionIsChanged) {
    const auditLog = { initiatorId: actorUserId, ip: req.ip }
    try {
      if (body.suspended) {
        await UserUpdater.promises.suspendUser(userId, auditLog)
      } else {
        await UserUpdater.promises.unsuspendUser(userId, auditLog)
      }
    } catch (err) {
      throw OError.tag(err, 'problem updating user suspension', { userId })
    }
  }

  if (Object.keys(update).length > 0) {
    Object.assign(user, update)
    try {
      await user.save()
    } catch {
      throw new OError('problem updating user settings', { userId })
    }
  }

  if (userId == actorUserId) {
    const sessionUpdate = {}
    if (update.first_name != null) sessionUpdate.first_name = update.first_name
    if (update.last_name != null) sessionUpdate.last_name = update.last_name
    SessionManager.setInSessionUser(req.session, sessionUpdate)
  }

  if (emailIsUpdated) update.email = newEmail
  if (suspensionIsChanged) update.suspended = body.suspended

  if (update.first_name != null) {
    update.firstName = update.first_name
    delete update.first_name
  }
  if (update.last_name != null) {
    update.lastName = update.last_name
    delete update.last_name
  }

  return res.json(update)
}

async function _getActivationLink(userId) {
  try {
    const tokenDoc = await db.tokens.findOne({
      use: 'password',
      'data.user_id': userId,
      expiresAt: { $gt: new Date() },
      usedAt: { $exists: false },
      peekCount: { $not: { $gte: OneTimeTokenHandler.MAX_PEEKS } },
    })
    if (!tokenDoc) {
      return null
    }
    return `${Settings.siteUrl}/user/activate?token=${tokenDoc.token}&user_id=${userId}`
  } catch (err) {
    logger.warn({ userId }, 'Failed to get activation link' + err.message)
    return null
  }
}

async function getAdditionalUserInfo(req, res, next) {
  const { userId } = req.params
  const activationLink = await _getActivationLink(userId)
  res.json({ activationLink })
}

export default {
  manageUsersPage: expressify(manageUsersPage),
  getUsersJson: expressify(getUsersJson),
  getUserCountJson: expressify(getUserCountJson),
  searchOwners: expressify(searchOwners),
  getAdditionalUserInfo: expressify(getAdditionalUserInfo),
  registerNewUser: expressify(registerNewUser),
  activateAccountPage: expressify(activateAccountPage),
  sendActivationEmail: expressify(sendActivationEmail),
  deleteUser: expressify(deleteUser),
  restoreDeletedUser: expressify(restoreDeletedUser),
  purgeDeletedUser: expressify(purgeDeletedUser),
  updateUser: expressify(updateUser),
}
