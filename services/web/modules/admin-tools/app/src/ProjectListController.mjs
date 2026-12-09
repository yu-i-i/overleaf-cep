import Path from 'node:path'
import { performance } from 'node:perf_hooks'
import { getTotalFromPage } from './ListPagination.mjs'
import { DeletedUser } from '../../../../app/src/models/DeletedUser.mjs'
import {
  parseProjectListRequest,
  buildProjectQuery,
  buildProjectPipeline,
  collaboratorFields,
} from './ProjectListQuery.mjs'
import { zz } from '../../../../app/src/infrastructure/Validation.mjs'
import { formatUserIdentity, userIdentityFields } from './UserListQuery.mjs'
import { getOwnerSortedPage } from './ProjectOwnerSort.mjs'
import { fileURLToPath } from 'node:url'
import { expressify } from '@overleaf/promise-utils'
import SessionManager from '../../../../app/src/Features/Authentication/SessionManager.mjs'
import ProjectHelper from '../../../../app/src/Features/Project/ProjectHelper.mjs'
import ProjectDeleter from '../../../../app/src/Features/Project/ProjectDeleter.mjs'
import UserSettingsHelper from '../../../../app/src/Features/Project/UserSettingsHelper.mjs'
import { User } from '../../../../app/src/models/User.mjs'
import { Project } from '../../../../app/src/models/Project.mjs'
import { DeletedProject } from '../../../../app/src/models/DeletedProject.mjs'

const __dirname = Path.dirname(fileURLToPath(import.meta.url))

function cleanupSession(req) {
  // cleanup redirects at the end of the redirect chain
  delete req.session.postCheckoutRedirect
  delete req.session.postLoginRedirect
  delete req.session.postOnboardingRedirect
}

async function manageProjectsPage(req, res) {
  cleanupSession(req)

  const userId = SessionManager.getLoggedInUserId(req.session)
  const user = await User.findById(userId, 'ace signUpDate')

  const userSettings = await UserSettingsHelper.buildUserSettings(
    req,
    res,
    user
  )

  res.render(Path.resolve(__dirname, '../views/manage-projects-react'), {
    title: 'Manage Projects',
    userSettings,
    initialTheme: UserSettingsHelper.getInitialTheme(userSettings.overallTheme),
  })
}

function getProjectListQuery(req) {
  const options = parseProjectListRequest(req)
  const yearAgo = new Date()
  yearAgo.setFullYear(yearAgo.getFullYear() - 1)
  const query = buildProjectQuery(options, options.userId, yearAgo)
  const model = options.filter === 'deleted' ? DeletedProject : Project
  return { options, yearAgo, model, query }
}

async function getProjectCountJson(req, res) {
  const { model, query } = getProjectListQuery(req)
  const countStart = performance.now()
  const totalSize = await model.countDocuments(query).exec()
  res.append('Server-Timing', `project-count;dur=${(performance.now() - countStart).toFixed(1)}`)
  res.json({ totalSize })
}

async function getProjectsJson(req, res) {
  const { options, yearAgo, model, query } = getProjectListQuery(req)
  const ownerId = options.userId
  const pageStart = performance.now()
  const { totalSize, pageNumber, rows } = await getProjectPage(
    model,
    options,
    query
  )
  const pageDuration = performance.now() - pageStart
  const format =
    options.filter === 'deleted'
      ? _formatDeletedProjectInfo
      : _formatProjectInfo

  const projects = rows.map(project => format(project, yearAgo))
  const identitiesStart = performance.now()
  const { live, archived } = await getProjectUserIdentities(projects, ownerId)
  const identitiesDuration = performance.now() - identitiesStart
  res.append(
    'Server-Timing',
    `project-page;dur=${pageDuration.toFixed(1)}, project-identities;dur=${identitiesDuration.toFixed(1)}`
  )
  const getIdentity = id => id ? (live.get(String(id)) ?? archived.get(String(id))) : undefined
  res.json({
    ...(totalSize !== undefined && { totalSize }),
    page: { number: pageNumber, size: options.page.size },
    scopedOwner: getIdentity(ownerId),
    projects: projects.map(({ collaboratorIds, ...project }) => ({
      ...project,
      ownerInfo: getIdentity(project.owner),
      activityUser: getIdentity(project.deleted ? project.deleterId : project.lastUpdatedBy),
      collaborators: collaboratorIds.flatMap(id => {
        const collaborator = live.get(id)
        return collaborator ? [collaborator] : []
      }),
    })),
  })
}

