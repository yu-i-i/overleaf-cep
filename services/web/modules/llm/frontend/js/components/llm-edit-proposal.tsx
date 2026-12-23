import { useId, useState, type ReactNode } from 'react'
import { useTranslation } from 'react-i18next'
import CompileFixDiff from './llm-compile-fix-diff'
import OLButton from '@/shared/components/ol/ol-button'
import MaterialIcon from '@/shared/components/material-icon'
import { useRootDoc } from '@/shared/hooks/use-root-doc'
import { useLLMEditCompile } from '../hooks/use-llm-edit-compile'
import { ChatFailure } from './llm-chat-media-result'
import type { EditProposal } from '../hooks/use-llm-chat'

type Actions = {
  continueButton?: ReactNode
  decideAll: (proposals: EditProposal[], apply: boolean) => Promise<boolean>
  undo: (proposal: EditProposal) => Promise<boolean>
  revise: (proposals: EditProposal[], replacements: string[][]) => boolean
  refresh: (id: number) => Promise<void>
  busy: boolean
}

function useSuggestionLabels(deletion = false, hasChanges = true) {
  const { t } = useTranslation()
  return {
    pending: t('llm_pending_suggestion'),
    applying: t('loading'),
    applied: deletion ? t('llm_file_deleted') : hasChanges ? t('suggestion_applied') : t('llm_files_created'),
    undone: t('llm_suggestion_undone'),
    rejected: t('llm_changes_rejected'),
    unavailable: t('llm_edit_needs_refresh'),
    superseded: t('llm_changes_superseded'),
    partial: t('llm_partially_applied'),
  }
}

export function SuggestionCard({ name, explanation, status, deletion, hasChanges, expanded, toggle,
  busy, editing, cancel, save, reject, refresh, edit, apply, undo, reapply, blocked,
  compileButton, continueButton, children,
}: {
  name: string
  explanation: string
  status: keyof ReturnType<typeof useSuggestionLabels>
  deletion?: boolean
  hasChanges?: boolean
  expanded: boolean
  toggle: () => void
  busy: boolean
  editing: boolean
  cancel: () => void
  save: () => void
  reject?: () => void
  refresh?: () => void
  edit?: () => void
  apply?: () => void
  undo?: () => void
  reapply?: () => void
  blocked?: boolean
  compileButton?: ReactNode
  continueButton?: ReactNode
  children: ReactNode
}) {
  const { t } = useTranslation()
  const labels = useSuggestionLabels(deletion, hasChanges)
  const id = useId()
  return <section className="llm-edit-proposal workbench-code-suggestion tool-use" aria-label={name}>
    <div className="llm-proposal-heading tool-header">
      <MaterialIcon type={deletion ? 'delete' : 'edit_note'} />
      <strong>{name}</strong>
      <span className="llm-proposal-status" role="status" data-status={status}>{labels[status]}</span>
    </div>
    {explanation && <p className="llm-proposal-explanation">{explanation}</p>}
    {expanded && <div className="llm-proposal-diff" id={id}>
      {children}
    </div>}
    <footer className="workbench-code-diff-actions">
      {!deletion && <button type="button" className="llm-diff-toggle btn btn-ghost btn-sm" aria-expanded={expanded}
        aria-controls={expanded ? id : undefined} onClick={toggle}>
        {expanded ? t('hide') : t('llm_show')}
      </button>}
      {expanded && (editing ? <>
        <OLButton size="sm" variant="ghost" disabled={busy} onClick={cancel}>{t('cancel')}</OLButton>
        <OLButton size="sm" variant="primary" disabled={busy} onClick={save}>{t('save')}</OLButton>
      </> : <>
        {status === 'pending' && continueButton}
        {reject && <OLButton size="sm" variant="ghost" disabled={busy} onClick={reject}>{t('reject')}</OLButton>}
        {refresh && <OLButton size="sm" variant="ghost" disabled={busy} onClick={refresh}>{t('llm_refresh_edit')}</OLButton>}
        {edit && <OLButton size="sm" variant="ghost" disabled={busy} onClick={edit}>{t('edit')}</OLButton>}
        {apply && <OLButton size="sm" variant={deletion ? 'danger' : 'primary'} disabled={busy || blocked}
          onClick={apply}>{deletion ? t('llm_delete_file') : t('apply')}</OLButton>}
        {(status === 'applied' || undo || reapply) && compileButton}
        {undo && <OLButton size="sm" variant="ghost" leadingIcon="undo" disabled={busy} onClick={undo}>{t('undo')}</OLButton>}
        {reapply && <OLButton size="sm" variant="primary" disabled={busy || blocked} onClick={reapply}>{t('llm_reapply_changes')}</OLButton>}
      </>)}
    </footer>
  </section>
}

