import type { RangeEdit } from './edits'
import type { Text } from '@codemirror/state'
import type { AckSource } from './texpresso-session'

export type DocEdits = {
  docId: string
  edits: RangeEdit[]
  /** document after the edits */
  doc: Text
  /** document the edits apply to (immutable, shared with the editor state: no copy) */
  before?: Text
  /** realtime document of the edited doc: tells when the document updater acknowledged the local ops */
  ack?: AckSource
  /** the change came from a collaborator (not a local edit) */
  remote?: boolean
}

type Sink = (change: DocEdits) => void

let sink: Sink | null = null

/**
 * The source editor publishes its edits here while a live preview session is
 * listening. There is one sink at a time, because each window has one preview.
 */
export function setTexpressoEditSink(next: Sink | null) {
  sink = next
}

export function publishTexpressoEdits(change: DocEdits) {
  sink?.(change)
}

export function hasTexpressoEditSink() {
  return sink !== null
}
