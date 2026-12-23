import { useTranslation } from 'react-i18next'
import { useCodeMirrorViewContext } from '@/features/source-editor/components/codemirror-context'
import MaterialIcon from '@/shared/components/material-icon'
import OLTooltip from '@/shared/components/ol/ol-tooltip'
import getMeta from '@/utils/meta'
import { useLLMFeatures } from '../hooks/use-llm-features'

export const openSelectionMenuEvent = 'llm-ask-ai-selection'

export default function LLMSelectionAction({
  variant = 'floating',
}: {
  variant?: 'floating' | 'review'
}) {
  const { t } = useTranslation()
  const view = useCodeMirrorViewContext()
  const { loaded, chatEnabled } = useLLMFeatures()

  if (!getMeta('ol-ExposedSettings')?.llmEnabled || !loaded || !chatEnabled) {
    return null
  }

  const label = t('llm_ask_ai')
  const compact = variant === 'floating'
  const button = (
    <button
      type="button"
      className={
        compact
          ? 'editor-floating-menu-button'
          : 'review-tooltip-menu-button px-2'
      }
      aria-label={label}
      onMouseDown={event => event.preventDefault()}
      onClick={() => view.dom.dispatchEvent(new Event(openSelectionMenuEvent))}
    >
      {compact ? (
        <MaterialIcon type="auto_awesome" />
      ) : (
        <>
          <MaterialIcon type="auto_awesome" />
          {label}
        </>
      )}
    </button>
  )

  return compact ? (
    <OLTooltip
      id="editor-floating-menu-ask-ai"
      description={label}
      overlayProps={{ placement: 'right' }}
    >
      {button}
    </OLTooltip>
  ) : (
    button
  )
}
