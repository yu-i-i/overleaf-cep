import { useTranslation } from 'react-i18next'
import { LoadedUpdate } from '../../services/types/update'

function Origin({ origin }: Pick<LoadedUpdate['meta'], 'origin'>) {
  const { t } = useTranslation()

  let result: string | null = null
  if (origin?.kind === 'dropbox') result = t('history_entry_origin_dropbox')
  if (origin?.kind === 'nextcloud') result = t('history_entry_origin_nextcloud')
  if (origin?.kind === 'upload') result = t('history_entry_origin_upload')
  if (origin?.kind === 'git-bridge') result = t('history_entry_origin_git')
  if (origin?.kind === 'github') result = t('history_entry_origin_github')
  if (origin?.kind === 'gitlab') result = t('history_entry_origin_gitlab')
  if (origin?.kind === 'gitea') result = t('history_entry_origin_gitea')

  if (result) {
    return <span className="history-version-origin">({result})</span>
  }
  return null
}

export default Origin
