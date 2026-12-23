import type { EditorView } from '@codemirror/view'
import {
  type ReviewTarget, releaseReview, trackSnapshotReview, canReplaceTrackedEdits, replaceTrackedEdits,
} from '../extensions/llm-selection'
import { MAX_SOURCE_CHARS } from '../../../common/source-files.mjs'
import { ChatMediaError, type ProposedFileRemoval, type SourceProposal } from './llm-chat-media'
import type { ProposalPreview } from './llm-source-edit'
import type { CompileSuggestion } from '../components/llm-compile-fix-diff'

export interface ProposedChange {
  from: number
  to: number
  original: string
  replacement: string
  target?: ReviewTarget
  diff: CompileSuggestion
}

export interface ReviewedDocument {
  docId: string
  path: string
  snapshot: string
  changes: ProposedChange[]
}

export function reviewedChange({ docId, path }: SourceProposal, preview: ProposalPreview, target?: ReviewTarget): ProposedChange {
  const { from, to, original, replacement, startLine, originalLines, replacementLines } = preview
  return { from, to, original, replacement, target, diff: { docId, path, startLine, originalLines, replacementLines } }
}

export function exceedsSourceLimit(length: number, changes: ProposedChange[], maxLength = MAX_SOURCE_CHARS) {
  return length + changes.reduce((n, change) => n + change.replacement.length - change.original.length, 0) > maxLength
}

// CodeMirror transactions belong to a single document. Check every reviewed
// snapshot first, then commit in reverse opening order. A reopened document
// must still match its saved snapshot for its anchors to resolve.
export async function applyAcrossDocuments(
  proposals: (ReviewedDocument & { deleteFile?: ProposedFileRemoval })[], active: string | undefined,
  open: (id: string) => Promise<EditorView | undefined>,
  applied: Map<ProposedChange, ReviewTarget>,
  rolledBack: Map<ProposedChange, ReviewTarget>,
  undo: boolean,
  createFiles?: () => Promise<void>,
  maxLength = MAX_SOURCE_CHARS,
) {
  const groups = new Map<string, ProposedChange[]>()
  const snapshots = new Map<string, string>()
  const committed: string[] = []
  for (const { docId, snapshot, changes, deleteFile } of proposals) {
    if (deleteFile || (snapshots.has(docId) && snapshots.get(docId) !== snapshot)) throw new ChatMediaError('range_edit_invalid')
    if (!changes.length) continue
    snapshots.set(docId, snapshot)
    groups.set(docId, [...(groups.get(docId) || []), ...changes])
  }
  const ids = [...groups.keys()].sort((a, b) => Number(b === active) - Number(a === active))
  // A single, already tracked document can survive unrelated typing.
  // Switching files requires a complete snapshot preflight for the group.
  const tracked = ids.length === 1 && groups.get(ids[0])!.every(change => change.target)
  const anchors = new Map<ProposedChange, ReviewTarget>()
  async function reviewedDocument(id: string) {
    const path = groups.get(id)![0].diff.path
    const view = await open(id)
    if (!view) throw new ChatMediaError('target_open_failed', undefined, path)
    if (!undo && !tracked && view.state.doc.toString() !== snapshots.get(id)) throw new ChatMediaError('source_changed', undefined, path)
    return view
  }
  const edit = (change: ProposedChange) => undo
    ? { target: change.target, original: change.replacement, replacement: change.original }
    : { ...change, target: tracked ? change.target : anchors.get(change) }
  try {
    for (const id of ids) {
      const view = await reviewedDocument(id)
      const changes = groups.get(id)!.sort((a, b) => a.from - b.from)
      const doc = view.state.doc
      if (!undo) {
        if (exceedsSourceLimit(doc.length, changes, maxLength)) throw new ChatMediaError('range_edit_failed')
        if (!tracked) for (const change of changes) {
          const target = trackSnapshotReview(view, id, doc, change.from, change.to)
          if (!target) throw new ChatMediaError('range_edit_failed')
          anchors.set(change, target)
        }
      }
      if (!canReplaceTrackedEdits(view, id, changes.map(edit))) throw new ChatMediaError('source_changed', undefined, changes[0].diff.path)
    }
    // Never create a dependency until the entire source batch is valid.
    if (!undo && createFiles) await createFiles()
    for (const id of ids.reverse()) {
      const view = await reviewedDocument(id)
      const changes = groups.get(id)!
      const targets = replaceTrackedEdits(view, id, changes.map(edit))
      if (!targets) throw new ChatMediaError('range_edit_failed')
      changes.forEach((change, i) => applied.set(change, targets[i]))
      committed.push(id)
    }
  } catch (error) {
    // A collaborator or navigation failure can intervene after preflight.
    // Reverse only our tracked replacements. Keep Undo for any that remain.
    for (const id of committed.reverse()) {
      const view = await open(id).catch(() => undefined)
      const changes = groups.get(id)!
      const restored = view && replaceTrackedEdits(view, id, changes.map(change => ({
        target: applied.get(change), original: edit(change).replacement, replacement: edit(change).original,
      })))
      if (restored) {
        changes.forEach((change, i) => {
          // A compensated Undo needs the new post-rollback anchors.
          rolledBack.set(change, restored[i])
          releaseReview(applied.get(change)!)
          applied.delete(change)
        })
      }
    }
    throw error
  } finally {
    anchors.forEach(releaseReview)
  }
}
