import React, { useCallback, useEffect, useId, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import GenericConfirmModal from '@/features/ide-react/components/modals/generic-confirm-modal'
import OLButton from '@/shared/components/ol/ol-button'
import OLIconButton from '@/shared/components/ol/ol-icon-button'
import OLTooltip from '@/shared/components/ol/ol-tooltip'
import { useTranslation } from 'react-i18next'
import MaterialIcon from '@/shared/components/material-icon'
import { OLDropdown, OLDropdownItem, OLDropdownMenu, OLDropdownToggle } from '@/shared/components/ol/ol-dropdown-menu'
import { useLLMChat } from '../hooks/use-llm-chat'
import { useLLMChatScroll } from '../hooks/use-llm-chat-scroll'
import { marked } from 'marked'
import LLMEditProposalBatch from './llm-edit-proposal'
import { acceptsMediaFile, mediaExtensions } from '../../../common/chat-media.mjs'
import { ChatFailure } from './llm-chat-media-result'
import LLMInsertionCard from './llm-insertion-card'
import { AttachmentPreview, AttachmentStopReason, AttachmentTimer } from './llm-attachment-preview'
import LLMDocumentActivity from './llm-document-activity'
import LLMReasoningDetails, { LLMLiveReasoningDetails } from './llm-reasoning-details'
import { type ChatAttachment, uploadLimit } from '../utils/llm-chat-media'
import DOMPurify from 'dompurify'
import { useFileTreePathContext } from '@/features/file-tree/contexts/file-tree-path'
import { useEditorOpenDocContext } from '@/features/ide-react/context/editor-open-doc-context'
import { useLLMComposer } from '../context/llm-composer-context'
import '../../stylesheets/llm-chat.scss'

interface LLMChatPaneProps {
  onModelChange?: (model: string) => void
  // undefined: standalone pane; null: rail header not available or inactive.
  headerActionsTarget?: HTMLElement | null
}

const LLMChatPane = React.memo(function LLMChatPane({
  headerActionsTarget,
  onModelChange,
}: LLMChatPaneProps) {
  const { t } = useTranslation()
  const inputRef = useRef<HTMLTextAreaElement>(null)
  const attachmentInputRef = useRef<HTMLInputElement>(null)
  const modelToggleId = useId()
  const { editor, selection, readSelection, detach, draft, setDraft, focusRequest, pdfReviewRequest, consumePdfReviewRequest } = useLLMComposer()
  const { pathInFolder } = useFileTreePathContext()
  const { currentDocumentId, openDocName } = useEditorOpenDocContext()
  const activePath = useCallback((id: string) => pathInFolder(id) || (currentDocumentId === id ? openDocName : undefined), [pathInFolder, currentDocumentId, openDocName])
  const [attachment, setAttachment] = useState<ChatAttachment>()
  const [attachmentError, setAttachmentError] = useState<string>()
  const lastFocus = useRef(0)
  const seenReviewRequest = useRef<typeof pdfReviewRequest>(null)
  const {
    messages,
    editInsertion,
    resuming,
    continueConversion,
    isLoading,
    liveActivity,
    liveModel,
    searchMode,
    webSearchAllowed,
    toggleWebSearch,
    searchSaveFailed,
    sendMessage,
    reviewPdf,
    decideProposals,
    reviseProposal,
    undoProposal,
    refreshProposal,
    stopGeneration,
    clearMessages,
    models,
    selectedModel,
    setSelectedModel,
    modelsLoaded,
    hasModels,
  } = useLLMChat(editor, activePath, currentDocumentId)
  const { scrollRef, contentRef, showJump, jumpToEnd } = useLLMChatScroll(!modelsLoaded || hasModels, isLoading)
  useEffect(() => {
    if (selectedModel) onModelChange?.(selectedModel)
  }, [onModelChange, selectedModel])
  const proposalBusy = isLoading || messages.some(message => message.proposals?.some(proposal => proposal.status === 'applying'))

  const continueButton = (msg: (typeof messages)[number]) => msg.continuation && (
    <OLButton size="sm" variant="ghost" disabled={proposalBusy} onClick={() => continueConversion(msg)}>
      {t('continue')}
    </OLButton>
  )

  useEffect(() => {
    if (!pdfReviewRequest || seenReviewRequest.current === pdfReviewRequest || proposalBusy || !modelsLoaded || !hasModels) return
    seenReviewRequest.current = pdfReviewRequest
    consumePdfReviewRequest(pdfReviewRequest)
    void reviewPdf({ page: pdfReviewRequest.page })
  }, [pdfReviewRequest, proposalBusy, modelsLoaded, hasModels, reviewPdf, consumePdfReviewRequest])
  useEffect(() => {
    if (lastFocus.current === focusRequest || isLoading) return
    const frame = requestAnimationFrame(() => {
      if (inputRef.current) {
        lastFocus.current = focusRequest
        inputRef.current.focus()
      }
    })
    return () => cancelAnimationFrame(frame)
  }, [focusRequest, isLoading])

  const chooseAttachment = () => {
    setAttachmentError(undefined)
    attachmentInputRef.current?.click()
  }

  const handleAttachment = (event: React.ChangeEvent<HTMLInputElement>) => {
    const file = event.currentTarget.files?.[0]
    // Clear the native input so selecting the same file again fires change.
    event.currentTarget.value = ''
    if (!file || proposalBusy) return
    if (!acceptsMediaFile(file.name) || !file.size) {
      setAttachmentError(t('llm_media_invalid'))
      return
    }
    if (file.size > uploadLimit()) {
      setAttachmentError(t('file_too_large'))
      return
    }
    setAttachmentError(undefined)
    setAttachment({ name: file.name, file })
    inputRef.current?.focus()
  }

  const handleSubmit = (e: React.FormEvent) => {
    e.preventDefault()
    if ((draft.trim() || attachment) && !proposalBusy) {
      sendMessage(draft, readSelection.current(), attachment)
      setAttachment(undefined)
      setAttachmentError(undefined)
      setDraft('')
    }
  }

  const [confirmClear, setConfirmClear] = useState(false)
  const canClear = messages.length > 0 && !proposalBusy
  const clearLabel = t('llm_clear_conversation')
  const clearButton = (
    <OLTooltip id="llm-clear-conversation" description={clearLabel} overlayProps={{ placement: 'bottom' }}>
      <OLIconButton
        size="sm"
        className={`llm-clear-conversation ${headerActionsTarget ? 'rail-panel-header-button-subdued' : 'llm-action-button'}${canClear ? '' : ' invisible'}`}
        icon="edit_square"
        accessibilityLabel={clearLabel}
        onClick={() => setConfirmClear(true)}
        unfilled
      />
    </OLTooltip>
  )

  if (modelsLoaded && !hasModels) {
    return null
  }

  const searchAction = webSearchAllowed
    ? t('llm_disable_web_search')
    : t('llm_enable_web_search')
  const searchNotice = t('llm_web_search_disclosure')
  const selectedModelName = models.find(model => model.id === selectedModel)?.name || selectedModel || t('model')

  return (
    <aside className="chat llm-chat-pane workbench-chat-pane" aria-label={t('ai_assistant')}>
      <div className="llm-chat-container">
        {confirmClear && <GenericConfirmModal
          show
          title={clearLabel}
          message={t('llm_clear_conversation_message')}
          confirmLabel={clearLabel}
          primaryVariant="danger"
          onHide={() => setConfirmClear(false)}
          onConfirm={() => {
            setConfirmClear(false)
            if (canClear) clearMessages()
          }}
        />}
        {headerActionsTarget ? createPortal(clearButton, headerActionsTarget)
          : headerActionsTarget === undefined && <div className="llm-chat-header">{clearButton}</div>}

        <div className="conversation" role="log">
          <div className="llm-chat-scroll" ref={scrollRef}>
            <div className="conversation-content p-2 d-flex gap-2 flex-column" ref={contentRef}>
              {messages.length === 0 ? (
                <div className="llm-chat-welcome d-flex flex-column align-items-start text-start">
                  <h3 className="d-flex align-items-center gap-2 mb-2">
                    <MaterialIcon type="auto_awesome" className="llm-welcome-icon" />
                    {t('llm_chat_welcome_title')}
                  </h3>
                  <ul className="llm-welcome-capabilities list-unstyled d-flex flex-column gap-2 mb-2 ps-2">
                    <li className="d-flex align-items-start gap-2"><MaterialIcon type="chat" /><span>{t('llm_chat_help_questions')}</span></li>
                    <li className="d-flex align-items-start gap-2"><MaterialIcon type="edit_note" /><span>{t('llm_chat_help_edits')}</span></li>
                    <li className="d-flex align-items-start gap-2"><MaterialIcon unfilled type="description" /><span>{t('llm_chat_help_project')}</span></li>
                    <li className="d-flex align-items-start gap-2"><MaterialIcon type="functions" /><span>{t('llm_chat_help_figures')}</span></li>
                    <li className="d-flex align-items-start gap-2"><MaterialIcon type="attach_file" /><span>{t('llm_chat_help_attachments')}</span></li>
                    {searchMode && <li className="d-flex align-items-start gap-2"><MaterialIcon type="language" /><span>{t('llm_chat_help_search')}</span></li>}
                  </ul>
                  <p className="llm-welcome-hint">{t('llm_chat_help_selection')}</p>
                </div>
              ) : (
                <div className="llm-chat-messages">
                  {messages.map((msg, idx) => msg !== resuming && !msg.inspectPage && (
                    <div
                      key={idx}
                      className={`llm-message llm-message-${msg.role} workbench-message from-${msg.role}`}
                    >
                      <div className="message-container workbench-message-content">
                        {msg.source && <small>{msg.source.location}</small>}
                        {msg.role === 'assistant' && (msg.documentActivity?.length || messages[idx - 1]?.inspectPage) ? (
                          <LLMDocumentActivity
                            activity={msg.documentActivity ?? []}
                            inspectedPage={messages[idx - 1]?.inspectPage}
                          />
                        ) : (
                          null
                        )}
                        {msg.reasoningSummary && (
                          <LLMReasoningDetails label={t('llm_chat_reasoning_summary')} text={msg.reasoningSummary} />
                        )}
                        {(msg.reasoningLimitReached || msg.failure?.reasoningLimitReached) && (
                          <div className="message-content d-flex gap-2 rounded p-2 bg-body-secondary" role="status">
                            <MaterialIcon type="info" />
                            <div>
                              <strong className="d-block">{t('llm_reasoning_limit_title')}</strong>
                              {t('llm_reasoning_limit_detail')}
                            </div>
                          </div>
                        )}
                        {msg.continuationError && <div role="alert"><ChatFailure error={msg.continuationError} /></div>}
                        {msg.stopReason && <div className="message-content" role="status"><AttachmentStopReason reason={msg.stopReason} /></div>}
                        {msg.warning && <div className="message-content" role="status">{msg.warning}</div>}
                        {msg.role === 'user' ? (
                          <div className="message-content">
                            {msg.attachmentName && (
                              <div className="llm-chat-filename">
                                <MaterialIcon type="attach_file" />
                                <span>{msg.attachmentName}</span>
                              </div>
                            )}
                            {msg.transcription ? t('llm_recognize_latex') : msg.content}
                          </div>
                        ) : msg.failure ? (
                          <div className="message-content" role="alert"><ChatFailure error={msg.failure} /></div>
                        ) : msg.attachmentOutput === 'cursor' ? (
                          <LLMInsertionCard
                            continueButton={continueButton(msg)}
                            text={msg.content}
                            disabled={proposalBusy}
                            onEdit={text => editInsertion(msg, text)}
                            picture={msg.picture}
                          />
                        ) : msg.attachmentOutput ? (
                          msg.content && <section className="llm-insertion-card">
                            {msg.attachmentOutput === 'destination_unavailable' && (
                              <div role="status">{t('llm_attachment_target_unavailable')}</div>
                            )}
                            <GeneratedSource text={msg.content} />
                            {continueButton(msg)}
                          </section>
                        ) : msg.proposals ? (
                          <>
                            {msg.proposalExplanation && msg.proposalExplanation.trim() !== msg.content.trim() && (
                              <div
                                className="message-content"
                                // eslint-disable-next-line react/no-danger
                                dangerouslySetInnerHTML={{
                                  __html: DOMPurify.sanitize(marked.parse(msg.proposalExplanation) as string),
                                }}
                              />
                            )}
                            <LLMEditProposalBatch
                              continueButton={continueButton(msg)}
                              proposals={msg.proposals}
                              decideAll={decideProposals}
                              explanation={msg.content}
                              revise={reviseProposal}
                              undo={undoProposal}
                              refresh={refreshProposal}
                              busy={proposalBusy}
                            />
                          </>
                        ) : (
                         <div
                           className="message-content"
                           // eslint-disable-next-line react/no-danger
                           dangerouslySetInnerHTML={{
                             __html: DOMPurify.sanitize(marked.parse(msg.content) as string),
                           }}
                         />
                        )}
                        {!!msg.sources?.length && <div className="llm-search-sources">
                          <strong>{t('llm_search_sources')}</strong>
                          <ul>{msg.sources.map(source => <li key={source.url}><a href={source.url} target="_blank" rel="noopener noreferrer">{source.title}</a></li>)}</ul>
                        </div>}
                      </div>
                    </div>
                  ))}
                  {isLoading && (
                    <div className="llm-message llm-message-assistant workbench-message from-assistant">
                      <div className="message-container workbench-message-content">
                        {(liveActivity.length > 0 || !!messages[messages.length - 1]?.inspectPage) && (
                          <LLMDocumentActivity
                            activity={liveActivity}
                            inspectedPage={messages[messages.length - 1]?.inspectPage}
                          />
                        )}
                        {liveModel.preview && (
                          <AttachmentPreview preview={liveModel.preview} text={liveModel.text} />
                        )}
                        {!liveModel.preview && liveModel.text && (
                          <div className="message-content llm-stream-text">
                            {liveModel.text.replace(/<think>[\s\S]*?(?:<\/think>|$)/gi, '')}
                          </div>
                        )}
                        <div className="llm-message-loading reasoning-label">
                          {liveModel.preview ? (
                            <AttachmentTimer
                              plain={liveModel.preview.plain}
                              startedAt={liveModel.startedAt}
                              reasoning={liveModel.reasoning}
                            />
                          ) : liveModel.phase === 'model' && liveModel.reasoning ? (
                              <LLMLiveReasoningDetails
                                startedAt={liveModel.startedAt ?? Date.now()}
                                text={liveModel.reasoning}
                              />
                          ) : (
                            <>
                              <MaterialIcon
                                type={liveModel.phase === 'model' ? 'lightbulb_2' : 'hourglass_empty'}
                                className={liveModel.phase === 'model' ? 'loading-icon' : 'llm-request-hourglass'}
                              />
                              <span>
                                {liveModel.phase === 'compilation'
                                  ? `${t('compiling')}…`
                                  : liveModel.phase === 'inspection'
                                    ? liveModel.inspection === 'get_problems'
                                      ? t('llm_inspecting_diagnostics')
                                      : liveModel.inspection === 'render_pdf_page'
                                        ? t('llm_rendering_pdf_page')
                                        : t('llm_locating_pdf_source')
                                    : liveModel.phase === 'model'
                                      ? t('llm_thinking')
                                      : t('llm_processing_request')}
                              </span>
                            </>
                          )}
                          <button
                            type="button"
                            onClick={stopGeneration}
                            className="llm-stop-button btn btn-ghost icon-button-small"
                            title={t('stop')}
                            aria-label={t('stop')}
                          >
                            <MaterialIcon type="stop" />
                          </button>
                        </div>
                      </div>
                    </div>
                  )}
                </div>
              )}

            </div>
          </div>
          {showJump && <button type="button" className="llm-jump-end btn rounded-circle shadow-sm"
              aria-label={t('llm_scroll_to_end')} onClick={jumpToEnd}>
              <MaterialIcon type="arrow_downward" />
          </button>}
        </div>

        {/* AI assistant input */}
        <div className="conversation-footer">
          <form className="llm-chat-input-form workbench-prompt-input my-1 p-2" onSubmit={handleSubmit}>
            {selection && (
              <div className="llm-selection-chip workbench-attachment">
                <MaterialIcon type="code" />
                <span title={selection.location}>{selection.location}</span>
                <button type="button" onClick={detach} aria-label={t('remove')}>
                  <MaterialIcon type="close" />
                </button>
              </div>
            )}
            {attachment && <div className="llm-selection-chip workbench-attachment">
              <MaterialIcon type="attach_file" />
              <span title={attachment.name}>{attachment.name}</span>
              <button type="button" onClick={() => setAttachment(undefined)} aria-label={t('remove')}>
                <MaterialIcon type="close" />
              </button>
            </div>}
            <input
              ref={attachmentInputRef}
              type="file"
              accept={mediaExtensions}
              hidden
              disabled={proposalBusy}
              onChange={handleAttachment}
            />
            {attachmentError && <p role="alert" className="text-danger mb-2">{attachmentError}</p>}
            {searchSaveFailed && (
              <p role="alert" className="text-danger mb-2">
                {t('llm_search_preference_unsaved')}
              </p>
            )}
            <div className="llm-chat-composer w-100 d-flex flex-column gap-2">
              <textarea
                ref={inputRef}
                id="llm-chat-input"
                className="llm-chat-textarea workbench-prompt-input-textarea form-control w-100"
                value={draft}
                onChange={e => setDraft(e.target.value)}
                onKeyDown={e => {
                  if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
                    e.preventDefault()
                    e.currentTarget.form?.requestSubmit()
                  }
                }}
                placeholder={attachment ? t('llm_attachment_instruction') : t('what_would_you_like_to_do')}
                disabled={proposalBusy}
                rows={2}
                aria-label={t('llm_ai_assistant_input')}
              />
              <div className="llm-chat-composer-actions">
                <div className="llm-chat-tools">
                  <OLTooltip id="llm-attach" description={t('attach_image_or_pdf')} overlayProps={{ placement: 'top' }}>
                    <button
                      type="button"
                      className="llm-chat-attach btn btn-ghost icon-button"
                      disabled={proposalBusy}
                      aria-label={t('attach_image_or_pdf')}
                      onClick={chooseAttachment}
                    >
                      <MaterialIcon type="attach_file" />
                    </button>
                  </OLTooltip>
                  {searchMode && (
                    <OLTooltip id="llm-web-search" description={`${searchAction} ${searchNotice}`} overlayProps={{ placement: 'top' }}>
                      <button
                        type="button"
                        className="llm-web-search-toggle btn btn-ghost icon-button"
                        disabled={proposalBusy}
                        aria-pressed={webSearchAllowed}
                        onClick={toggleWebSearch}
                        aria-label={searchMode === 'provider' ? t('llm_provider_web_search') : t('llm_external_web_access')}
                      >
                        <MaterialIcon type="language" />
                      </button>
                    </OLTooltip>
                  )}
                </div>
                <div className="llm-chat-model-controls">
                  {hasModels && (
                    <OLDropdown drop="up-centered" className="llm-model-selector">
                      <OLDropdownToggle
                        id={modelToggleId}
                        type="button"
                        className="btn-ghost btn-sm llm-model-toggle"
                        disabled={proposalBusy}
                        aria-label={`${t('model')}: ${selectedModelName}`}
                      >
                        <span className="text-truncate">{selectedModelName}</span>
                      </OLDropdownToggle>
                      <OLDropdownMenu>
                        {models.map(model => (
                          <OLDropdownItem
                            key={model.id}
                            active={model.id === selectedModel}
                            onClick={() => setSelectedModel(model.id)}
                          >
                            {model.name}
                          </OLDropdownItem>
                        ))}
                      </OLDropdownMenu>
                    </OLDropdown>
                  )}
                </div>
                <OLTooltip id="llm-send" description={t('send')} overlayProps={{ placement: 'top' }}>
                  <button
                    type="submit"
                    className="llm-chat-send-button btn btn-ghost icon-button"
                    disabled={proposalBusy || (!draft.trim() && !attachment)}
                    aria-label={t('send')}
                  >
                    <MaterialIcon type="send" />
                  </button>
                </OLTooltip>
              </div>
            </div>
          </form>
        </div>
      </div>
    </aside>
  )
})

function GeneratedSource({ text }: { text: string }) {
    const { t } = useTranslation()
    const [state, setState] = useState<'copied' | 'failed'>()
    async function copy() {
        try {
            await navigator.clipboard.writeText(text)
            setState('copied')
        } catch {
            setState('failed')
        }
    }
    return <>
        <OLButton size="sm" variant="ghost" leadingIcon="content_copy" onClick={copy}>
            {state === 'copied' ? t('copied') : t('copy')}
        </OLButton>
        {state === 'failed' && <span role="alert">{t('llm_copy_failed')}</span>}
        <pre className="llm-insertion-source" dir="ltr"><code>{text}</code></pre>
    </>
}

export default LLMChatPane