export function CompileButton({ compile, busy }: { compile: ReturnType<typeof useLLMEditCompile>; busy: boolean }) {
  const { t } = useTranslation()
  return <OLButton size="sm" variant="ghost" leadingIcon="play_arrow"
    disabled={busy || !compile.canCompile} onClick={() => void compile.request()}>
    {compile.busy ? t('compiling') : t('hotkey_compile')}
  </OLButton>
}

function TaskCard({ items, explanation, expanded, toggle, onDraftChange, deletionBlocked,
  compileButton, continueButton, decideAll, undo, revise, refresh, busy,
}: Actions & {
  items: EditProposal[]
  explanation: string
  expanded: boolean
  toggle: () => void
  onDraftChange: (editing: boolean) => void
  deletionBlocked: boolean
  compileButton?: ReactNode
}) {
  const { t } = useTranslation()
  const [draft, setDraft] = useState<string[][]>()
  const [invalid, setInvalid] = useState(false)
  const deletion = items[0].deleteFile
  const files = items.flatMap(item => item.files)
  const names = deletion ? [deletion.path] : [
    ...items.filter(item => item.changes.length).map(item => item.path),
    ...files.map(file => file.name),
  ]
  const hasChanges = items.some(item => item.changes.length)
  const unresolved = items.filter(item => item.status === 'pending' || item.status === 'unavailable')
  const stale = unresolved.find(item => item.status === 'unavailable')
  const applied = items.find(item => item.status === 'applied' && item.changes.length)
  const status = items.every(item => item.status === items[0].status) ? items[0].status
    : applied ? 'partial' : stale ? 'unavailable' : 'pending'
  const labels = useSuggestionLabels(!!deletion, hasChanges)
  const edit = (value?: string[][]) => {
    setDraft(value)
    setInvalid(false)
    onDraftChange(!!value)
  }
  const pending = status === 'pending'
  const editing = pending && draft
  const accept = () => void decideAll(items, true)
  return <SuggestionCard name={names.join(', ')} explanation={explanation} status={status}
    deletion={!!deletion} hasChanges={hasChanges} expanded={expanded} toggle={toggle}
    busy={busy} editing={!!editing} cancel={() => edit()}
    save={() => {
      if (editing && revise(items, editing)) edit()
      else setInvalid(true)
    }}
    reject={!applied && unresolved.length ? () => void decideAll(unresolved, false) : undefined}
    refresh={!applied && stale ? () => void refresh(stale.id) : undefined}
    edit={pending && hasChanges ? () => edit(items.map(item => item.changes.map(change => change.replacement))) : undefined}
    apply={pending ? accept : undefined} blocked={!!deletion && deletionBlocked}
    undo={applied ? () => void undo(applied) : undefined}
    reapply={status === 'undone' ? accept : undefined}
    compileButton={compileButton} continueButton={continueButton}>
    {deletion && pending && <p>{t('llm_delete_file_on_approval')}</p>}
    {deletion && deletionBlocked && pending && <p role="status">{t('llm_delete_file_blocked')}</p>}
    {items.map((item, index) => <div key={item.id} className="llm-proposal-document">
      {items.length > 1 && status === 'partial' && <strong>{item.path} · {labels[item.status]}</strong>}
      {item.changes.map(({ diff }, i) => editing ? <label key={i}>
        {diff.path}: {diff.startLine}
        <textarea className="form-control font-monospace" rows={Math.min(16, Math.max(3, editing[index][i].split('\n').length + 1))}
          value={editing[index][i]} disabled={busy}
          onChange={event => {
            const next = editing.map(lines => [...lines])
            next[index][i] = event.target.value
            setDraft(next)
            setInvalid(false)
          }} />
      </label> : <CompileFixDiff key={i} suggestion={diff} lineBased />)}
      {item.files.map(file => <div key={file.name} className="llm-new-file">
        {item.createdFiles?.some(created => created.path === file.name)
          ? <p>{t('llm_created_file')} <code>{file.name}</code></p>
          : !('source' in file) && <p>{t('llm_create_file_on_apply')} <code>{file.name}</code></p>}
        {'source' in file ? <CompileFixDiff lineBased suggestion={{
          path: file.name, docId: '', startLine: 1, originalLines: [],
          replacementLines: file.source.replace(/\n$/, '').split('\n'),
        }} /> : <p>{t('llm_import_attachment')} <code>{item.attachmentFile?.name ?? file.name}</code></p>}
      </div>)}
      {item.error && <p role="alert"><ChatFailure error={item.error} /></p>}
      {item.undoFailed && <p role="alert">{t('llm_insertion_undo_failed')}</p>}
    </div>)}
    {!!files.length && hasChanges && (pending || applied || items.some(item => item.createdFiles?.length)) &&
      <p>{t('llm_task_undo_retains_files')}</p>}
    {editing && invalid && <p role="alert">{t('llm_range_edit_failed')}</p>}
  </SuggestionCard>
}

