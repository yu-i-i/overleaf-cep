import { useTranslation } from 'react-i18next'
import MaterialIcon from '@/shared/components/material-icon'
import OLSpinner from '@/shared/components/ol/ol-spinner'

type Sort = { by: string; order: 'asc' | 'desc' }

type SortBtnOwnProps = {
  column: string
  sort: Sort
  appliedSort?: Sort | null
  showSortProgress?: boolean
  text: string
  onClick: () => void
}

type WithContentProps = {
  iconType?: string
  showSpinner?: boolean
  screenReaderText: string
}

export type SortBtnProps = SortBtnOwnProps & WithContentProps

function withContent<T extends SortBtnOwnProps>(
  WrappedComponent: React.ComponentType<T & WithContentProps>
) {
  function WithContent(hocProps: T) {
    const { t } = useTranslation()
    const { column, text, sort, appliedSort, showSortProgress } = hocProps
    const displayedSort = appliedSort ?? sort
    const showSpinner = !!showSortProgress && column === sort.by
    let iconType
    let screenReaderText = t('sort_by_x', { x: text })

    if (column === displayedSort.by) {
      if (!showSpinner) {
        iconType = displayedSort.order === 'asc'
          ? 'arrow_upward_alt'
          : 'arrow_downward_alt'
      }
      screenReaderText = t('reverse_x_sort_order', { x: text })
    }

    return (
      <WrappedComponent
        {...hocProps}
        iconType={iconType}
        showSpinner={showSpinner}
        screenReaderText={screenReaderText}
      />
    )
  }

  return WithContent
}

export { withContent }

function SortBtn({
  onClick,
  text,
  iconType,
  screenReaderText,
  showSpinner,
}: SortBtnProps) {
  return (
    <button
      className="table-header-sort-btn d-none d-md-inline-flex align-items-center"
      style={{ overflow: 'visible', textOverflow: 'clip' }}
      onClick={onClick}
      aria-label={screenReaderText}
    >
      <span
        style={{
          minWidth: 0,
          overflow: 'hidden',
          textOverflow: 'clip',
          whiteSpace: 'nowrap',
        }}
      >
        {text}
      </span>
      {(showSpinner || iconType) && (
        <span
          className="d-inline-flex align-items-center justify-content-center flex-shrink-0"
          style={{ width: '1.5em', marginLeft: '0.15em' }}
          aria-hidden="true"
        >
          {showSpinner ? (
            <OLSpinner size="sm" />
          ) : iconType ? (
            <MaterialIcon type={iconType} />
          ) : null}
        </span>
      )}
    </button>
  )
}

export const SortByButton = withContent(SortBtn)
