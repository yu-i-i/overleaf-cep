import type {
  sortOrders,
  userAuthMethods,
  userFilters,
  userSortFields,
} from '../list-query.mts'
import { MergeAndOverride } from '../../../../types/utils'

export type Page = {
  size: number
  number: number
}

export type AuthMethod = (typeof userAuthMethods)[number]
export type Filter = (typeof userFilters)[number]

export type Sort = {
  by: (typeof userSortFields)[number]
  order: (typeof sortOrders)[number]
}

export type Filters = Partial<Record<Filter, boolean>> & {
  search?: string
}

export type GetUsersRequestBody = {
  page: Page
  sort: Sort
  filters: Filters
}

export type UserApi = {
  id: string
  email: string
  firstName: string
  lastName: string
  isAdmin: boolean
  loginCount: number
  signUpDate: Date
  lastActive?: Date
  lastLoggedIn?: Date
  authMethods: string[]
  allowUpdateDetails: boolean
  allowUpdateIsAdmin: boolean
  suspended: boolean
  inactive: boolean
  deleted?: boolean
  deletedAt?: Date
}

export type User = MergeAndOverride<
  UserApi,
  {
    signUpDate: string
    lastActive?: string
    lastLoggedIn?: string
    deletedAt?: string
    selected?: boolean
  }
>

export type GetUsersResponseBody = {
  page: Page
  totalSize?: number
  users: User[]
}
