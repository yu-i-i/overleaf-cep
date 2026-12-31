import { expect } from 'chai'
import { EditorState } from '@codemirror/state'
import { EditorView } from '@codemirror/view'
import { extension } from '../../../frontend/js/extensions/live-preview-edits'
import {
  type DocEdits,
  setTexpressoEditSink,
} from '../../../frontend/js/components/texpresso-viewer/edit-bus'

// The options `createExtensions` receives from use-codemirror-scope: `currentDoc`
// is a wrapper, the realtime document (with `doc_id`) is its `currentDoc` member.
const editorOptions = (docId: string) =>
  ({
    currentDoc: {
      currentDocument: { doc_id: docId },
      trackChanges: false,
      currentDoc: { doc_id: docId },
    },
  }) as any

function createView(docId: string) {
  return new EditorView({
    state: EditorState.create({
      doc: 'hello',
      extensions: [extension(editorOptions(docId))],
    }),
  })
}

describe('live preview sourceEditorExtensions slot', function () {
  let received: DocEdits[]

  beforeEach(function () {
    received = []
    window.metaAttributesCache.set('ol-livePreviewEnabled', true)
    setTexpressoEditSink(change => received.push(change))
  })

  afterEach(function () {
    setTexpressoEditSink(null)
    window.metaAttributesCache.delete('ol-livePreviewEnabled')
  })

  it('publishes document changes with the id of the edited document', function () {
    const view = createView('doc-123')
    view.dispatch({ changes: { from: 5, insert: ' world' } })
    expect(received).to.have.length(1)
    expect(received[0].docId).to.equal('doc-123')
    expect(received[0].doc.toString()).to.equal('hello world')
    view.destroy()
  })

  it('publishes nothing when the feature is disabled', function () {
    window.metaAttributesCache.set('ol-livePreviewEnabled', false)
    const view = createView('doc-123')
    view.dispatch({ changes: { from: 5, insert: '!' } })
    expect(received).to.have.length(0)
    view.destroy()
  })

  it('publishes nothing while no preview session listens', function () {
    setTexpressoEditSink(null)
    const view = createView('doc-123')
    expect(() =>
      view.dispatch({ changes: { from: 5, insert: '!' } })
    ).not.to.throw()
    expect(received).to.have.length(0)
    view.destroy()
  })
})
