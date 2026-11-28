import ProjectGetter from '../../../../app/src/Features/Project/ProjectGetter.mjs'
import ProjectHelper from '../../../../app/src/Features/Project/ProjectHelper.mjs'
import CollaboratorsGetter from '../../../../app/src/Features/Collaborators/CollaboratorsGetter.mjs'
import PrivilegeLevels from '../../../../app/src/Features/Authorization/PrivilegeLevels.mjs'

const { ProjectAccess } = CollaboratorsGetter

export async function access(userId, projectId) {
  const project = await ProjectGetter.promises.getProject(projectId, {
    ...ProjectAccess.PROJECTION,
    archived: 1,
    trashed: 1,
    name: 1,
  })
  if (!project || ProjectHelper.isArchivedOrTrashed(project, userId))
    return null
  const rights = new ProjectAccess(project)
  if (!rights.isUserInvitedMember(userId)) return null
  const writable =
    rights.isOwner(userId) ||
    rights.isUserInvitedReadWriteMember(userId) ||
    rights.privilegeLevelForUser(userId) === PrivilegeLevels.REVIEW
  return { name: project.name, mode: writable ? 'edit' : 'export' }
}
