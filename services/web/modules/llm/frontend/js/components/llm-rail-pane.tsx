import { useEffect, useId, useState } from 'react'
import { getI18n, useTranslation } from 'react-i18next'
import RailPanelHeader from '@/features/ide-react/components/rail/rail-panel-header'
import LLMChatPane from './llm-chat-pane'
import { useLLMComposer } from '../context/llm-composer-context'
import LLMCompliancePane from './llm-compliance-pane'
import { RailElement } from '@/features/ide-react/util/rail-types'
import getMeta from '@/utils/meta'
import { useLLMFeatures } from '../hooks/use-llm-features'

function LLMRailPane() {
  const { t } = useTranslation()
  // overleaf-lab: switch between the chat assistant and the whole-document
  // compliance review inside the same rail panel.
  const [tab, setTab] = useState<'chat' | 'review'>('chat')
  const switchId = useId()
  const [chatHeaderActions, setChatHeaderActions] = useState<HTMLSpanElement | null>(null)
  const { focusRequest, chatModel, setChatModel } = useLLMComposer()
  useEffect(() => {
      if (focusRequest) setTab('chat')
  }, [focusRequest])

  const features = useLLMFeatures()
  const reviewVisible = features.chatEnabled && features.reviewEnabled
  const showingChat = !reviewVisible || tab === 'chat'

  return (
    <div className="llm-rail-panel workbench-panel">
      <RailPanelHeader
        title={t('ai_assistant')}
        actions={
          <div className="llm-header-controls d-inline-flex align-items-center flex-nowrap gap-2">
            {reviewVisible && (
              <div className="editor-toggle-switch llm-mode-switch" aria-label={t('ai_assistant')}>
                <form onSubmit={event => event.preventDefault()}>
                  <fieldset className="toggle-switch">
                    <legend className="visually-hidden">{t('ai_assistant')}</legend>
                    <input
                      type="radio"
                      name={switchId}
                      id={`${switchId}-chat`}
                      className="toggle-switch-input"
                      value="chat"
                      checked={tab === 'chat'}
                      onChange={() => setTab('chat')}
                    />
                    <label htmlFor={`${switchId}-chat`} className="toggle-switch-label">
                      <span>{t('chat')}</span>
                    </label>
                    <span>
                      <input
                        type="radio"
                        name={switchId}
                        id={`${switchId}-review`}
                        className="toggle-switch-input"
                        value="review"
                        checked={tab === 'review'}
                        onChange={() => setTab('review')}
                      />
                      <label htmlFor={`${switchId}-review`} className="toggle-switch-label">
                        <span>{t('review')}</span>
                      </label>
                    </span>
                  </fieldset>
                </form>
              </div>
            )}
            <span className="llm-header-chat-actions" ref={setChatHeaderActions} />
          </div>
        }
      />

      {features.loaded && !features.chatEnabled ? (
        <div className="p-3 text-muted">
          {t('llm_model_required')}
        </div>
      ) : (
        <>
          {/* Keep chat mounted so switching tabs preserves the conversation. */}
          <div className="llm-rail-tab" hidden={!showingChat}>
            <LLMChatPane onModelChange={setChatModel} headerActionsTarget={showingChat ? chatHeaderActions : null} />
          </div>
          {reviewVisible && (
            <div className="llm-rail-tab" hidden={showingChat}>
              <LLMCompliancePane model={chatModel} />
            </div>
          )}
        </>
      )}
    </div>
  )
}

const llmRailEntry: RailElement = {
  key: 'llm-chat',
  icon: 'auto_awesome',
  get title() {
    return getI18n().t('ai_assistant')
  },
  component: <LLMRailPane />,
  hide: () => !(getMeta('ol-ExposedSettings') as any)?.llmEnabled,
}

export default llmRailEntry