async function getProjectUserIdentities(projects, ownerId) {
  const identityIds = [ownerId]
  for (const project of projects) {
    identityIds.push(
      project.owner,
      project.deleted ? project.deleterId : project.lastUpdatedBy
    )
  }

  const objectId = zz.coercedObjectId()
  const resolveIds = ids => [...new Set(ids.filter(Boolean).map(String))].flatMap(id => {
    const result = objectId.safeParse(id)
    return result.success ? [result.data] : []
  })
  const liveIds = resolveIds([...identityIds, ...projects.flatMap(project => project.collaboratorIds)])
  const batchSize = 500
  const live = new Map()
  for (let offset = 0; offset < liveIds.length; offset += batchSize) {
    const users = await User.find(
      { _id: { $in: liveIds.slice(offset, offset + batchSize) } },
      userIdentityFields
    ).lean().exec()
    for (const user of users) {
      live.set(String(user._id), formatUserIdentity(user))
    }
  }

  // Archived accounts can still identify project owners and activity.
  const missingIds = resolveIds(identityIds).filter(id => !live.has(String(id)))
  const archived = new Map()
  for (let offset = 0; offset < missingIds.length; offset += batchSize) {
    const rows = await DeletedUser.aggregate([
      { $match: { 'user._id': { $in: missingIds.slice(offset, offset + batchSize) } } },
      { $sort: { _id: 1 } },
      {
        $group: {
          _id: '$user._id',
          user: {
            $first: {
              _id: '$user._id',
              email: '$user.email',
              first_name: '$user.first_name',
              last_name: '$user.last_name',
            },
          },
        },
      },
    ]).exec()
    for (const row of rows) {
      archived.set(String(row.user._id), formatUserIdentity(row.user))
    }
  }
  return { live, archived }
}

async function getProjectPage(model, options, query) {
  const sortByOwner = options.sort.by === 'owner' && !options.userId
  // Only name sorts need English collation. Date sorts can use simple indexes.
  const collation = options.sort.by === 'title' || sortByOwner
    ? { locale: 'en', strength: 2 }
    : { locale: 'simple' }
  const aggregate = (pipeline, sortCollation = collation) =>
    model
      .aggregate(pipeline)
      .collation(sortCollation)
      .allowDiskUse(true)
      .exec()

  if (sortByOwner) {
    const collections = {
      users: User.collection.name,
      deletedUsers: DeletedUser.collection.name,
      projects: model.collection.name,
    }
    return getOwnerSortedPage(options, query, collections, aggregate)
  }

  const pageNumber = options.page.number
  const rows = await aggregate(buildProjectPipeline(options, query, pageNumber))
  return { totalSize: getTotalFromPage(options.page, rows.length), pageNumber, rows }
}

function _formatProjectInfo(project, maxDate) {
  const owner_ref = project.owner_ref
  const collaboratorIds = [...new Set(
    collaboratorFields.flatMap(field => (project[field] ?? []).filter(Boolean).map(String))
  )].filter(id => id !== String(owner_ref))
  const trashed = owner_ref
    ? ProjectHelper.isTrashed(project, owner_ref)
    : false

  return {
    id: project._id.toString(),
    name: project.name,
    owner: owner_ref,
    collaboratorIds,
    lastUpdated: project.lastUpdated?.toISOString(),
    lastUpdatedBy: project.lastUpdatedBy,
    inactive: project.lastOpened < maxDate,
    trashed,
    deleted: false,
  }
}

function _formatDeletedProjectInfo(deletedProject, maxDate) {
  return {
    ..._formatProjectInfo(deletedProject.project, maxDate),
    deleted: true,
    deletedAt: deletedProject.deleterData?.deletedAt?.toISOString(),
    deleterId: deletedProject.deleterData?.deleterId,
  }
}

async function trashProjectForUser(req, res) {
  const projectId = req.params.project_id
  const { userId } = req.body
  await ProjectDeleter.promises.trashProject(projectId, userId)
  res.sendStatus(200)
}

async function untrashProjectForUser(req, res) {
  const projectId = req.params.project_id
  const { userId } = req.body
  await ProjectDeleter.promises.untrashProject(projectId, userId)
  res.sendStatus(200)
}

async function deleteProject(req, res) {
  const projectId = req.params.project_id
  const deleterId = SessionManager.getLoggedInUserId(req.session)
  const options = { deleterUser: { _id: deleterId } }
  const deletedProjectData = await ProjectDeleter.promises.deleteProject(
    projectId,
    options
  )
  return res.json(deletedProjectData)
}

async function undeleteProject(req, res) {
  const projectId = req.params.project_id
  const { userId } = req.body
  const undelededProject = await ProjectDeleter.promises.undeleteProject(
    projectId,
    { userId }
  )
  await ProjectDeleter.promises.untrashProject(projectId, userId)

  return res.json({
    name: undelededProject.name,
  })
}

async function purgeDeletedProject(req, res) {
  const projectId = req.params.project_id
  await ProjectDeleter.promises.expireDeletedProject(projectId)
  res.sendStatus(200)
}

export default {
  manageProjectsPage: expressify(manageProjectsPage),
  getProjectsJson: expressify(getProjectsJson),
  getProjectCountJson: expressify(getProjectCountJson),
  deleteProject: expressify(deleteProject),
  undeleteProject: expressify(undeleteProject),
  purgeDeletedProject: expressify(purgeDeletedProject),
  trashProjectForUser: expressify(trashProjectForUser),
  untrashProjectForUser: expressify(untrashProjectForUser),
}
