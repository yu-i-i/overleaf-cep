import classnames from 'classnames'
import React, { useEffect, useMemo, useRef, useState, useCallback } from 'react'
import { useTranslation } from 'react-i18next'
import { useCombobox } from 'downshift'
import MaterialIcon from '@/shared/components/material-icon'
import { OLDropdownItem } from '@/shared/components/ol/ol-dropdown-menu'
import OLFormLabel from '@/shared/components/ol/ol-form-label'
import OLSpinner from '@/shared/components/ol/ol-spinner'
import { UserRef } from '../../../../types/project/api'
import { getUserName } from '../util/user'
import { searchOwners } from '../../user-list/util/api'

const FILTER_DELAY_MS = 200
const NO_PREFERRED_USERS: UserRef[] = []

function getDisplayName(user: UserRef) {
  return `${getUserName(user)} <${user.email}>`
}

const SelectOwnerForm = React.forwardRef<
  HTMLInputElement,
  {
    excludeIds: string[]
    preferredUsers?: UserRef[]
    value: UserRef | null
    onChange: (user: UserRef | null) => void
  }
>(function SelectOwnerForm(
  { excludeIds, preferredUsers = NO_PREFERRED_USERS, value, onChange },
  forwardedRef
) {
  const { t } = useTranslation()
  const inputRef = useRef<HTMLInputElement>(null)

  useEffect(() => {
    if (!forwardedRef) return

    if (typeof forwardedRef === 'function') {
      forwardedRef(inputRef.current)
    } else {
      forwardedRef.current = inputRef.current
    }
  }, [forwardedRef])

  const [inputValue, setInputValue] = useState(value ? getDisplayName(value) : '')
  const [response, setResponse] = useState<{
    key: string
    users: UserRef[]
    failed: boolean
  } | null>(null)

  const preferredOptions = useMemo(() => {
    const excluded = new Set(excludeIds)
    return preferredUsers
      .filter(user => !excluded.has(user.id))
      .sort((a, b) => getDisplayName(a).localeCompare(getDisplayName(b)))
  }, [excludeIds, preferredUsers])
  const directoryExclusions = useMemo(
    () => [...excludeIds, ...preferredOptions.map(user => user.id)],
    [excludeIds, preferredOptions]
  )
  const search = value ? '' : inputValue
  const requestKey = JSON.stringify([search, directoryExclusions])
  const result = response?.key === requestKey ? response : null
  const query = search.toLowerCase()
  const matchingPreferred = preferredOptions.filter(user =>
    getDisplayName(user).toLowerCase().includes(query)
  )
  const filteredOptions = [...matchingPreferred, ...(result?.users ?? [])]

  const focusInput = useCallback(() => {
    inputRef.current?.focus()
  }, [])

  const {
    isOpen,
    highlightedIndex,
    getInputProps,
    getItemProps,
    getMenuProps,
    getLabelProps,
  } = useCombobox<UserRef>({
    items: filteredOptions,
    selectedItem: value,
    inputValue,
    itemToString: item => (item ? getDisplayName(item) : ''),
    defaultHighlightedIndex: 0,

    onInputValueChange: ({ inputValue, type }) => {
      if (type !== useCombobox.stateChangeTypes.InputChange) return
      setInputValue(inputValue ?? '')
      if (value) onChange(null)
    },

    onSelectedItemChange: ({ selectedItem }) => {
      if (selectedItem) {
        onChange(selectedItem)
        setInputValue(getDisplayName(selectedItem))
      }
    },
  })

  useEffect(() => {
    if (!isOpen) {
      setResponse(null)
      return
    }
    let cancelled = false
    const timeout = window.setTimeout(() => {
      searchOwners(search, directoryExclusions)
        .then(({ users }) => {
          if (!cancelled) setResponse({ key: requestKey, users, failed: false })
        })
        .catch(() => {
          if (!cancelled) setResponse({ key: requestKey, users: [], failed: true })
        })
    }, FILTER_DELAY_MS)
    return () => {
      cancelled = true
      window.clearTimeout(timeout)
    }
  }, [isOpen, search, directoryExclusions, requestKey])

  const loading = isOpen && !result

  return (
    <div className="tags-input tags-new">
      <OLFormLabel className="small" {...getLabelProps()}>
        {t('new_owner')}
        {loading && <OLSpinner size="sm" className="ms-2" />}
      </OLFormLabel>

      <div className="host">
        <div
          className="tags form-control d-flex align-items-center gap-1"
          onClick={focusInput}
        >
          {value && <MaterialIcon type="person" />}

          <input
            {...getInputProps({
              ref: inputRef,
              className: 'input',
              size: inputValue.length ? inputValue.length + 5 : 5,
              type: 'text',
              autoComplete: 'off',
              maxLength: 1000,
              placeholder: t('select_a_new_owner_for_projects'),
              onKeyDown: e => {
                if (e.key === 'Enter' && !filteredOptions[highlightedIndex]) {
                  e.preventDefault()
                }
              },
            })}
          />
        </div>

        <ul
          {...getMenuProps()}
          className={classnames(
            'dropdown-menu select-dropdown-menu w-100',
            { show: isOpen }
          )}
        >
          {isOpen &&
            filteredOptions.map((item, index) => (
              <li
                key={item.id}
                {...getItemProps({ item, index })}
              >
                <OLDropdownItem
                  as="span"
                  role={undefined}
                  leadingIcon="person"
                  className={classnames({
                    active: index === highlightedIndex,
                  })}
                >
                  {getDisplayName(item)}
                </OLDropdownItem>
              </li>
            ))}
          {isOpen && result && (result.failed || filteredOptions.length === 0) && (
            <li className="dropdown-item text-muted">
              {t(result.failed ? 'generic_something_went_wrong' : 'No results')}
            </li>
          )}
        </ul>
      </div>
    </div>
  )
})

export default SelectOwnerForm
