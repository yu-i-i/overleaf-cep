import { useCallback, useRef, useEffect } from 'react'
import { useTranslation } from 'react-i18next'
import UserListTableRow from './user-list-table-row'
import { useUserListContext } from '../../context/user-list-context'
import useSort from '../../hooks/use-sort'
import { SortByButton } from '../../../components/list-sort-button'
import OLTable from '@/shared/components/ol/ol-table'
import OLFormCheckbox from '@/shared/components/ol/ol-form-checkbox'
import OLSpinner from '@/shared/components/ol/ol-spinner'

function UserListTable() {
  const { t } = useTranslation()
  const {
    visibleUsers,
    isLoading,
    error,
    sort,
    appliedSort,
    isSorting,
    showSortProgress,
    selectedUserIds,
    selectOrUnselectAllUsers,
    selfVisibleCount,
    filter,
  } = useUserListContext()
  const { handleSort } = useSort()
  const displayedSort = appliedSort ?? sort
  const checkAllRef = useRef<HTMLInputElement>(null)
  const selectableCount = visibleUsers.length - selfVisibleCount
  const selectedCount = visibleUsers.filter(user => selectedUserIds.has(user.id)).length

  const handleAllUsersCheckboxChange = useCallback(
    (event: React.ChangeEvent<HTMLInputElement>) => {
      selectOrUnselectAllUsers(event.target.checked)
    },
    [selectOrUnselectAllUsers]
  )

  useEffect(() => {
    if (checkAllRef.current) {
      checkAllRef.current.indeterminate =
        selectedCount > 0 && selectedCount < selectableCount
    }
  }, [selectedCount, selectableCount])

  return (
    <OLTable
      className="user-dash-table"
      container={false}
      hover
      {...(isLoading || error ? { inert: '' } : {})}
    >
      <caption className="visually-hidden">{t('users_list')}</caption>
      <thead className="visually-hidden-max-md">
        <tr>
          <th
            className="dash-cell-checkbox d-none d-md-table-cell"
            aria-label={t('select_users')}
          >
            <OLFormCheckbox
              name="select_all_users"
              autoComplete="off"
              onChange={handleAllUsersCheckboxChange}
              checked={selectableCount > 0 && selectedCount === selectableCount}
              disabled={selectableCount === 0}
              aria-label={t('select_all_users')}
              inputRef={checkAllRef}
            />
          </th>
          <th
            className="dash-cell-name"
            aria-label={t('title')}
            aria-sort={
              displayedSort.by === 'name'
                ? displayedSort.order === 'asc'
                  ? 'ascending'
                  : 'descending'
                : undefined
            }
          >
            <SortByButton
              column="name"
              text={t('name')}
              sort={sort}
              appliedSort={appliedSort}
              showSortProgress={showSortProgress}
              onClick={() => handleSort('name')}
            />
          </th>
          <th
            className="dash-cell-email-date d-md-none"
            aria-label={t('date_and_owner')}
          >
            {t('date_and_owner')}
          </th>
          <th
            className="dash-cell-email d-none d-md-table-cell"
            aria-label={t('email')}
            aria-sort={
              displayedSort.by === 'email'
                ? displayedSort.order === 'asc'
                  ? 'ascending'
                  : 'descending'
                : undefined
            }
          >
            <SortByButton
              column="email"
              text={t('email')}
              sort={sort}
              appliedSort={appliedSort}
              showSortProgress={showSortProgress}
              onClick={() => handleSort('email')}
            />
          </th>
          {filter !== 'deleted' ? (
            <th
              className="dash-cell-date-signup d-none d-md-table-cell"
              aria-label={t('signed_up')}
              aria-sort={
                displayedSort.by === 'signUpDate'
                  ? displayedSort.order === 'asc'
                    ? 'ascending'
                    : 'descending'
                  : undefined
              }
            >
              <SortByButton
                column="signUpDate"
                text={t('signed_up')}
                sort={sort}
                appliedSort={appliedSort}
                showSortProgress={showSortProgress}
                onClick={() => handleSort('signUpDate')}
              />
            </th>
          ) : (
            <th
              className="dash-cell-date-signup d-none d-md-table-cell"
              aria-label={t('deleted_at')}
              aria-sort={
                displayedSort.by === 'deletedAt'
                  ? displayedSort.order === 'asc'
                    ? 'ascending'
                    : 'descending'
                  : undefined
              }
            >
              <SortByButton
                column="deletedAt"
                text={t('deleted_at')}
                sort={sort}
                appliedSort={appliedSort}
                showSortProgress={showSortProgress}
                onClick={() => handleSort('deletedAt')}
              />
            </th>
          )}
          <th
            className="dash-cell-date-active d-none d-md-table-cell"
            aria-label={t('last_active')}
            aria-sort={
              displayedSort.by === 'lastActive'
                ? displayedSort.order === 'asc'
                  ? 'ascending'
                  : 'descending'
                : undefined
            }
          >
            <SortByButton
              column="lastActive"
              text={t('last_active')}
              sort={sort}
              appliedSort={appliedSort}
              showSortProgress={showSortProgress}
              onClick={() => handleSort('lastActive')}
            />
          </th>
          <th className="dash-cell-actions" aria-label={t('actions')}>
            {t('actions')}
          </th>
        </tr>
      </thead>
      <tbody>
        {visibleUsers.length > 0 ? (
          visibleUsers.map(u => (
            <UserListTableRow
              user={u}
              selected={selectedUserIds.has(u.id)}
              key={u.id}
              filter={filter}
            />
          ))
        ) : (
          <tr className="no-users">
            <td className="text-center" colSpan={6}>
              {isLoading && !isSorting ? (
                <div className="d-flex align-items-center justify-content-center gap-2 py-3" role="status">
                  <OLSpinner size="sm" />
                  <span>{t('loading')}</span>
                </div>
              ) : !error ? t('no_users') : null}
            </td>
          </tr>
        )}
      </tbody>
    </OLTable>
  )
}

export default UserListTable
