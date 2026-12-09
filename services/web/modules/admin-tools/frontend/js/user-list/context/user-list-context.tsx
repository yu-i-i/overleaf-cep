import {
  createContext,
  ReactNode,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react'
import { useTranslation } from 'react-i18next'
import getMeta from '@/utils/meta'
import usePersistedState from '@/shared/hooks/use-persisted-state'
import {
  AuthMethod,
  Filter,
  GetUsersResponseBody,
  User,
  Sort,
} from '../../../../types/user/api'
import { getUserCount, getUsers } from '../util/api'

export type { Filter } from '../../../../types/user/api'

const selfId = getMeta('ol-user_id')
const availableAuthMethods: AuthMethod[] = getMeta('ol-availableAuthMethods') ?? []
const filterKeys: Filter[] = [
  'all',
  'admin',
  'suspended',
  'inactive',
  ...(availableAuthMethods.length === 1 ? [] : availableAuthMethods),
  'deleted',
]

export type UserListContextValue = {
  error: Error | null
  filter: Filter
  filterTranslations: Map<Filter, string>
  totalUsersCount: number | null
  countFailed: boolean
  retryCount: () => void
  isLoading: boolean
  isSorting: boolean
  appliedSort: Sort | null
  showSortProgress: boolean
  refreshUsers: () => void
  removeUserFromView: (user: User) => void
  searchText: string
  selectFilter: (filter: Filter) => void
  selectedUserIds: Set<string>
  selectedUsers: User[]
  selectOrUnselectAllUsers: (selected: boolean) => void
  selfVisibleCount: number
  setSearchText: (search: string) => void
  setSort: React.Dispatch<React.SetStateAction<Sort>>
  sort: Sort
  toggleSelectedUser: (userId: string, selected?: boolean) => void
  updateUserViewData: (user: User) => void
  visibleUsers: User[]
  currentPage: number
  setCurrentPage: React.Dispatch<React.SetStateAction<number>>
  totalPages: number | null
  usersPerPage: number
  setUsersPerPage: (size: number) => void
}

export const UserListContext = createContext<UserListContextValue | undefined>(undefined)

export function UserListProvider({
  active,
  children,
}: {
  active: boolean
  children: ReactNode
}) {
  const { t } = useTranslation()
  const filterTranslations = useMemo(
    () => new Map(filterKeys.map(key => [key, t(`user_category_${key}`)])),
    [t]
  )

  const [storedFilter, setFilter] = usePersistedState<Filter>('user-list-filter', 'all')
  const filter = filterKeys.includes(storedFilter) ? storedFilter : 'all'
  const [sort, setSort] = useState<Sort>({ by: 'name', order: 'asc' })
  const [currentPage, setCurrentPage] = useState(1)
  const [usersPerPage, setUsersPerPageState] = useState(20)
  const [searchText, setSearchTextState] = useState('')
  const lastNonSearchPage = useRef(1)
  const [revision, setRevision] = useState(0)
  const [selection, setSelection] = useState(() => new Map<string, User>())
  const [response, setResponse] = useState<{
    key: string
    revision: number
    sort: Sort
    scope: string
    countKey: string
    data: GetUsersResponseBody
  } | null>(null)
  const [failure, setFailure] = useState<{
    key: string
    revision: number
    error: Error
  } | null>(null)

  const setSearchText = useCallback((search: string) => {
    if (search === searchText) return
    if (!searchText && search) lastNonSearchPage.current = currentPage
    setCurrentPage(search ? 1 : lastNonSearchPage.current)
    setSearchTextState(search)
  }, [searchText, currentPage])

  const setUsersPerPage = useCallback((size: number) => {
    if (size === usersPerPage) return
    const resizePage = (page: number) =>
      Math.floor(((page - 1) * usersPerPage) / size) + 1
    setCurrentPage(resizePage)
    lastNonSearchPage.current = resizePage(lastNonSearchPage.current)
    setUsersPerPageState(size)
  }, [usersPerPage])

  const filters = useMemo(() => ({ [filter]: true, search: searchText }), [filter, searchText])
  const countKey = JSON.stringify([filters, revision])
  const [count, setCount] = useState<{ key: string; total: number; recovery: number | null } | null>(null)
  const [failedCountKey, setFailedCountKey] = useState<string | null>(null)
  const [countAttempt, setCountAttempt] = useState(0)
  const retryCount = useCallback(() => setCountAttempt(attempt => attempt + 1), [])

  const request = useMemo(() => ({
    filters,
    sort,
    page: { number: currentPage, size: usersPerPage },
  }), [filters, sort, currentPage, usersPerPage])
  const requestKey = JSON.stringify(request)
  const scope = JSON.stringify([filter, searchText, usersPerPage])

  useEffect(() => {
    if (!active) {
      setResponse(null)
      setCount(null)
      setFailure(null)
      setFailedCountKey(null)
      return
    }
    if (response?.key === requestKey && response.revision === revision) return

    let cancelled = false
    setFailure(null)
    getUsers(request)
      .then(data => {
        if (cancelled) return
        const result = {
          key: JSON.stringify({ ...request, page: { number: data.page.number, size: data.page.size } }),
          revision,
          sort: request.sort,
          scope,
          countKey,
          data,
        }
        setResponse(result)
        if (data.totalSize !== undefined) {
          setCount({ key: countKey, total: data.totalSize, recovery: null })
        }
        setCurrentPage(data.page.number)
        setSelection(previous => {
          if (!previous.size) return previous
          const next = new Map(previous)
          for (const user of data.users) {
            if (next.has(user.id)) next.set(user.id, user)
          }
          return next
        })
      })
      .catch(error => {
        if (!cancelled) setFailure({ key: requestKey, revision, error })
      })
    return () => { cancelled = true }
  }, [active, request, requestKey, revision, scope, countKey, response])

  const pageData = response?.key === requestKey ? response.data : null
  const error = failure?.key === requestKey && failure.revision === revision
    ? failure.error
    : null
  const isLoading = !error && (!pageData || response?.revision !== revision)
  const appliedSort = response?.scope === scope ? response.sort : null
  const isSorting = active && isLoading && !!appliedSort &&
    (appliedSort.by !== sort.by || appliedSort.order !== sort.order)
  const pendingSort = isSorting ? JSON.stringify(sort) : null
  const [delayedSort, setDelayedSort] = useState<string | null>(null)
  useEffect(() => {
    if (!pendingSort) {
      setDelayedSort(null)
      return
    }

    // Match the project list: avoid flashing the spinner for fast sorts.
    const timeout = window.setTimeout(() => setDelayedSort(pendingSort), 180)
    return () => window.clearTimeout(timeout)
  }, [pendingSort])
  const showSortProgress = pendingSort !== null && delayedSort === pendingSort

  const displayedPage = isSorting ? response?.data : pageData
  const visibleUsers = useMemo(() => displayedPage?.users ?? [], [displayedPage])
  const recovery = currentPage > 1 && pageData?.users.length === 0 ? currentPage : null
  const matchingCount = count?.key === countKey ? count : null
  const needsCount = active && response?.countKey === countKey &&
    (!matchingCount || (recovery !== null && matchingCount.recovery !== recovery))
  useEffect(() => {
    if (!needsCount) return
    let cancelled = false
    setFailedCountKey(null)
    getUserCount(filters)
      .then(({ totalSize }) => {
        if (cancelled) return
        // A newer page may have supplied an exact total while this request was running.
        setCount(current => current === count ? { key: countKey, total: totalSize, recovery } : current)
      })
      .catch(() => {
        if (!cancelled) setFailedCountKey(countKey)
      })
    return () => { cancelled = true }
  }, [needsCount, filters, countKey, recovery, countAttempt, count])
  const totalUsersCount = needsCount ? null : matchingCount?.total ?? null
  const totalPages = totalUsersCount === null ? null : Math.ceil(totalUsersCount / usersPerPage)
  const countFailed = needsCount && failedCountKey === countKey
  useEffect(() => {
    if (totalPages !== null) {
      setCurrentPage(page => Math.min(page, Math.max(1, totalPages)))
    }
  }, [totalPages])
  const selectedUsers = useMemo(() => [...selection.values()], [selection])
  const selectedUserIds = useMemo(() => new Set(selection.keys()), [selection])

  const toggleSelectedUser = useCallback((id: string, selected?: boolean) => {
    setSelection(previous => {
      const next = new Map(previous)
      if (selected ?? !previous.has(id)) {
        const user = visibleUsers.find(user => user.id === id)
        if (id !== selfId && user) next.set(id, user)
      } else {
        next.delete(id)
      }
      return next
    })
  }, [visibleUsers])

  const selectOrUnselectAllUsers = useCallback((checked: boolean) => {
    setSelection(previous => {
      const next = new Map(previous)
      for (const user of visibleUsers) {
        if (checked && user.id !== selfId) next.set(user.id, user)
        else next.delete(user.id)
      }
      return next
    })
  }, [visibleUsers])

  const selectFilter = useCallback((filter: Filter) => {
    setFilter(filter)
    setSort(previous => {
      if (filter === 'deleted' && previous.by === 'signUpDate') {
        return { ...previous, by: 'deletedAt' }
      }
      if (filter !== 'deleted' && previous.by === 'deletedAt') {
        return { ...previous, by: 'signUpDate' }
      }
      return previous
    })
    setSelection(new Map())
    lastNonSearchPage.current = 1
    setCurrentPage(1)
  }, [setFilter])

  const refreshUsers = useCallback(() => setRevision(value => value + 1), [])
  const removeUserFromView = useCallback((user: User) => {
    toggleSelectedUser(user.id, false)
    refreshUsers()
  }, [toggleSelectedUser, refreshUsers])

  const value = useMemo<UserListContextValue>(() => ({
    error,
    filter,
    filterTranslations,
    totalUsersCount,
    countFailed,
    retryCount,
    isLoading,
    isSorting,
    appliedSort,
    showSortProgress,
    refreshUsers,
    removeUserFromView,
    searchText,
    selectFilter,
    selectedUserIds,
    selectedUsers,
    selectOrUnselectAllUsers,
    selfVisibleCount: visibleUsers.some(user => user.id === selfId) ? 1 : 0,
    setSearchText,
    setSort,
    sort,
    toggleSelectedUser,
    updateUserViewData: refreshUsers,
    visibleUsers,
    currentPage,
    setCurrentPage,
    totalPages,
    usersPerPage,
    setUsersPerPage,
  }), [
    error, filter, filterTranslations, totalUsersCount, countFailed, retryCount, totalPages, visibleUsers, isLoading,
    isSorting, appliedSort, showSortProgress,
    refreshUsers, removeUserFromView, searchText, selectFilter, selectedUserIds,
    selectedUsers, selectOrUnselectAllUsers, setSearchText, sort,
    toggleSelectedUser, currentPage, usersPerPage, setUsersPerPage,
  ])

  return (
    <UserListContext.Provider value={value}>
      {children}
    </UserListContext.Provider>
  )
}

export function useUserListContext() {
  const context = useContext(UserListContext)
  if (!context) {
    throw new Error('UserListContext is only available inside UserListProvider')
  }
  return context
}
