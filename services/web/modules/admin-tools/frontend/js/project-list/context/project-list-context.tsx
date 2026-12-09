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
import usePersistedState from '@/shared/hooks/use-persisted-state'
import {
  Filter,
  GetProjectsResponseBody,
  UserRef,
  Project,
  Sort,
} from '../../../../types/project/api'
import { getProjectCount, getProjects } from '../util/api'

export type { Filter } from '../../../../types/project/api'

export type ProjectListContextValue = {
  error: Error | null
  filter: Filter
  countFailed: boolean
  retryCount: () => void
  isLoading: boolean
  hasLoaded: boolean
  appliedSort: Sort | null
  showSortProgress: boolean
  removeProjectFromView: (project: Project) => void
  selectFilter: (filter: Filter) => void
  selectedProjectIds: Set<string>
  selectedProjects: Project[]
  selectOrUnselectAllProjects: (checked: boolean) => void
  searchText: string
  setSearchText: React.Dispatch<React.SetStateAction<string>>
  setSelectedProjectIds: React.Dispatch<React.SetStateAction<Set<string>>>
  setSort: React.Dispatch<React.SetStateAction<Sort>>
  sort: Sort
  toggleSelectedProject: (projectId: string, selected?: boolean) => void
  totalProjectsCount: number | null
  projectsOwnerId: string | null
  scopedOwner?: UserRef
  updateProjectViewData: (newProjectData: Project) => void
  visibleProjects: Project[]
  currentPage: number
  setCurrentPage: React.Dispatch<React.SetStateAction<number>>
  totalPages: number | null
  projectsPerPage: number
  setProjectsPerPage: React.Dispatch<React.SetStateAction<number>>
}

export const ProjectListContext = createContext<
  ProjectListContextValue | undefined
>(undefined)

type ProjectListProviderProps = {
  projectsOwnerId: string | null
  children: ReactNode
}

