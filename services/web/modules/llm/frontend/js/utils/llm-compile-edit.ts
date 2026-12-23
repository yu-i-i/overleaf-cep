import type { EditorView } from '@codemirror/view'
import { MAX_DIAGNOSTIC_SOURCE_BYTES } from '../../../common/source-files.mjs'
import { releaseReview, trackSnapshotReview, type ReviewTarget } from '../extensions/llm-selection'
import { ChatMediaError, type SourceProposal } from './llm-chat-media'
import { sourceProposalPreview } from './llm-source-edit'
import { applyAcrossDocuments, reviewedChange, type ProposedChange, type ReviewedDocument } from './llm-source-review'

export type CompileFixSuggestion = ReviewedDocument[]

// The card accepts a single task on existing documents. Validate the entire
// reply before displaying a diff or registering any editor ranges.
export function prepareCompileFix(proposals: SourceProposal[]): CompileFixSuggestion {
  const ids = new Set<string>()
  const paths = new Set<string>()
  let count = 0
  if (!Array.isArray(proposals) || !proposals.length || proposals.length > 16) {
    throw new ChatMediaError('range_edit_invalid')
  }
  return proposals.map(proposal => {
    if (!proposal) throw new ChatMediaError('range_edit_invalid')
    const { docId, path, snapshot } = proposal
    const preview = sourceProposalPreview(snapshot, docId, proposal)
    count += preview?.previews.length ?? 0
    if (!preview || typeof snapshot !== 'string' || snapshot.length > MAX_DIAGNOSTIC_SOURCE_BYTES ||
        !docId || !path || ids.has(docId) || paths.has(path) || !preview.previews.length ||
        proposal.files.length || proposal.deleteFiles?.length || count > 16) {
      throw new ChatMediaError('range_edit_invalid')
    }
    ids.add(docId)
    paths.add(path)
    return { docId, path, snapshot, changes: preview.previews.map(change => reviewedChange(proposal, change)) }
  })
}

export function trackCompileFix(view: EditorView, document: ReviewedDocument) {
  const { docId, snapshot, changes } = document
  const doc = view.state.toText(snapshot)
  for (const change of changes) {
    const target = trackSnapshotReview(view, docId, doc, change.from, change.to)
    if (!target) {
      releaseCompileFix([document])
      return false
    }
    change.target = target
  }
  return true
}

export function releaseCompileFix(documents: CompileFixSuggestion) {
  for (const { changes } of documents) {
    for (const change of changes) {
      if (change.target) releaseReview(change.target)
      change.target = undefined
    }
  }
}

export async function applyCompileFix(
  documents: CompileFixSuggestion, appliedIds: Set<string>, active: string | undefined,
  open: (id: string) => Promise<EditorView | undefined>
) {
  const undo = appliedIds.size > 0
  const batch = undo ? documents.filter(doc => appliedIds.has(doc.docId)) : documents
  const committed = new Map<ProposedChange, ReviewTarget>()
  const restored = new Map<ProposedChange, ReviewTarget>()
  try {
    await applyAcrossDocuments(batch, active, open, committed, restored, undo, undefined, MAX_DIAGNOSTIC_SOURCE_BYTES)
  } finally {
    // Navigation or a collaborator can interrupt the commit or its rollback.
    // Keep Undo only for replacements which are actually still in the source.
    for (const { docId, changes } of batch) {
      if (committed.has(changes[0])) {
        if (undo) appliedIds.delete(docId)
        else appliedIds.add(docId)
      }
      for (const change of changes) {
        const target = committed.get(change) ?? restored.get(change)
        if (!target) continue
        if (change.target) releaseReview(change.target)
        change.target = target
      }
    }
  }
}
