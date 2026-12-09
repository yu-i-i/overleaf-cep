import type {
  projectFilters,
  projectSortFields,
  sortOrders,
} from '../list-query.mts'
import { MergeAndOverride } from '../../../../types/utils'
import { User } from '../user/api'

export type Page = {
  size: number
  number: number
}

export type Filter = (typeof projectFilters)[number]

export type Sort = {
  by: (typeof projectSortFields)[number]
  order: (typeof sortOrders)[number]
}

export type Filters = Partial<Record<Filter, boolean>> & {
  search?: string
}

export type GetProjectsRequestBody = {
  page: Page
  sort: Sort
  filters: Filters
}

export type UserRef = Pick<User, 'id' | 'email' | 'firstName' | 'lastName'>

export type ProjectApi = {
  id: string
  name: string
  owner?: string
  ownerInfo?: UserRef
  activityUser?: UserRef
  collaborators: UserRef[]
  lastUpdated: Date
  lastUpdatedBy: string | null
  trashed: boolean
  deleted: boolean
  inactive?: boolean
  deleterId?: string
  deletedAt?: Date
}

export type Project = MergeAndOverride<
  ProjectApi,
  {
    lastUpdated: string
    deletedAt?: string
    selected?: boolean
  }
>

export type GetProjectsResponseBody = {
  page: Page
  totalSize?: number
  projects: Project[]
  scopedOwner?: UserRef
}
