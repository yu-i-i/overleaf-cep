import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  chooseAction,
  projectFolderName,
  synchronize,
} from '../app/Synchronize.mjs'
import { NextcloudClient, parseListing } from '../app/providers/nextcloud/NextcloudClient.mjs'
import { blobHash } from '../app/BlobHash.mjs'
import { serverUrl } from '@overleaf/nextcloud-sync/protocol'

const base = { local: 'a', remote: 'a' }
const cases = [
  ['new Overleaf file', null, 'a', null, true, 'upload'],
  ['new Nextcloud file', null, null, 'a', true, 'download'],
  ['identical concurrent additions', null, 'a', 'a', true, 'record'],
  ['different concurrent additions', null, 'a', 'b', true, 'conflict'],
  ['local edit', base, 'b', 'a', true, 'upload'],
  ['remote edit', base, 'a', 'b', true, 'download'],
  ['edit on both sides', base, 'b', 'c', true, 'conflict'],
  ['delete on both sides', base, null, null, true, 'record'],
  ['local delete', base, null, 'a', true, 'delete-remote'],
  ['remote delete', base, 'a', null, true, 'delete-local'],
  ['delete against remote edit', base, null, 'b', true, 'conflict'],
  ['edit against remote deletion', base, 'b', null, true, 'conflict'],
  ['untracked file in a viewer’s folder', null, null, 'a', false, 'ignore'],
  ['remote edit in a viewer’s folder', base, 'a', 'b', false, 'conflict'],
  ['remote deletion in a viewer’s folder', base, 'a', null, false, 'conflict'],
  ['editor changes reach a viewer', base, 'b', 'a', false, 'upload'],
  [
    'CRLF document after import',
    { local: 'lf', remote: 'crlf' },
    'lf',
    'crlf',
    true,
    'record',
  ],
]
for (const [name, previous, local, remote, editable, expected] of cases) {
  test(name, () =>
    assert.equal(chooseAction(previous, local, remote, editable), expected)
  )
}

test('unchanged bytes recover a timed-out write without replaying it', () => {
  assert.equal(chooseAction(base, 'b', 'b', true), 'record')
  assert.equal(chooseAction(base, 'lf', 'crlf', true, true), 'record')
  assert.equal(
    blobHash(Buffer.alloc(0)),
    'e69de29bb2d1d6434b8b29ae775ad8c2e48c5391'
  )
})

test('project title and configured server form valid paths', () => {
  assert.equal(projectFolderName('Paper 2026'), 'Paper 2026')
  assert.throws(() => projectFolderName('../A/B'), { code: 'folder-name' })
  assert.throws(() => projectFolderName('..'), { code: 'folder-name' })
  assert.throws(() => projectFolderName('🗂'.repeat(255)), { code: 'folder-name' })
  assert.equal(
    serverUrl('https://cloud.example.org/nc/'),
    'https://cloud.example.org/nc'
  )
  assert.throws(() => serverUrl('http://cloud.example.org'))
  assert.throws(() => serverUrl('https://name:secret@cloud.example.org'))
})

const url = new URL(
  'https://cloud.example.org/nc/remote.php/dav/files/alice/Overleaf'
)
const row = (href, type, id) =>
  '<x:response><x:href>' +
  href +
  '</x:href><x:propstat><x:prop>' +
  '<x:resourcetype>' +
  type +
  '</x:resourcetype><x:getetag>&quot;abc&quot;</x:getetag>' +
  '<x:getcontentlength>0</x:getcontentlength><oc:fileid>' +
  id +
  '</oc:fileid></x:prop>' +
  '<x:status>HTTP/1.1 200 OK</x:status></x:propstat></x:response>'
const root = row(url.pathname, '<x:collection/>', '12')
const child = row(url.pathname + '/Gr%C3%BC%C3%9Fe%20%26%20%23.tex', '', '13')
const list = (rows) =>
  '<x:multistatus xmlns:x="DAV:" xmlns:oc="http://owncloud.org/ns">' +
  rows +
  '</x:multistatus>'

