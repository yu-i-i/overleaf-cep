import { useTranslation } from 'react-i18next'
import OLFormCheckbox from '@/shared/components/ol/ol-form-checkbox'
import type { Conflict, Source } from '../utils/project-sync-status'

export default function ConflictFile({
  file,
  choice,
  disabled,
  onSelect,
}: {
  file: Conflict
  choice?: Source
  disabled: boolean
  onSelect: (choice: Source | 'skip') => void
}) {
  const { t } = useTranslation()
  const selected =
    choice === 'nextcloud' && !file.canImport ? 'skip' : choice || 'skip'
  function radio(source: Source | 'skip', label: string) {
    return (
      <OLFormCheckbox
        type="radio"
        id={file.id + '-' + source}
        name={file.id}
        label={label}
        checked={selected === source}
        onChange={() => onSelect(source)}
      />
    )
  }
  return (
    <>
      <code id={file.id + '-path'}>{file.path}</code>
      <fieldset
        aria-labelledby={file.id + '-path'}
        disabled={disabled}
        className="mt-1"
      >
        {file.canImport &&
          radio(
            'nextcloud',
            t(
              file.hasNextcloud
                ? 'nextcloud_to_overleaf'
                : 'nextcloud_delete_overleaf'
            )
          )}
        {radio(
          'overleaf',
          t(
            file.hasOverleaf
              ? 'nextcloud_from_overleaf'
              : 'nextcloud_delete_nextcloud'
          )
        )}
        {radio('skip', t('nextcloud_decide_later'))}
      </fieldset>
    </>
  )
}
