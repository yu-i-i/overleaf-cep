import { memo, useEffect, useState, type ReactNode } from 'react'
import { useTranslation } from 'react-i18next'
import getMeta from '@/utils/meta'
import { getJSON } from '@/infrastructure/fetch-json'
import type { LogEntry } from '@/features/pdf-preview/util/types'
import OLTooltip from '@/shared/components/ol/ol-tooltip'
import OLIconButton from '@/shared/components/ol/ol-icon-button'
import CompileFixCard from './llm-compile-fix-card'

type Model = { id: string }
const catalogs = new Map<string, Promise<Model[]>>()

// All diagnostic rows share the same model request, including during initial load.
function getModels(projectId: string) {
  let catalog = catalogs.get(projectId)
  if (!catalog) {
    catalog = getJSON<{ models: Model[] }>(`/project/${projectId}/llm/models`)
      .then(({ models }) => models)
      .catch(() => {
        catalogs.delete(projectId)
        return []
      })
    catalogs.set(projectId, catalog)
  }
  return catalog
}

type Props = {
  logEntry?: LogEntry
  onShowDetails?: (content: ReactNode) => void
}

function PdfLogEntryAskAIButton({ logEntry, onShowDetails }: Props) {
  const { t } = useTranslation()
  const [models, setModels] = useState<Model[]>([])
  const projectId = getMeta('ol-project_id')
  const enabled =
    getMeta('ol-ExposedSettings')?.llmEnabled &&
    (logEntry?.level === 'error' || logEntry?.level === 'warning' || logEntry?.level === 'typesetting')
  useEffect(() => {
    if (!enabled || !projectId) return
    let active = true
    getModels(projectId).then(models => {
      if (active) setModels(models)
    })
    return () => {
      active = false
    }
  }, [enabled, projectId])
  if (!enabled || !projectId || !logEntry || !onShowDetails || !models.length)
    return null

  const label = t('llm_explain_diagnostic')
  return (
    <OLTooltip
      id={`llm-diagnostic-${logEntry.key}`}
      description={label}
      overlayProps={{ placement: 'bottom' }}
    >
      <OLIconButton
        icon="auto_awesome"
        variant="ghost"
        className="llm-compile-fix-stars"
        accessibilityLabel={label}
        onClick={() => {
          onShowDetails(
            <CompileFixCard
              key={logEntry.key}
              projectId={projectId}
              entry={logEntry}
            />
          )
        }}
      />
    </OLTooltip>
  )
}

export default memo(PdfLogEntryAskAIButton)
