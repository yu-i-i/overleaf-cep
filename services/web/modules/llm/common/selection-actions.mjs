// Selection actions and their order in the editor menu.
export const selectionActions = /** @type {const} */ ([
  {
    key: 'paraphrase',
    kind: 'edit',
    icon: 'drive_file_rename_outline',
  },
  { key: 'concise', kind: 'edit', icon: 'compress' },
  { key: 'academic', kind: 'edit', icon: 'science' },
  {
    key: 'proofread',
    kind: 'edit',
    icon: 'spellcheck',
  },
  { key: 'summarize', kind: 'info', icon: 'short_text' },
  { key: 'explain', kind: 'info', icon: 'lightbulb' },
])