test('namespace-aware DAV listing in a subdirectory preserves the exact filename', async () => {
  const entries = await parseListing(list(root + child), url, 1)
  assert.equal(entries.get('').directory, true)
  assert.deepEqual(entries.get('Grüße & #.tex'), {
    id: '13',
    etag: '"abc"',
    size: 0,
    directory: false,
  })
})

test('incomplete or ambiguous DAV listings cannot be interpreted as deletions', async () => {
  for (const rows of [
    child,
    root + row('', '', '14'),
    root + child + child,
    root + child.replace('200 OK', '403 Denied'),
    root + child.replace('/Gr%C3%BC%C3%9Fe%20%26%20%23.tex', '/a%2Fb'),
    root + child.replace(url.pathname, '/elsewhere'),
    root.replace('x:getetag', 'x:unrelated'),
  ]) {
    await assert.rejects(parseListing(list(rows), url, 1))
  }
  await assert.rejects(parseListing('<!DOCTYPE d>' + list(root), url, 1))
})

test('a folder move checks the folder identity and forbids overwriting the destination', async (t) => {
  const client = new NextcloudClient(
    'https://cloud.example.org',
    'alice',
    { loginName: 'alice', appPassword: 'fixture' },
    1024
  )
  const folder = { directory: true, id: '123', etag: '"before"' }
  client.stat = async () => folder
  const outbound = t.mock.method(globalThis, 'fetch', async (_url, init) => {
    assert.equal(init.method, 'MOVE')
    assert.equal(init.headers.Overwrite, 'F')
    assert.equal(init.headers['If-Match'], '*')
    assert.equal(init.headers.Destination, client.url('Overleaf/Renamed').href)
    return new Response(null, { status: 201 })
  })
  await assert.rejects(
    client.moveFolder('Overleaf/Paper', 'Overleaf/Renamed', {
      ...folder,
      id: 'other',
    }),
    { code: 'changed' }
  )
  assert.equal(outbound.mock.callCount(), 0)
  assert.equal(
    await client.moveFolder('Overleaf/Paper', 'Overleaf/Renamed', folder),
    true
  )
  assert.equal(outbound.mock.callCount(), 1)
})

const directory = { directory: true, id: '12', etag: '"dir"' }
const mapping = {
  folder: 'Overleaf/Paper',
  folderId: '12',
  projectTitle: 'Paper',
}

test('a missing mapped folder pauses before reading or modifying the project', async () => {
  const dav = {
    stat: async () => ({ ...directory, id: 'replacement' }),
    listing: async path => path === mapping.folder
      ? new Map([['', { ...directory, id: 'replacement' }]])
      : new Map([
        ['', directory],
        ['Paper', { ...directory, id: 'replacement' }],
      ]),
  }
  await assert.rejects(
    synchronize({ dav, job: mapping, project: { name: 'Paper' }, store: {} }),
    {
      code: 'folder-missing',
      path: 'Overleaf/Paper',
    }
  )
})

test('conflicting edits defer deletion of other tracked files', async () => {
  const entry = (path, contents) => ({
    path,
    local: blobHash(contents),
    remote: blobHash(contents),
    etag: '"old"',
  })
  const job = {
    ...mapping,
    entries: {
      a: entry('gone.tex', 'remove me'),
      b: entry('main.tex', 'before'),
    },
  }
  const files = new Map([
    ['gone.tex', { hash: blobHash('remove me') }],
    ['main.tex', { hash: blobHash('editor copy') }],
  ])
  const remote = { directory: false, etag: '"new"', id: '22', size: 12 }
  const dav = {
    stat: async () => directory,
    listing: async () =>
      new Map([
        ['', directory],
        ['main.tex', remote],
      ]),
    download: async () => Buffer.from('remote copy'),
  }
  const project = {
    name: 'Paper',
    version: async () => 19,
    validPath: () => true,
    snapshot: async () => ({ files, dirs: new Set() }),
    apply: () => assert.fail('a deletion ran despite a conflict'),
  }
  const result = await synchronize({
    dav,
    project,
    job,
    store: { entries: async () => job.entries },
    guard: async () => {},
    mode: 'edit',
    maxEntries: 30,
  })
  assert.equal(result.state, 'conflict')
  assert.deepEqual(result.paths, ['main.tex'])
  assert.equal(result.conflicts[0].path, 'main.tex')
  assert.match(result.conflicts[0].id, /^[a-f0-9]{64}$/)
})