export default function LLMEditProposalBatch({ proposals, explanation, ...actions }: Actions & {
  proposals: EditProposal[]
  explanation: string
}) {
  const { t } = useTranslation()
  const getRootDoc = useRootDoc()
  const compile = useLLMEditCompile(getRootDoc().rootResourcePath)
  const [editing, setEditing] = useState(new Set<number>())
  const [collapsed, setCollapsed] = useState(new Set<number>())
  const tasks = new Map<number, EditProposal[]>()
  for (const proposal of proposals) {
    // Deletions are always approved individually.
    const key = proposal.deleteFile ? -proposal.id : proposal.taskId ?? 0
    tasks.set(key, [...(tasks.get(key) || []), proposal])
  }
  const busy = actions.busy || compile.busy
  const decideAll = async (items: EditProposal[], apply: boolean) => {
    const root = getRootDoc().rootResourcePath
    const changed = await actions.decideAll(items, apply)
    if (changed) compile.prepare(root)
    return changed
  }
  const undo = async (item: EditProposal) => {
    const restored = await actions.undo(item)
    if (restored) compile.prepare(getRootDoc().rootResourcePath)
    return restored
  }
  const compileButton = <CompileButton compile={compile} busy={busy} />
  const pending = proposals.filter(item => !item.deleteFile && (item.status === 'pending' || item.status === 'unavailable'))
  const bulk = new Set(pending.map(item => item.taskId)).size > 1 && !editing.size && !collapsed.size
  return <div className="llm-proposal-batch">
    {tasks.size > 1 && <p className="llm-proposal-explanation">{explanation}</p>}
    {bulk && <div className="workbench-code-diff-actions d-flex flex-wrap justify-content-end gap-2">
      <OLButton size="sm" variant="ghost" disabled={busy} onClick={() => void decideAll(pending, false)}>{t('llm_reject_all_changes')}</OLButton>
      <OLButton size="sm" variant="primary" disabled={busy || pending.some(item => item.status !== 'pending')} onClick={() => void decideAll(pending, true)}>{t('llm_apply_all_changes')}</OLButton>
    </div>}
    {[...tasks].map(([key, items]) => <TaskCard key={key} {...actions} busy={busy} items={items}
      explanation={tasks.size === 1 ? explanation : items[0].label || ''}
      expanded={!collapsed.has(key)} toggle={() => setCollapsed(previous => {
        const next = new Set(previous)
        if (!next.delete(key)) next.add(key)
        return next
      })}
      onDraftChange={value => setEditing(previous => {
        const next = new Set(previous)
        if (value) next.add(key)
        else next.delete(key)
        return next
      })}
      decideAll={decideAll} undo={undo} compileButton={compileButton}
      deletionBlocked={proposals.some(other => !other.deleteFile && other.status !== 'applied')} />)}
    {compile.phase === 'unavailable' && <p role="status">{t('llm_compile_unverified')}</p>}
  </div>
}
