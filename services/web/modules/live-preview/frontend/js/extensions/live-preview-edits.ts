import { ViewPlugin } from '@codemirror/view'
import { Transaction, type Extension } from '@codemirror/state'
import {
  hasTexpressoEditSink,
  publishTexpressoEdits,
} from '../components/texpresso-viewer/edit-bus'
import type { AckSource } from '../components/texpresso-viewer/texpresso-session'
import { changeSetToRangeEdits } from '../components/texpresso-viewer/edits'
import { isLivePreviewEnabled } from '../util/live-preview-enabled'

/**
 * `sourceEditorExtensions` slot. Forwards document changes, local and from
 * collaborators, to the live preview while a preview session is listening.
 * It is an empty extension when the feature is disabled.
 */
export const extension = (options: {
  // `createExtensions` options: `currentDoc` is a wrapper
  // ({ currentDocument, trackChanges, currentDoc }). The realtime document,
  // which carries `doc_id`, is its `currentDoc` member.
  currentDoc: { currentDoc: { doc_id: string } }
}): Extension => {
  if (!isLivePreviewEnabled()) return []
  const realtimeDoc = options.currentDoc.currentDoc
  const docId = realtimeDoc.doc_id
  // DocumentContainer provides `hasBufferedOps()` and emits `op:acknowledged`.
  const ack = isAckSource(realtimeDoc) ? realtimeDoc : undefined
  return ViewPlugin.define(() => ({
    update(update) {
      if (!update.docChanged || !hasTexpressoEditSink()) return
      for (const tr of update.transactions) {
        if (!tr.docChanged) continue
        publishTexpressoEdits({
          docId,
          edits: changeSetToRangeEdits(tr.startState.doc, tr.changes),
          doc: tr.state.doc,
          before: tr.startState.doc,
          ack,
          remote: !!tr.annotation(Transaction.remote),
        })
      }
    },
  }))
}

function isAckSource(value: unknown): value is AckSource {
  const doc = value as Partial<AckSource> | null
  return (
    typeof doc?.hasBufferedOps === 'function' &&
    typeof doc.on === 'function' &&
    typeof doc.off === 'function'
  )
}