test('an unchanged open project needs only the mapped folder and history version', async () => {
  const calls = []
  const job = {
    ...mapping,
    cleanVersion: 42,
    cleanEtag: directory.etag,
    cleanMode: 'edit',
  }
  const result = await synchronize({
    dav: {
      stat: async (path) => {
        calls.push(path)
        return directory
      },
    },
    job,
    project: {
      name: 'Paper',
      version: async () => {
        calls.push('version')
        return 42
      },
    },
    mode: 'edit',
    store: { entries: () => assert.fail('loaded file checkpoints') },
  })
  assert.deepEqual(calls, ['version', 'Overleaf/Paper'])
  assert.equal(result.state, 'ok')
})

function conflictingProject() {
  const files = new Map()
  const remote = new Map()
  const entries = {}
  let revision = 1
  function edit(path, text, linked = false) {
    if (text === null) return files.delete(path)
    files.set(path, {
      id: 'ol-' + path,
      hash: blobHash(text),
      text,
      doc: true,
      linked,
    })
  }
  function put(path, text) {
    if (text === null) return remote.delete(path)
    remote.set(path, { id: 'nc-' + path, etag: '"' + revision++ + '"', text })
  }
  function track(path, ol, nc, linked = false) {
    entries[path] = {
      path,
      local: blobHash('base'),
      remote: blobHash('base'),
      etag: '"base"',
    }
    edit(path, ol, linked)
    put(path, nc)
  }
  const writes = []
  const relative = (path) => path.slice(mapping.folder.length + 1)
  const dav = {
    stat: async (path) =>
      path === mapping.folder ? directory : remote.get(relative(path)),
    listing: async () => new Map([['', directory], ...remote]),
    download: async (_path, entry) => Buffer.from(entry.text),
    upload: async (path, etag, bytes) => {
      const name = relative(path)
      assert.equal(etag, remote.get(name)?.etag)
      put(name, bytes.toString())
      writes.push(['nextcloud', name, bytes.toString()])
      return remote.get(name).etag
    },
    remove: async (path, etag) => {
      const name = relative(path)
      assert.equal(etag, remote.get(name).etag)
      put(name, null)
      writes.push(['nextcloud', name, null])
    },
  }
  const project = {
    name: 'Paper',
    version: async () => 17,
    ignore: () => false,
    validPath: () => true,
    snapshot: async () => ({ files: new Map(files), dirs: new Set() }),
    read: async (path) => Buffer.from(files.get(path).text),
    confirmFile: async (path, file) =>
      assert.equal(file?.hash, files.get(path)?.hash),
    apply: async (path, expected, bytes, guard) => {
      assert.equal(expected, files.get(path)?.hash ?? null)
      await guard()
      const text = bytes?.toString() ?? null
      edit(path, text)
      writes.push(['overleaf', path, text])
      return files.get(path)?.hash ?? null
    },
  }
  const store = {
    entries: async () => entries,
    beginExport: async () => {},
    checkpoint: async (path, entry) => {
      if (entry) entries[path] = entry
      else delete entries[path]
    },
  }
  const pass = (job = {}, mode = 'edit') =>
    synchronize({
      job: { ...mapping, ...job },
      project,
      dav,
      store,
      mode,
      guard: async () => {},
      maxEntries: 50,
    })
  return { track, edit, put, pass, writes, project }
}

