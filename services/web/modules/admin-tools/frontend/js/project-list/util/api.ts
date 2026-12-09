import {
  GetProjectsResponseBody,
  GetProjectsRequestBody,
} from '../../../../types/project/api'
import { deleteJSON, postJSON } from '@/infrastructure/fetch-json'

export type TransferOwnershipOptions = {
  user_id: string
  skipEmails: boolean
}

function projectsUrl(userId: string | null) {
  return userId ? `/admin/user/${userId}/projects` : '/admin/projects'
}

export function getProjects({
  userId,
  ...body
}: GetProjectsRequestBody & {
  userId: string | null
}): Promise<GetProjectsResponseBody> {
  return postJSON(projectsUrl(userId), { body })
}

export function getProjectCount({
  userId,
  filters,
}: Pick<GetProjectsRequestBody, 'filters'> & {
  userId: string | null
}): Promise<{ totalSize: number }> {
  return postJSON(`${projectsUrl(userId)}/count`, { body: { filters } })
}

export function deleteProject(projectId: string) {
  return deleteJSON(`/admin/project/${projectId}`)
}

export function purgeProject(projectId: string) {
  return deleteJSON(`/admin/project/${projectId}/purge`)
}

export function undeleteProject(projectId: string, userId: string) {
  return postJSON(`/admin/project/${projectId}/undelete`, { body: { userId } })
}

export function trashProjectForUser(projectId: string, userId: string) {
  return postJSON(`/admin/project/${projectId}/trash`, { body: { userId } })
}

export function untrashProjectForUser(projectId: string, userId: string) {
  return postJSON(`/admin/project/${projectId}/untrash`, { body: { userId } })
}
export function transferProjectOwnership(
  projectId: string,
  options: TransferOwnershipOptions
) {
  return postJSON(`/project/${projectId}/transfer-ownership`, {
    body: { ...options },
  })
}
