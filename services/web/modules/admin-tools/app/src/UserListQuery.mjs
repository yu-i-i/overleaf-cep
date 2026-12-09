import _ from 'lodash'
import {
  parseReq,
  z,
  zz,
} from '../../../../app/src/infrastructure/Validation.mjs'
import {
  sortOrders,
  userAuthMethods,
  userFilters,
  userSortFields,
} from '../../types/list-query.mts'

const searchSchema = z.string().max(1000)
const OWNER_SUGGESTION_LIMIT = 100
const listSchema = z.object({
  body: z.object({
    filters: z
      .strictObject({
        ...Object.fromEntries(userFilters.map(key => [key, z.boolean().optional()])),
        search: searchSchema.nullish(),
      })
      .refine(value => userFilters.filter(key => value[key]).length <= 1, {
        message: 'Choose one user filter',
      })
      .optional(),
    sort: z.object({
      by: z.enum(userSortFields).nullish(),
      order: z.enum(sortOrders).nullish(),
    }).optional(),
    page: z.object({
      size: z.number().int().min(1).max(100).nullish(),
      number: z.number().int().positive().nullish(),
    }).refine(
      page => Number.isSafeInteger(((page.number ?? 1) - 1) * (page.size ?? 20)),
      { message: 'Invalid user page offset' }
    ).optional(),
  }).optional(),
})

const ownerSearchSchema = z.object({
  body: z.object({
    search: searchSchema,
    excludeIds: z.array(zz.coercedObjectId()),
  }),
})

export const userIdentityFields = {
  _id: 1,
  email: 1,
  first_name: 1,
  last_name: 1,
}

const userListFields = {
  ...userIdentityFields,
  lastActive: 1,
  lastLoggedIn: 1,
  signUpDate: 1,
  loginCount: 1,
  isAdmin: 1,
  suspended: 1,
}

const authQueries = {
  local: { hashedPassword: { $exists: true, $nin: [null, ''] } },
  saml: { 'samlIdentifiers.0': { $exists: true } },
  oidc: { 'thirdPartyIdentifiers.0': { $exists: true } },
}

export function parseUserListRequest(req) {
  const { body } = parseReq(req, listSchema)
  const { filters: requested = {}, sort = {}, page = {} } = body ?? {}
  return {
    filter: userFilters.find(key => requested[key]) ?? 'all',
    search: requested.search ?? '',
    sort: { by: sort.by ?? 'name', order: sort.order ?? 'asc' },
    page: { number: page.number ?? 1, size: page.size ?? 20 },
  }
}

export function buildUserQuery({ filter, search }, yearAgo, availableAuthMethods) {
  const deleted = filter === 'deleted'
  const prefix = deleted ? 'user.' : ''
  const query = deleted
    ? { user: { $type: 'object' }, 'user._id': { $ne: null } }
    : {}
  const conditions = []
  if (search) {
    const pattern = { $regex: _.escapeRegExp(search), $options: 'i' }
    conditions.push({
      $or: ['email', 'first_name', 'last_name'].map(field => ({
        [prefix + field]: pattern,
      })),
    })
  }
  if (filter === 'admin') query.isAdmin = true
  if (filter === 'suspended') query.suspended = true
  if (filter === 'inactive') {
    conditions.push({ $or: [{ lastActive: null }, { lastActive: { $lt: yearAgo } }] })
  }
  if (availableAuthMethods.includes(filter)) {
    if (filter === 'ldap') {
      query.loginCount = { $ne: 0 }
      query.$nor = Object.entries(authQueries)
        .filter(([method]) => availableAuthMethods.includes(method))
        .map(([, condition]) => condition)
    } else {
      Object.assign(query, authQueries[filter])
    }
  } else if (userAuthMethods.some(method => method === filter)) {
    query._id = { $in: [] }
  }
  if (conditions.length) query.$and = conditions
  return query
}

function userNameSortStages(prefix, direction, search = '') {
  const lastName = { $ifNull: [`$${prefix}last_name`, ''] }
  const firstName = { $ifNull: [`$${prefix}first_name`, ''] }
  return [
    {
      $set: {
        lastName,
        firstName,
        lastNameMissing: { $eq: [lastName, ''] },
        firstNameMissing: { $eq: [firstName, ''] },
        ...(search && { exactEmail: { $eq: ['$email', { $literal: search }] } }),
      },
    },
    {
      $sort: {
        ...(search && { exactEmail: -1 }),
        lastNameMissing: direction,
        lastName: direction,
        firstNameMissing: direction,
        firstName: direction,
        [prefix + 'email']: direction,
        _id: direction,
      },
    },
  ]
}

function hasIdentifiers(path) {
  return { $cond: [{ $isArray: path }, { $gt: [{ $size: path }, 0] }, false] }
}

function userListProjection(deleted) {
  const prefix = deleted ? 'user.' : ''
  return {
    ...Object.fromEntries(Object.keys(userListFields).map(field => [prefix + field, 1])),
    [prefix + 'hasLocalPassword']: {
      $ne: [{ $ifNull: [`$${prefix}hashedPassword`, ''] }, ''],
    },
    [prefix + 'hasSaml']: hasIdentifiers(`$${prefix}samlIdentifiers`),
    [prefix + 'hasOidc']: hasIdentifiers(`$${prefix}thirdPartyIdentifiers`),
    ...(deleted && { 'deleterData.deletedAt': 1 }),
  }
}

export function buildUserListPipeline(options, query, pageNumber) {
  const deleted = options.filter === 'deleted'
  const prefix = deleted ? 'user.' : ''
  const direction = options.sort.order === 'asc' ? 1 : -1
  const field = options.sort.by === 'deletedAt'
    ? 'deleterData.deletedAt'
    : prefix + options.sort.by
  // Live emails are unique under the email collation. Archived snapshots can share one.
  const fieldSort = !deleted && options.sort.by === 'email'
    ? { email: direction }
    : { [field]: direction, _id: direction }
  const projection = userListProjection(deleted)
  return [
    { $match: query },
    ...(options.sort.by === 'name'
      ? userNameSortStages(prefix, direction)
      : [{ $sort: fieldSort }]),
    { $skip: (pageNumber - 1) * options.page.size },
    { $limit: options.page.size },
    { $project: projection },
  ]
}

export function parseOwnerSearchRequest(req) {
  return parseReq(req, ownerSearchSchema).body
}

export function buildOwnerSearchPipeline({ search, excludeIds }) {
  const query = excludeIds.length ? { _id: { $nin: excludeIds } } : {}
  const name = {
    $trim: {
      input: { $concat: [{ $ifNull: ['$first_name', ''] }, ' ', { $ifNull: ['$last_name', ''] }] },
    },
  }
  if (search) {
    query.$expr = {
      $regexMatch: {
        input: {
          $let: {
            vars: { name, email: { $ifNull: ['$email', ''] } },
            in: {
              $concat: [
                { $cond: [{ $ne: ['$$name', ''] }, '$$name', '$$email'] },
                ' <', '$$email', '>',
              ],
            },
          },
        },
        regex: { $literal: _.escapeRegExp(search) },
        options: 'i',
      },
    }
  }

  return [
    { $match: query },
    { $project: userIdentityFields },
    ...userNameSortStages('', 1, search),
    { $limit: OWNER_SUGGESTION_LIMIT },
    { $project: userIdentityFields },
  ]
}

export function formatUserIdentity(user) {
  return {
    id: user._id.toString(),
    email: user.email,
    firstName: user.first_name,
    lastName: user.last_name,
  }
}