test('mixed choices apply only the reviewed file revisions and explicitly selected deletions', async () => {
  const fixture = conflictingProject()
  fixture.track('remote.tex', 'local', 'cloud')
  fixture.track('local.tex', 'local', 'cloud')
  fixture.track('deleted.tex', null, 'edited')
  fixture.track('later.tex', 'later', 'later remote')
  const { conflicts } = await fixture.pass()
  const directions = {
    'remote.tex': 'nextcloud',
    'local.tex': 'overleaf',
    'deleted.tex': 'overleaf',
  }
  const resolutions = conflicts
    .filter((file) => directions[file.path])
    .map((file) => ({ id: file.id, source: directions[file.path] }))
  fixture.put('remote.tex', 'newer remote')
  const result = await fixture.pass({ conflicts, resolutions })
  assert.deepEqual(result.paths, ['later.tex', 'remote.tex'])
  assert.deepEqual(fixture.writes, [
    ['nextcloud', 'local.tex', 'local'],
    ['nextcloud', 'deleted.tex', null],
  ])
  const updated = result.conflicts.find((f) => f.path === 'remote.tex')
  assert.notEqual(updated.id, conflicts.find((f) => f.path === 'remote.tex').id)
  await fixture.pass({
    conflicts: result.conflicts,
    resolutions: [{ id: updated.id, source: 'nextcloud' }],
  })
  assert.deepEqual(fixture.writes.at(-1), [
    'overleaf',
    'remote.tex',
    'newer remote',
  ])
})

test('linked files and export-only users can only resolve towards Nextcloud', async () => {
  for (const [linked, mode] of [
    [true, 'edit'],
    [false, 'export'],
  ]) {
    const fixture = conflictingProject()
    fixture.track('paper.tex', 'local', 'cloud', linked)
    const { conflicts } = await fixture.pass({}, mode)
    assert.equal(conflicts[0].canImport, false)
    const result = await fixture.pass(
      {
        conflicts,
        resolutions: [{ id: conflicts[0].id, source: 'nextcloud' }],
      },
      mode
    )
    assert.equal(result.state, 'conflict')
    assert.deepEqual(fixture.writes, [])
    await fixture.pass(
      { conflicts, resolutions: [{ id: conflicts[0].id, source: 'overleaf' }] },
      mode
    )
    assert.deepEqual(fixture.writes, [['nextcloud', 'paper.tex', 'local']])
  }
})

test('a file changed after a choice is checked again immediately before upload', async () => {
  const fixture = conflictingProject()
  fixture.track('paper.tex', 'local', 'cloud')
  const { conflicts } = await fixture.pass()
  fixture.project.confirmFile = async () => {
    throw Error('changed during resolution')
  }
  await assert.rejects(
    fixture.pass({
      conflicts,
      resolutions: [{ id: conflicts[0].id, source: 'overleaf' }],
    }),
    /changed during resolution/
  )
  assert.deepEqual(fixture.writes, [])
})

test('selecting the surviving version recreates a file deleted on the other side', async () => {
  const fixture = conflictingProject()
  fixture.track('from-cloud.tex', null, 'cloud')
  fixture.track('from-overleaf.tex', 'local', null)
  const { conflicts } = await fixture.pass()
  const resolutions = conflicts.map(({ id, hasNextcloud }) => ({
    id,
    source: hasNextcloud ? 'nextcloud' : 'overleaf',
  }))
  assert.equal((await fixture.pass({ conflicts, resolutions })).state, 'ok')
  assert.deepEqual(fixture.writes.sort(), [
    ['nextcloud', 'from-overleaf.tex', 'local'],
    ['overleaf', 'from-cloud.tex', 'cloud'],
  ])
})

test('ambiguous or unsupported filenames stay visible for renaming', async () => {
  const fixture = conflictingProject()
  fixture.edit('Paper.tex', 'editor')
  fixture.put('paper.tex', 'cloud')
  fixture.track('bad*.tex', 'local', 'remote')
  fixture.project.validPath = (path) => !path.includes('*')
  const result = await fixture.pass()
  assert.deepEqual(result.paths, ['Paper.tex', 'bad*.tex', 'paper.tex'])
  assert.deepEqual(result.conflicts, [])
  assert.deepEqual(fixture.writes, [])
})
