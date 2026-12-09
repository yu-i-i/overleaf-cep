import { useTranslation } from 'react-i18next'
import ProjectListTable from './table/project-list-table'
import SearchForm from './search-form'
import ProjectsDropdown from './dropdown/projects-dropdown'
import SortByDropdown from './dropdown/sort-by-dropdown'
import ProjectTools from './table/project-tools/project-tools'
import ProjectListTitle from './title/project-list-title'
import OLButton from '@/shared/components/ol/ol-button'
import OLCol from '@/shared/components/ol/ol-col'
import OLRow from '@/shared/components/ol/ol-row'
import { TableContainer } from '@/shared/components/ol/ol-table'
import DashApiError from '@/features/project-list/components/dash-api-error'
import getMeta from '@/utils/meta'
import DefaultNavbar from '@/shared/components/navbar/default-navbar'
import Footer from '@/shared/components/footer/footer'
import SidebarDsNav from './sidebar/sidebar-ds-nav'
import overleafLogo from '@/shared/svgs/overleaf-a-ds-solution-mallard.svg'
import overleafLogoDark from '@/shared/svgs/overleaf-a-ds-solution-mallard-dark.svg'
import { getUserName } from '../util/user'
import { useProjectListContext } from '../context/project-list-context'
import Pagination from '@/shared/components/pagination-cep'
import ProjectListSummary from './project-list-summary'
import { useActiveOverallTheme } from '@/shared/hooks/use-active-overall-theme'

export function ProjectListDsNav() {

  const navbarProps = getMeta('ol-navbar')
  const footerProps = getMeta('ol-footer')

  const { t } = useTranslation()
  const {
    error,
    isLoading,
    hasLoaded,
    searchText,
    setSearchText,
    selectedProjects,
    filter,
    projectsOwnerId,
    scopedOwner,
    currentPage,
    setCurrentPage,
    totalPages,
    countFailed,
    retryCount,
  } = useProjectListContext()
  const activeOverallTheme = useActiveOverallTheme()

  const userName = projectsOwnerId ? getUserName(scopedOwner) : t('all_users')
  const tableTopArea = (
    <div className="pt-2 pb-3 d-md-none d-flex gap-3">
      <div className="pt-1 fs-5 fw-bold" translate="no">
         {userName}
      </div>
      <SearchForm
        inputValue={searchText}
        setInputValue={setSearchText}
        className="overflow-hidden flex-grow-1"
      />
    </div>
  )

  return (
    <div className="project-ds-nav-page website-redesign red-nav-bar-for-admins">
      <div className="manage-projects-page">
        <DefaultNavbar
          {...navbarProps}
          overleafLogo={
            activeOverallTheme === 'dark' ? overleafLogoDark : overleafLogo
          }
          showCloseIcon
        />
      </div>
      <div className="project-list-wrapper">
        <SidebarDsNav />
        <div className="project-ds-nav-content-and-messages">
          <div className="project-ds-nav-content">
            <div className="project-ds-nav-main">
              {error ? <DashApiError /> : ''}
              <main aria-labelledby="main-content" aria-busy={isLoading}>
                <div className="project-list-header-row position-relative">
                  <ProjectListTitle
                    filter={filter}
                    className="text-truncate d-none d-md-block"
                  />
                  <div className="project-tools">
                    <div className="d-none d-md-block">
                      {selectedProjects.length !== 0 && <ProjectTools />}
                    </div>
                  </div>
                </div>
                <div className="project-ds-nav-project-list">
                  <OLRow className="d-none d-md-block">
                    <OLCol lg={7}>
                      <SearchForm
                        inputValue={searchText}
                        setInputValue={setSearchText}
                      />
                    </OLCol>
                  </OLRow>
                  <div className="mt-1 d-md-none">
                    <div
                      role="toolbar"
                      className="projects-toolbar"
                      aria-label={t('projects')}
                    >
                      <ProjectsDropdown />
                      <SortByDropdown />
                    </div>
                  </div>
                  <div className="mt-3">
                    <TableContainer bordered>
                      {tableTopArea}
                      <ProjectListTable />
                    </TableContainer>
                  </div>
                  <div className="mt-3">
                    {hasLoaded && <ProjectListSummary />}
                  </div>
                  <div className="mt-3">
                    {hasLoaded && totalPages !== null && (
                      <Pagination
                        currentPage={currentPage}
                        totalPages={totalPages}
                        onPageChange={setCurrentPage}
                      />
                    )}
                    {countFailed && (
                      <div className="text-center">
                        <OLButton variant="secondary" size="sm" onClick={retryCount}>
                          {t('try_again')}
                        </OLButton>
                      </div>
                    )}
                  </div>
                </div>
              </main>
            </div>
            <Footer {...footerProps} />
          </div>
        </div>
      </div>
    </div>
  )
}