export function ProjectListProvider({
  projectsOwnerId,
  children,
}: ProjectListProviderProps) {
  const [filter, setFilter] = usePersistedState<Filter>(
    'admin-project-list-filter',
    'owned'
  )
  const [sort, setSort] = useState<Sort>({
    by: filter === 'deleted' ? 'deletedAt' : 'lastUpdated',
    order: 'desc',
  })
  const [searchText, setSearchTextState] = useState('')
  const [currentPage, setCurrentPage] = useState(1)
  const [projectsPerPage, setProjectsPerPageState] = useState(20)
  const [revision, setRevision] = useState(0)
  const [selectedProjectIds, setSelectedProjectIds] = useState(
    () => new Set<string>()
  )
  const [response, setResponse] = useState<{
    key: string
    revision: number
    scope: string
    sort: Sort
    countKey: string
    data: GetProjectsResponseBody
  } | null>(null)
  const [count, setCount] = useState<{
    key: string
    totalSize: number
    recoveryPage: number | null
  } | null>(null)
  const [failedCountKey, setFailedCountKey] = useState<string | null>(null)
  const [countAttempt, setCountAttempt] = useState(0)
  const retryCount = useCallback(() => {
    setFailedCountKey(null)
    setCountAttempt(attempt => attempt + 1)
  }, [])
  const [failure, setFailure] = useState<{
    key: string
    revision: number
    error: Error
  } | null>(null)
  const lastNonSearchPageRef = useRef(1)

  const setSearchText = useCallback<
    React.Dispatch<React.SetStateAction<string>>
  >(
    (value) => {
      const next = typeof value === 'function' ? value(searchText) : value
      if (next === searchText) return
      if (!searchText && next) lastNonSearchPageRef.current = currentPage
      setCurrentPage(next ? 1 : lastNonSearchPageRef.current)
      setSearchTextState(next)
    },
    [searchText, currentPage]
  )

  const setProjectsPerPage = useCallback<
    React.Dispatch<React.SetStateAction<number>>
  >(
    (value) => {
      const size = typeof value === 'function' ? value(projectsPerPage) : value
      setCurrentPage(
        (page) => Math.floor(((page - 1) * projectsPerPage) / size) + 1
      )
      lastNonSearchPageRef.current =
        Math.floor(
          ((lastNonSearchPageRef.current - 1) * projectsPerPage) / size
        ) + 1
      setProjectsPerPageState(size)
    },
    [projectsPerPage]
  )

  useEffect(() => {
    setCurrentPage(1)
    lastNonSearchPageRef.current = 1
  }, [projectsOwnerId])

  const countRequest = useMemo(
    () => ({
      userId: projectsOwnerId,
      filters: { [filter]: true, search: searchText },
    }),
    [projectsOwnerId, filter, searchText]
  )
  const countKey = JSON.stringify([countRequest, revision])
  const scope = JSON.stringify(countRequest)
  const request = useMemo(
    () => ({
      ...countRequest,
      sort,
      page: { number: currentPage, size: projectsPerPage },
    }),
    [countRequest, sort, currentPage, projectsPerPage]
  )
  const requestKey = JSON.stringify(request)

  useEffect(() => {
    setSelectedProjectIds(new Set())
  }, [requestKey])

  useEffect(() => {
    if (response?.key === requestKey && response.revision === revision) return

    let cancelled = false
    setFailure(null)
    getProjects(request)
      .then((data) => {
        if (cancelled) return
        const key = JSON.stringify({ ...request, page: data.page })
        setResponse({ key, revision, scope, sort: request.sort, data, countKey })
        if (data.totalSize !== undefined) {
          setCount({ key: countKey, totalSize: data.totalSize, recoveryPage: null })
        }
        setCurrentPage(data.page.number)
      })
      .catch((error) => {
        if (cancelled) return
        setFailure({ key: requestKey, revision, error })
      })
    return () => {
      cancelled = true
    }
  }, [request, requestKey, revision, countKey, scope, response])

  const error = failure?.key === requestKey && failure.revision === revision
    ? failure.error
    : null
  const isLoading = !error && (response?.key !== requestKey || response.revision !== revision)
  // Keep rows during sorting, but never show another owner or filter's rows.
  const displayed = response?.scope === scope ? response : null
  const visibleProjects = useMemo(
    () => displayed?.data.projects ?? [],
    [displayed]
  )
  const ownerInfo = response?.data.scopedOwner
  const scopedOwner = ownerInfo?.id === projectsOwnerId ? ownerInfo : undefined
  const hasLoaded = displayed !== null
  const appliedSort = displayed?.sort ?? null
  const sortPending =
    !!appliedSort &&
    !error &&
    (appliedSort.by !== sort.by || appliedSort.order !== sort.order)
  const [sortProgressDelayElapsed, setSortProgressDelayElapsed] = useState(false)
  const showSortProgress = sortPending && sortProgressDelayElapsed

  // Delay the indicator so fast sorting requests do not flash the header.
  useEffect(() => {
    if (!sortPending) {
      setSortProgressDelayElapsed(false)
      return
    }
    const timeout = window.setTimeout(() => setSortProgressDelayElapsed(true), 180)
    return () => window.clearTimeout(timeout)
  }, [sortPending, sort.by, sort.order])
  const hasRowsResponse = response?.countKey === countKey
  // A concurrent deletion can invalidate the last page and its cached count.
  const recoveryPage =
    response?.key === requestKey &&
    hasRowsResponse &&
    currentPage > 1 &&
    response.data.projects.length === 0
      ? currentPage
      : null
  const matchingCount = count?.key === countKey ? count : null
  const needsCount = hasRowsResponse &&
    (!matchingCount || (recoveryPage !== null && matchingCount.recoveryPage !== recoveryPage))

  useEffect(() => {
    if (!needsCount) return

    let cancelled = false
    setFailedCountKey(null)
    getProjectCount(countRequest)
      .then(({ totalSize }) => {
        if (cancelled) return
        setCount(current => current === count ? { key: countKey, totalSize, recoveryPage } : current)
      })
      .catch(() => {
        if (!cancelled) setFailedCountKey(countKey)
      })
    return () => {
      cancelled = true
    }
  }, [needsCount, countRequest, countKey, countAttempt, recoveryPage, count])

  const countFailed = needsCount && failedCountKey === countKey
  const totalProjectsCount = needsCount ? null : matchingCount?.totalSize ?? null
  const totalPages = totalProjectsCount === null
    ? null
    : Math.ceil(totalProjectsCount / projectsPerPage)

  useEffect(() => {
    if (totalPages !== null) {
      setCurrentPage(page => Math.min(page, Math.max(1, totalPages)))
    }
  }, [totalPages])

  const toggleSelectedProject = useCallback(
    (projectId: string, selected?: boolean) => {
      setSelectedProjectIds((prevSelectedProjectIds) => {
        const selectedProjectIds = new Set(prevSelectedProjectIds)
        if (selected === true) {
          selectedProjectIds.add(projectId)
        } else if (selected === false) {
          selectedProjectIds.delete(projectId)
        } else if (selectedProjectIds.has(projectId)) {
          selectedProjectIds.delete(projectId)
        } else {
          selectedProjectIds.add(projectId)
        }
        return selectedProjectIds
      })
    },
    []
  )

  const selectedProjects = useMemo(() => {
    if (response?.key !== requestKey) return []
    return visibleProjects.filter((project) =>
      selectedProjectIds.has(project.id)
    )
  }, [selectedProjectIds, visibleProjects, response, requestKey])

  const selectOrUnselectAllProjects = useCallback(
    (checked: boolean) => {
      setSelectedProjectIds((prevSelectedProjectIds) => {
        const selectedProjectIds = new Set(prevSelectedProjectIds)
        for (const project of visibleProjects) {
          if (checked) {
            selectedProjectIds.add(project.id)
          } else {
            selectedProjectIds.delete(project.id)
          }
        }
        return selectedProjectIds
      })
    },
    [visibleProjects]
  )

  const selectFilter = useCallback(
    (filter: Filter) => {
      setFilter(filter)
      setSelectedProjectIds(new Set())
      lastNonSearchPageRef.current = 1
      setCurrentPage(1)

      setSort((prev) => {
        if (filter === 'deleted' && prev.by === 'lastUpdated') {
          return { ...prev, by: 'deletedAt' }
        }
        if (filter !== 'deleted' && prev.by === 'deletedAt') {
          return { ...prev, by: 'lastUpdated' }
        }
        return prev
      })
    },
    [setFilter]
  )

  // Re-query after mutations: membership, order, totals and page boundaries may change.
  const updateProjectViewData = useCallback((_project: Project) => {
    setRevision((revision) => revision + 1)
  }, [])
  const removeProjectFromView = updateProjectViewData

  const value = useMemo<ProjectListContextValue>(
    () => ({
      error,
      filter,
      scopedOwner,
      countFailed,
      retryCount,
      isLoading,
      hasLoaded,
      appliedSort,
      showSortProgress,
      removeProjectFromView,
      selectFilter,
      selectedProjects,
      selectedProjectIds,
      selectOrUnselectAllProjects,
      searchText,
      setSearchText,
      setSelectedProjectIds,
      setSort,
      sort,
      toggleSelectedProject,
      totalProjectsCount,
      updateProjectViewData,
      projectsOwnerId,
      visibleProjects,
      currentPage,
      setCurrentPage,
      totalPages,
      projectsPerPage,
      setProjectsPerPage,
    }),
    [
      error,
      filter,
      scopedOwner,
      countFailed,
      retryCount,
      isLoading,
      hasLoaded,
      appliedSort,
      showSortProgress,
      removeProjectFromView,
      selectFilter,
      selectedProjectIds,
      selectedProjects,
      selectOrUnselectAllProjects,
      searchText,
      setSearchText,
      setSelectedProjectIds,
      setSort,
      sort,
      toggleSelectedProject,
      totalProjectsCount,
      projectsOwnerId,
      updateProjectViewData,
      visibleProjects,
      currentPage,
      setCurrentPage,
      totalPages,
      projectsPerPage,
      setProjectsPerPage,
    ]
  )

  return (
    <ProjectListContext.Provider value={value}>
      {children}
    </ProjectListContext.Provider>
  )
}

export function useProjectListContext() {
  const context = useContext(ProjectListContext)
  if (!context) {
    throw new Error(
      'ProjectListContext is only available inside ProjectListProvider'
    )
  }
  return context
}
