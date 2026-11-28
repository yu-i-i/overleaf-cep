import { test } from 'node:test'
import assert from 'node:assert/strict'
import { DavError } from '@overleaf/nextcloud-sync/http'
import { SyncError } from '@overleaf/nextcloud-sync/protocol'
import { blobHash } from '../app/BlobHash.mjs'
import { projectFolder, synchronize } from '../app/Synchronize.mjs'

function fixture(initial = null) {
  const path = 'main.tex'
  const folder = 'Overleaf/Paper'
  const root = { directory: true, id: '12', etag: '"root"' }
  const job = { folder, folderId: root.id, projectTitle: 'Paper' }
  const entries = {}
  const writes = []
  let local
  let remote
  let revision = 0
  function edit(text) {
    local = text === null ? undefined : { id: 'ol', hash: blobHash(text), text }
  }
  function put(text) {
    remote =
      text === null
        ? undefined
        : {
            id: 'nc',
            etag: '"' + ++revision + '"',
            text,
          }
  }
  edit(initial)
  put(initial)
  if (local)
    entries[path] = {
      path,
      local: local.hash,
      remote: local.hash,
      etag: remote.etag,
      remoteId: remote.id,
    }
  const dav = {
    stat: async (name) => (name === folder ? root : remote),
    listing: async () =>
      new Map([['', root], ...(remote ? [[path, remote]] : [])]),
    download: async (_name, entry) => Buffer.from(entry.text),
    upload: async (_name, etag, bytes) => {
      assert.equal(job.pending, path)
      assert.ok(job.uncertainExports.includes(path))
      assert.equal(etag, remote?.etag)
      put(bytes.toString())
      writes.push('upload')
      return remote.etag
    },
    remove: async (_name, etag) => {
      assert.equal(job.pending, path)
      assert.ok(job.uncertainExports.includes(path))
      assert.equal(etag, remote.etag)
      put(null)
      writes.push('remove')
    },
  }
  const project = {
    name: 'Paper',
    version: async () => 1,
    snapshot: async () => ({
      files: new Map(local ? [[path, local]] : []),
      dirs: new Set(),
    }),
    validPath: () => true,
    ignore: () => false,
    read: async () => Buffer.from(local.text),
    confirmFile: async (_path, file) => assert.equal(file?.hash, local?.hash),
    apply: async (_path, expected, bytes, guard) => {
      assert.equal(expected, local?.hash ?? null)
      await guard()
      await store.beginImport(path)
      edit(bytes?.toString() ?? null)
      writes.push('import')
      return local?.hash ?? null
    },
  }
  async function markPending(name) {
    assert.equal(job.pending, undefined)
    job.pending = name
    job.uncertainExports = [...new Set([...(job.uncertainExports || []), name])]
  }
  const store = {
    linkedFolderIds: async () => new Set(),
    entries: async () => entries,
    beginExport: markPending,
    beginImport: markPending,
    rejectExport: async (name, previouslyUncertain) => {
      assert.equal(job.pending, name)
      delete job.pending
      if (!previouslyUncertain)
        job.uncertainExports = job.uncertainExports.filter((p) => p !== name)
    },
    checkpoint: async (name, entry, clearPending) => {
      if (entry) entries[name] = entry
      else delete entries[name]
      job.uncertainExports = (job.uncertainExports || []).filter(
        (p) => p !== name
      )
      job.uncertainImports = (job.uncertainImports || []).filter(
        (p) => p !== name
      )
      if (clearPending) delete job.pending
    },
  }
  const pass = (options = {}, mode = 'edit', guard = async () => {}) =>
    synchronize({
      dav,
      project,
      store,
      job: { ...job, ...options },
      mode,
      guard,
      maxEntries: 10,
    })
  async function interrupt() {
    const checkpoint = store.checkpoint
    store.checkpoint = async () => {
      throw new Error('checkpoint failed')
    }
    try {
      await assert.rejects(pass(), /checkpoint failed/)
    } finally {
      store.checkpoint = checkpoint
    }
    assert.equal(job.pending, path)
    assert.deepEqual(job.uncertainExports, [path])
    // Model Resume: it must not discard transfer uncertainty.
    delete job.pending
  }
  return {
    path,
    job,
    entries,
    writes,
    edit,
    put,
    pass,
    interrupt,
    store,
    project,
    dav,
  }
}

test('an interrupted initial export cannot resurrect a subsequently deleted local file', async () => {
  const f = fixture()
  f.edit('new file')
  await f.interrupt()
  f.edit(null)
  const result = await f.pass()
  assert.equal(result.state, 'conflict')
  assert.deepEqual(result.paths, [f.path])
  assert.deepEqual(f.writes, ['upload'])
  assert.deepEqual(f.job.uncertainExports, [f.path])
  const [conflict] = result.conflicts
  assert.equal(
    (
      await f.pass({
        conflicts: result.conflicts,
        resolutions: [{ id: conflict.id, source: 'overleaf' }],
      })
    ).state,
    'ok'
  )
  assert.deepEqual(f.writes, ['upload', 'remove'])
  assert.deepEqual(f.job.uncertainExports, [])
  assert.equal(f.job.pending, undefined)
})

test('an interrupted overwrite cannot silently undo a local reversion', async () => {
  const f = fixture('original')
  f.edit('modified')
  await f.interrupt()
  f.edit('original')
  const result = await f.pass()
  assert.equal(result.state, 'conflict')
  assert.deepEqual(f.writes, ['upload'])
  assert.equal(f.entries[f.path].local, blobHash('original'))
  // A normal conflict resolution can also import the remote copy explicitly.
  assert.equal(
    (
      await f.pass({
        conflicts: result.conflicts,
        resolutions: [{ id: result.conflicts[0].id, source: 'nextcloud' }],
      })
    ).state,
    'ok'
  )
  assert.deepEqual(f.writes, ['upload', 'import'])
  assert.deepEqual(f.job.uncertainExports, [])
})

test('an interrupted remote deletion cannot delete a locally restored file', async () => {
  const f = fixture('original')
  f.edit(null)
  await f.interrupt()
  f.edit('original')
  const result = await f.pass()
  assert.equal(result.state, 'conflict')
  assert.deepEqual(f.writes, ['remove'])
  assert.deepEqual(f.job.uncertainExports, [f.path])
})

test('matching copies after an interrupted export advance the checkpoint without another write', async () => {
  const f = fixture('original')
  f.edit('new')
  await f.interrupt()
  assert.equal((await f.pass()).state, 'ok')
  assert.equal(f.entries[f.path].local, blobHash('new'))
  assert.deepEqual(f.writes, ['upload'])
  assert.deepEqual(f.job.uncertainExports, [])
})

test('two absent copies clear an interrupted deletion even without an old checkpoint', async () => {
  const f = fixture('original')
  f.edit(null)
  await f.interrupt()
  delete f.entries[f.path]
  assert.equal((await f.pass()).state, 'ok')
  assert.deepEqual(f.writes, ['remove'])
  assert.deepEqual(f.job.uncertainExports, [])
})

test('a failed intent write prevents the WebDAV operation', async () => {
  const f = fixture('original')
  f.edit('changed')
  f.store.beginExport = async () => {
    throw Error('database unavailable')
  }
  await assert.rejects(f.pass(), /database unavailable/)
  assert.deepEqual(f.writes, [])
})

test('a failed WebDAV request retains the marker, and successful writes clear it', async () => {
  const f = fixture('original')
  f.edit('changed')
  const upload = f.dav.upload
  f.dav.upload = async () => {
    throw Error('connection lost')
  }
  await assert.rejects(f.pass(), /connection lost/)
  assert.equal(f.job.pending, f.path)
  assert.deepEqual(f.job.uncertainExports, [f.path])
  delete f.job.pending
  f.dav.upload = upload
  const result = await f.pass()
  assert.equal(result.state, 'conflict')
  assert.equal(
    (
      await f.pass({
        conflicts: result.conflicts,
        resolutions: [{ id: result.conflicts[0].id, source: 'overleaf' }],
      })
    ).state,
    'ok'
  )
  assert.deepEqual(f.writes, ['upload'])
  assert.equal(f.job.pending, undefined)
  assert.deepEqual(f.job.uncertainExports, [])
  f.edit(null)
  assert.equal((await f.pass()).state, 'ok')
  assert.deepEqual(f.writes, ['upload', 'remove'])
  assert.equal(f.job.pending, undefined)
  assert.deepEqual(f.job.uncertainExports, [])
})

test('uncertain paths survive a blocked pass and bypass the clean fast path', async () => {
  const f = fixture('original')
  f.edit('changed')
  await f.interrupt()
  f.edit('original')
  f.project.validPath = () => false
  const clean = { cleanVersion: 1, cleanEtag: '"root"', cleanMode: 'edit' }
  assert.equal((await f.pass(clean)).state, 'conflict')
  assert.deepEqual(f.job.uncertainExports, [f.path])
  f.project.validPath = () => true
  assert.equal((await f.pass(clean)).conflicts.length, 1)
  assert.deepEqual(f.writes, ['upload'])
})

test('export-only users cannot import an uncertain untracked remote file', async () => {
  const f = fixture()
  f.edit('new')
  await f.interrupt()
  f.edit(null)
  const result = await f.pass({}, 'export')
  assert.equal(result.state, 'conflict')
  assert.equal(result.conflicts[0].canImport, false)
  assert.deepEqual(f.writes, ['upload'])
})

test('a refused PUT or DELETE keeps the last checkpoint and its usual retry state', async () => {
  for (const [method, status] of [
    ['PUT', 401],
    ['PUT', 507],
    ['PUT', 429],
    ['DELETE', 429],
    ['DELETE', 412],
  ]) {
    const f = fixture('original')
    f.edit(method === 'DELETE' ? null : 'changed')
    const error = new DavError(status, method)
    f.dav[method === 'DELETE' ? 'remove' : 'upload'] = async () => {
      throw error
    }
    await assert.rejects(f.pass(), (err) => err === error)
    assert.equal(f.job.pending, undefined)
    assert.deepEqual(f.job.uncertainExports, [])
    assert.equal(f.entries[f.path].local, blobHash('original'))
  }
})

test('a refused retry cannot clear uncertainty left by an earlier write', async () => {
  const f = fixture('original')
  f.edit('changed')
  await f.interrupt()
  f.edit('third revision')
  const { conflicts } = await f.pass()
  f.dav.upload = async () => {
    throw new DavError(412, 'PUT')
  }
  await assert.rejects(
    f.pass({
      conflicts,
      resolutions: [{ id: conflicts[0].id, source: 'overleaf' }],
    })
  )
  assert.equal(f.job.pending, undefined)
  assert.deepEqual(f.job.uncertainExports, [f.path])
  assert.equal((await f.pass()).state, 'conflict')
})

test('a failed PUT readback or ambiguous server error keeps its marker', async () => {
  for (const [status, method] of [
    [412, 'GET'],
    [401, 'PROPFIND'],
    [429, 'GET'],
    [429, 'PROPFIND'],
    [500, 'PUT'],
  ]) {
    const f = fixture('original')
    f.edit('changed')
    f.dav.upload = async () => {
      throw new DavError(status, method)
    }
    await assert.rejects(f.pass())
    assert.equal(f.job.pending, f.path)
    assert.deepEqual(f.job.uncertainExports, [f.path])
  }
})

test('interrupted initial import cannot resurrect a subsequently deleted remote file', async () => {
  const f = fixture()
  f.put('new file')
  await f.interrupt()
  f.put(null)
  const result = await f.pass()
  assert.equal(result.state, 'conflict')
  assert.deepEqual(result.paths, [f.path])
  assert.deepEqual(f.writes, ['import'])
  assert.deepEqual(f.job.uncertainExports, [f.path])
  assert.equal(
    (
      await f.pass({
        conflicts: result.conflicts,
        resolutions: [{ id: result.conflicts[0].id, source: 'nextcloud' }],
      })
    ).state,
    'ok'
  )
  assert.deepEqual(f.writes, ['import', 'import'])
  assert.deepEqual(f.job.uncertainExports, [])
  assert.equal(f.job.pending, undefined)
  assert.equal(f.entries[f.path], undefined)
})

test('interrupted import overwrite cannot silently undo a remote reversion', async () => {
  const f = fixture('original')
  f.put('modified')
  await f.interrupt()
  f.put('original')
  const result = await f.pass()
  assert.equal(result.state, 'conflict')
  assert.deepEqual(f.writes, ['import'])
  assert.equal(f.entries[f.path].local, blobHash('original'))
  assert.equal(
    (
      await f.pass({
        conflicts: result.conflicts,
        resolutions: [{ id: result.conflicts[0].id, source: 'overleaf' }],
      })
    ).state,
    'ok'
  )
  assert.deepEqual(f.writes, ['import', 'upload'])
  assert.deepEqual(f.job.uncertainExports, [])
  assert.equal(f.entries[f.path].local, blobHash('modified'))
})

test('interrupted local deletion cannot delete a remotely restored file', async () => {
  const f = fixture('original')
  f.put(null)
  await f.interrupt()
  f.put('original')
  const result = await f.pass()
  assert.equal(result.state, 'conflict')
  assert.deepEqual(f.writes, ['import'])
  assert.deepEqual(f.job.uncertainExports, [f.path])
})

test('matching copies recover an interrupted import without repeating it', async () => {
  const f = fixture('original')
  f.put('modified')
  await f.interrupt()
  assert.equal((await f.pass()).state, 'ok')
  assert.deepEqual(f.writes, ['import'])
  assert.deepEqual(f.job.uncertainExports, [])
  assert.equal(f.entries[f.path].local, blobHash('modified'))
})

test('two absent copies clear uncertainty after an interrupted import deletion', async () => {
  const f = fixture('original')
  f.put(null)
  await f.interrupt()
  delete f.entries[f.path]
  assert.equal((await f.pass()).state, 'ok')
  assert.deepEqual(f.writes, ['import'])
  assert.deepEqual(f.job.uncertainExports, [])
})

test('a refused export cannot clear uncertainty from an interrupted import', async () => {
  const f = fixture('original')
  f.put('modified')
  await f.interrupt()
  f.put('original')
  const { conflicts } = await f.pass()
  f.dav.upload = async () => {
    throw new DavError(412, 'PUT')
  }
  await assert.rejects(
    f.pass({
      conflicts,
      resolutions: [{ id: conflicts[0].id, source: 'overleaf' }],
    })
  )
  assert.equal(f.job.pending, undefined)
  assert.deepEqual(f.job.uncertainExports, [f.path])
  assert.equal((await f.pass()).state, 'conflict')
})

test('uncertain imports bypass cached verification and respect export-only mode', async () => {
  const f = fixture('original')
  f.put('modified')
  await f.interrupt()
  f.put('original')
  const clean = { cleanVersion: 1, cleanEtag: '"root"', cleanMode: 'export' }
  const result = await f.pass(clean, 'export')
  assert.equal(result.state, 'conflict')
  assert.equal(result.conflicts[0].canImport, false)
  assert.deepEqual(f.writes, ['import'])
})

test('a failed import before its intent write leaves the checkpoint unchanged', async () => {
  const f = fixture('original')
  f.put('modified')
  f.store.beginImport = async () => {
    throw Error('database unavailable')
  }
  await assert.rejects(f.pass(), /database unavailable/)
  assert.deepEqual(f.writes, [])
  assert.equal(f.job.pending, undefined)
  assert.equal(f.entries[f.path].local, blobHash('original'))
})

test('an interrupted import of a normalized document records equivalent content', async () => {
  const f = fixture()
  f.put('line\r\n')
  // Model a text document normalized by the Overleaf importer.
  const apply = f.project.apply
  f.project.apply = (path, expected, bytes, guard) =>
    apply(
      path,
      expected,
      Buffer.from(bytes.toString().replace(/\r\n/g, '\n')),
      guard
    )
  await f.interrupt()
  const snapshot = f.project.snapshot
  f.project.snapshot = async () => {
    const tree = await snapshot()
    tree.files.get(f.path).doc = true
    return tree
  }
  assert.equal((await f.pass()).state, 'ok')
  assert.deepEqual(f.writes, ['import'])
  assert.deepEqual(f.job.uncertainExports, [])
  assert.equal(f.entries[f.path].local, blobHash('line\n'))
  assert.equal(f.entries[f.path].remote, blobHash('line\r\n'))
})

test('a remote-only uncertain file can be reviewed and removed without downloading it', async () => {
  const f = fixture('original')
  f.put('new revision')
  await f.interrupt()
  f.edit(null)
  f.dav.download = async () => assert.fail('only Nextcloud has this file')
  const { state, conflicts } = await f.pass()
  assert.equal(state, 'conflict')
  assert.equal(conflicts[0].hasOverleaf, false)
  assert.deepEqual(f.writes, ['import'])
  f.put('newer revision')
  const stale = await f.pass({
    conflicts,
    resolutions: [{ id: conflicts[0].id, source: 'overleaf' }],
  })
  assert.equal(stale.state, 'conflict')
  assert.deepEqual(f.writes, ['import'])
  const fresh = stale.conflicts
  assert.equal(
    (
      await f.pass({
        conflicts: fresh,
        resolutions: [{ id: fresh[0].id, source: 'overleaf' }],
      })
    ).state,
    'ok'
  )
  assert.deepEqual(f.writes, ['import', 'remove'])
})

test('choosing the remote-only copy reads it once and records its actual hash', async () => {
  const f = fixture('original')
  f.put('changed')
  await f.interrupt()
  f.edit(null)
  const { conflicts } = await f.pass()
  let reads = 0
  const download = f.dav.download
  f.dav.download = (...args) => {
    reads++
    return download(...args)
  }
  await f.pass({
    conflicts,
    resolutions: [{ id: conflicts[0].id, source: 'nextcloud' }],
  })
  assert.equal(reads, 1)
  assert.equal(f.entries[f.path].local, blobHash('changed'))
  assert.equal(f.entries[f.path].remote, blobHash('changed'))
})

test('an import marker from the submitted patch is honored after Resume', async () => {
  const f = fixture('original')
  f.put('remote edit')
  f.job.uncertainImports = [f.path]
  const result = await f.pass({
    cleanVersion: 1,
    cleanEtag: '"root"',
    cleanMode: 'edit',
  })
  assert.equal(result.state, 'conflict')
  assert.deepEqual(f.writes, [])
  f.edit('remote edit')
  assert.equal((await f.pass()).state, 'ok')
  assert.deepEqual(f.job.uncertainImports, [])
})

// Add a second independent file to the checkpoint fixture, using the same
// pending marker as the first file so a skipped transfer cannot hide a leak.
function addSmallFile(f, { local, remote, base }, path = 'other.tex') {
  const remotePath = f.job.folder + '/' + path
  let localFile =
    local === null ? undefined : { id: 'ol-' + path, hash: blobHash(local) }
  let remoteFile =
    remote === null
      ? undefined
      : { id: 'nc-' + path, etag: '"other"', text: remote }
  if (base !== undefined) {
    f.entries[path] = {
      path,
      local: blobHash(base),
      remote: blobHash(base),
      etag: '"other-base"',
      remoteId: 'nc-' + path,
    }
  }
  const snapshot = f.project.snapshot
  f.project.snapshot = async () => {
    const tree = await snapshot()
    if (localFile) tree.files.set(path, localFile)
    return tree
  }
  const listing = f.dav.listing
  f.dav.listing = async () => {
    const entries = await listing()
    if (remoteFile) entries.set(path, remoteFile)
    return entries
  }
  const stat = f.dav.stat
  f.dav.stat = (name) => (name === remotePath ? remoteFile : stat(name))
  const read = f.project.read
  f.project.read = (name) =>
    name === path ? Buffer.from(local) : read(name)
  const download = f.dav.download
  f.dav.download = (name, entry) =>
    name === remotePath ? Buffer.from(entry.text) : download(name, entry)
  const upload = f.dav.upload
  f.dav.upload = async (name, etag, bytes) => {
    if (name !== remotePath) return upload(name, etag, bytes)
    assert.equal(f.job.pending, path)
    remoteFile = {
      id: 'nc-' + path,
      etag: '"other-new"',
      text: bytes.toString(),
    }
    f.writes.push('other-upload')
    return remoteFile.etag
  }
  const apply = f.project.apply
  f.project.apply = async (name, expected, bytes, guard) => {
    if (name !== path) return apply(name, expected, bytes, guard)
    assert.equal(expected, localFile?.hash ?? null)
    await guard()
    await f.store.beginImport(path)
    localFile =
      bytes === null ? undefined : { id: 'ol-' + path, hash: blobHash(bytes) }
    f.writes.push('other-import')
    return localFile?.hash ?? null
  }
  const confirm = f.project.confirmFile
  f.project.confirmFile = (name, file) =>
    name === path
      ? assert.equal(file?.hash, localFile?.hash)
      : confirm(name, file)
  const remove = f.dav.remove
  f.dav.remove = async (name, etag) => {
    if (name !== remotePath) return remove(name, etag)
    assert.equal(f.job.pending, path)
    remoteFile = undefined
    f.writes.push('other-remove')
  }
  return path
}

test('oversized remote downloads leave the checkpoint unchanged and allow another upload', async () => {
  const f = fixture('original')
  f.put('large remote file')
  f.dav.download = async () => {
    throw new SyncError('too-large')
  }
  const other = addSmallFile(f, { local: 'new', remote: null })
  const result = await f.pass()
  assert.deepEqual(result, {
    state: 'too-large',
    paths: [f.path],
    conflicts: [],
  })
  assert.deepEqual(f.writes, ['other-upload'])
  assert.equal(f.entries[f.path].local, blobHash('original'))
  assert.equal(f.entries[other].local, blobHash('new'))
  assert.equal(f.job.pending, undefined)
})

test('oversized history reads allow another import and never begin an export', async () => {
  const f = fixture('original')
  f.edit('large local file')
  f.project.read = async () => {
    throw new SyncError('too-large')
  }
  const other = addSmallFile(f, { local: null, remote: 'new' })
  const result = await f.pass()
  assert.equal(result.state, 'too-large')
  assert.deepEqual(result.paths, [f.path])
  assert.deepEqual(f.writes, ['other-import'])
  assert.equal(f.entries[other].local, blobHash('new'))
  assert.equal(f.entries[f.path].local, blobHash('original'))
  assert.equal(f.job.pending, undefined)
})

test('a refused oversized PUT releases the marker and allows unrelated transfers', async () => {
  const f = fixture('original')
  f.edit('large local file')
  f.dav.upload = async () => {
    throw new DavError(413, 'PUT')
  }
  addSmallFile(f, { local: 'new', remote: null })
  assert.equal((await f.pass()).state, 'too-large')
  assert.deepEqual(f.writes, ['other-upload'])
  assert.equal(f.job.pending, undefined)
  assert.deepEqual(f.job.uncertainExports, [])
  assert.equal(f.entries[f.path].local, blobHash('original'))
})

test('a size failure during PUT readback must still stop the pass with a pending marker', async () => {
  const f = fixture('original')
  f.edit('new content')
  f.dav.upload = async () => {
    throw new SyncError('too-large')
  }
  addSmallFile(f, { local: 'new', remote: null })
  await assert.rejects(f.pass(), { code: 'too-large' })
  assert.equal(f.job.pending, f.path)
  assert.deepEqual(f.job.uncertainExports, [f.path])
  assert.deepEqual(f.writes, [])
})

test('an oversized destination defers automatic deletion of a possible rename source', async () => {
  const f = fixture('original')
  f.put('large remote file')
  f.dav.download = async () => {
    throw new SyncError('too-large')
  }
  addSmallFile(f, { local: null, remote: 'old', base: 'old' })
  assert.equal((await f.pass()).state, 'too-large')
  assert.deepEqual(f.writes, [])
})

test('oversized files and independent conflicts are reported separately', async () => {
  const f = fixture('original')
  f.put('large remote file')
  f.dav.download = async () => {
    throw new SyncError('too-large')
  }
  const other = addSmallFile(f, {
    local: 'local edit',
    remote: 'remote edit',
    base: 'original',
  })
  const result = await f.pass()
  assert.equal(result.state, 'conflict')
  assert.deepEqual(result.paths, [other])
  assert.deepEqual(result.oversizedPaths, [f.path])
  assert.equal(result.conflicts[0].path, other)
})

test('an oversized previously conflicting file keeps its conflict until it can be checked', async () => {
  const f = fixture('original')
  f.edit('local edit')
  f.put('remote edit')
  const { conflicts } = await f.pass()
  // The remote revision must change before a new content read is necessary.
  f.put('larger remote edit')
  const download = f.dav.download
  f.dav.download = async () => {
    throw new SyncError('too-large')
  }
  const result = await f.pass({ conflicts })
  assert.equal(result.state, 'conflict')
  assert.deepEqual(result.oversizedPaths, [f.path])
  assert.deepEqual(result.conflicts, conflicts)
  // Although only one side now differs from the original base, it still needs review.
  f.put('original')
  f.dav.download = download
  assert.equal((await f.pass({ conflicts: result.conflicts })).state, 'conflict')
  assert.deepEqual(f.writes, [])
})

test('oversized uncertain files retain their interrupted-transfer evidence', async () => {
  const f = fixture('original')
  f.put('large remote file')
  f.job.uncertainImports = [f.path]
  f.dav.download = async () => {
    throw new SyncError('too-large')
  }
  addSmallFile(f, { local: 'new', remote: null })
  assert.equal((await f.pass()).state, 'too-large')
  assert.deepEqual(f.job.uncertainImports, [f.path])
  assert.deepEqual(f.writes, ['other-upload'])
})

test('other read failures still stop the pass instead of silently skipping files', async () => {
  const f = fixture('original')
  f.put('remote edit')
  f.dav.download = async () => {
    throw new DavError(401, 'GET')
  }
  addSmallFile(f, { local: 'new', remote: null })
  await assert.rejects(f.pass(), { status: 401 })
  assert.deepEqual(f.writes, [])
})

test('a confirmed pre-write import rejection allows unrelated transfers', async () => {
  const f = fixture('original')
  f.put('large remote file')
  f.project.apply = async () => {
    throw new SyncError('import-too-large', f.path)
  }
  const other = addSmallFile(f, { local: 'new', remote: null })
  const result = await f.pass()
  assert.deepEqual(result, {
    state: 'too-large',
    paths: [f.path],
    conflicts: [],
  })
  assert.deepEqual(f.writes, ['other-upload'])
  assert.equal(f.entries[f.path].local, blobHash('original'))
  assert.equal(f.entries[other].local, blobHash('new'))
  assert.equal(f.job.pending, undefined)
})

test('a confirmed rejection during conflict resolution preserves conflict and uncertainty', async () => {
  const f = fixture('original')
  f.put('remote edit')
  f.job.uncertainExports = [f.path]
  const { conflicts } = await f.pass()
  f.project.apply = async () => {
    throw new SyncError('import-too-large', f.path)
  }
  addSmallFile(f, { local: 'new', remote: null })
  const result = await f.pass({
    conflicts,
    resolutions: [{ id: conflicts[0].id, source: 'nextcloud' }],
  })
  assert.equal(result.state, 'conflict')
  assert.deepEqual(result.paths, [f.path])
  assert.deepEqual(result.oversizedPaths, [f.path])
  assert.deepEqual(result.conflicts, conflicts)
  assert.deepEqual(f.job.uncertainExports, [f.path])
  assert.equal(f.job.pending, undefined)
  assert.deepEqual(f.writes, ['other-upload'])
})

test('a generic import size failure after write intent still stops synchronization', async () => {
  const f = fixture('original')
  f.put('remote edit')
  f.project.apply = async () => {
    await f.store.beginImport(f.path)
    throw new SyncError('too-large', f.path)
  }
  addSmallFile(f, { local: 'new', remote: null })
  await assert.rejects(f.pass(), { code: 'too-large' })
  assert.equal(f.job.pending, f.path)
  assert.deepEqual(f.job.uncertainExports, [f.path])
  assert.deepEqual(f.writes, [])
})

test('a generic import size failure without write intent is not assumed safe to skip', async () => {
  const f = fixture('original')
  f.put('remote edit')
  f.project.apply = async () => {
    throw new SyncError('too-large', f.path)
  }
  addSmallFile(f, { local: 'new', remote: null })
  await assert.rejects(f.pass(), { code: 'too-large' })
  assert.deepEqual(f.writes, [])
})

test('a rejected oversized import defers unrelated automatic deletions', async () => {
  const f = fixture('original')
  f.put('remote edit')
  f.project.apply = async () => {
    throw new SyncError('import-too-large', f.path)
  }
  addSmallFile(f, { local: null, remote: 'old', base: 'old' })
  assert.equal((await f.pass()).state, 'too-large')
  assert.deepEqual(f.writes, [])
})

function folderFixture({ linked = false, occupied = false, targetLinked = false, linkedIds = [] } = {}) {
  const source = { directory: true, id: 'source', etag: '"source"' }
  const target = { directory: true, id: 'target', etag: '"target"' }
  const folders = new Map()
  const writes = []
  const job = linked
    ? { folder: 'Overleaf/Old', folderId: source.id, projectTitle: 'Old' }
    : {}
  if (linked) folders.set(job.folder, source)
  if (occupied) folders.set('Overleaf/New', target)
  const dav = {
    stat: async (path) => folders.get(path) ?? null,
    listing: async (path) => path === 'Overleaf'
      ? new Map([...folders].map(([name, value]) => [name.slice(9), value]))
      : folders.has(path) ? new Map([['', folders.get(path)]]) : null,
    ensureFolder: async () => {},
    mkdir: async (path) => {
      writes.push(['mkdir', path])
      if (folders.has(path)) return false
      folders.set(path, source)
      return true
    },
    remove: async (path, etag) => {
      assert.ok(folders.get(path)?.directory)
      assert.equal(etag, '*')
      writes.push(['remove', path])
      folders.delete(path)
    },
    moveFolder: async (from, to, expected) => {
      assert.equal(folders.get(from), expected)
      writes.push(['move', from, to])
      if (folders.has(to)) return false
      folders.delete(from)
      folders.set(to, expected)
      return true
    },
  }
  const save = async (folder, folderId, projectTitle) => {
    Object.assign(job, { folder, folderId, projectTitle })
    delete job.folderOperation
  }
  const operations = {
    begin: async operation => {
      assert.equal(job.folderOperation, undefined)
      job.folderOperation = operation
    },
    clear: async () => { delete job.folderOperation },
  }
  const run = (adoptMatchingFolder) => projectFolder(dav, job, 'New', async () => {}, save,
    async (id) => targetLinked || linkedIds.includes(id), adoptMatchingFolder, undefined, operations)
  return { job, run, folders, writes, dav, source, target }
}

test('a new project cannot use or suffix an occupied exact folder name', async () => {
  const f = folderFixture({ occupied: true })
  await assert.rejects(f.run(), { code: 'folder-exists', path: 'Overleaf/New' })
  assert.deepEqual(f.writes, [])
  assert.equal(f.job.folder, undefined)
  f.folders.delete('Overleaf/New')
  await f.run()
  assert.equal(f.job.folder, 'Overleaf/New')
})

test('a renamed project moves its original folder to the exact project name', async () => {
  const f = folderFixture({ linked: true })
  await f.run()
  assert.deepEqual(f.writes, [['move', 'Overleaf/Old', 'Overleaf/New']])
  assert.equal(f.job.folderId, f.source.id)
  assert.equal(f.job.folder, 'Overleaf/New')
})

for (const linked of [false, true]) {
  for (const action of ['overwrite-folder', 'rename-folder']) {
    test(`${linked ? 'linked' : 'initial'} folder collision: ${action}`, async () => {
      const f = folderFixture({ linked, occupied: true })
      await assert.rejects(f.run(), (err) => {
        assert.equal(err.code, linked ? 'folder-rename-conflict' : 'folder-exists')
        assert.match(err.folderConflictId, /^[a-f0-9]{64}$/)
        f.job.folderResolution = { action, id: err.folderConflictId }
        return true
      })
      assert.deepEqual(f.writes, [])
      await f.run()
      assert.equal(f.folders.get('Overleaf/New'), f.source)
      assert.equal(f.job.folder, 'Overleaf/New')
      assert.equal(f.job.folderId, f.source.id)
      if (action === 'rename-folder') {
        const renamed = f.writes[0][2]
        assert.match(renamed, /^Overleaf\/New \(\d{4}-\d{2}-\d{2}_\d{2}-\d{2}-\d{2}\.\d{3}Z\)$/)
        assert.equal(f.folders.get(renamed), f.target)
        assert.ok(f.writes.every(([op]) => op !== 'remove'))
      } else {
        assert.deepEqual(f.writes, [
          ['remove', 'Overleaf/New'],
          linked ? ['move', 'Overleaf/Old', 'Overleaf/New'] : ['mkdir', 'Overleaf/New'],
        ])
        assert.equal([...f.folders.values()].includes(f.target), false)
      }
    })
  }
}

test('a confirmation cannot replace a changed destination', async () => {
  const f = folderFixture({ linked: true, occupied: true })
  await assert.rejects(f.run(), (err) => {
    f.job.folderResolution = { action: 'overwrite-folder', id: err.folderConflictId }
    return true
  })
  f.folders.set('Overleaf/New', { ...f.target, etag: '"edited"' })
  await assert.rejects(f.run(), (err) => {
    assert.equal(err.code, 'folder-rename-conflict')
    assert.notEqual(err.folderConflictId, f.job.folderResolution.id)
    return true
  })
  assert.deepEqual(f.writes, [])
})

for (const linked of [false, true]) {
  test(`${linked ? 'linked' : 'initial'} destination belonging to another project`, async () => {
    const f = folderFixture({ linked, occupied: true, targetLinked: true })
    await assert.rejects(f.run(), (err) => {
      assert.equal(err.code, linked ? 'folder-rename-conflict' : 'folder-exists')
      assert.equal(err.folderConflictReason, 'linked')
      assert.equal(err.folderConflictId, undefined)
      return true
    })
    assert.deepEqual(f.writes, [])
  })

  test(`${linked ? 'linked' : 'initial'} destination occupied by a file`, async () => {
    const f = folderFixture({ linked, occupied: true })
    f.folders.set('Overleaf/New', { ...f.target, directory: false })
    await assert.rejects(f.run(), (err) => {
      assert.equal(err.code, linked ? 'folder-rename-conflict' : 'folder-exists')
      assert.equal(err.folderConflictReason, 'file')
      assert.equal(err.folderConflictId, undefined)
      return true
    })
    assert.deepEqual(f.writes, [])
  })
}

test('a confirmed destination replaced by a file reports the new obstruction', async () => {
  const f = folderFixture({ linked: true, occupied: true })
  await assert.rejects(f.run(), (err) => {
    f.job.folderResolution = { action: 'overwrite-folder', id: err.folderConflictId }
    return true
  })
  const stat = f.dav.stat
  let calls = 0
  f.dav.stat = async (path) => {
    if (path === 'Overleaf/New' && ++calls === 2) {
      return { directory: false, id: 'new-file', etag: '"new"' }
    }
    return stat(path)
  }
  await assert.rejects(f.run(), (err) => {
    assert.equal(err.code, 'folder-rename-conflict')
    assert.equal(err.folderConflictReason, 'file')
    assert.equal(err.folderConflictId, undefined)
    return true
  })
  assert.deepEqual(f.writes, [])
})

test('a competing creation never triggers an overwrite without confirmation', async () => {
  const f = folderFixture({ linked: true })
  f.dav.moveFolder = async () => {
    f.folders.set('Overleaf/New', f.target)
    return false
  }
  await assert.rejects(f.run(), { code: 'folder-rename-conflict' })
  assert.equal(f.folders.get('Overleaf/New'), f.target)
  assert.equal(f.folders.get('Overleaf/Old'), f.source)
})

test('a failed source move after overwrite leaves the source untouched', async () => {
  const f = folderFixture({ linked: true, occupied: true })
  await assert.rejects(f.run(), (err) => {
    f.job.folderResolution = { action: 'overwrite-folder', id: err.folderConflictId }
    return true
  })
  const move = f.dav.moveFolder
  f.dav.moveFolder = async (from, to, expected) => {
    if (from === 'Overleaf/Old') throw new Error('connection lost')
    return move(from, to, expected)
  }
  await assert.rejects(f.run(), /connection lost/)
  assert.equal(f.folders.get('Overleaf/Old'), f.source)
  assert.equal(f.folders.has('Overleaf/New'), false)
  assert.deepEqual(f.writes, [['remove', 'Overleaf/New']])
  assert.equal(f.job.folder, 'Overleaf/Old')
})


test('an occupied initial destination linked to another project cannot be replaced', async () => {
  const f = folderFixture({ occupied: true, targetLinked: true })
  await assert.rejects(f.run(), (err) => {
    assert.equal(err.code, 'folder-exists')
    assert.equal(err.folderConflictId, undefined)
    return true
  })
  assert.deepEqual(f.writes, [])
})

test('an initial creation race does not implicitly overwrite', async () => {
  const f = folderFixture()
  f.dav.mkdir = async (path) => {
    f.folders.set(path, f.target)
    return false
  }
  await assert.rejects(f.run(), { code: 'folder-exists' })
  assert.equal(f.folders.get('Overleaf/New'), f.target)
  assert.equal(f.job.folder, undefined)
})

function matchingFolderFixture({ linked = false, text = 'same', remoteText = text, doc = false, targetLinked = false, linkedIds = [] } = {}) {
  const f = folderFixture({ linked, occupied: true, targetLinked })
  if (linked) f.job.cleanEtag = f.source.etag
  const path = 'main.tex'
  const remoteFile = { id: 'file', etag: '"file"', size: Buffer.byteLength(remoteText) }
  let localVersion = 1
  let entries = { old: { path: 'old.tex', local: blobHash('old'), remote: blobHash('old'), etag: '"old"' } }
  const project = {
    name: 'New',
    version: async () => localVersion,
    snapshot: async () => ({ dirs: new Set(), files: new Map([[path, { id: 'doc', hash: blobHash(text), doc }]]) }),
  }
  const store = {
    isLinkedFolder: async () => targetLinked,
    linkedFolderIds: async ids => new Set(ids.filter(id => linkedIds.includes(id))),
    adoptFolder: async (folder, folderId, projectTitle, verified) => {
      Object.assign(f.job, { folder, folderId, projectTitle })
      entries = verified
    },
    folder: () => assert.fail('an existing matching folder must not be recreated'),
  }
  f.dav.listing = async () => new Map([['', f.target], [path, remoteFile]])
  f.dav.download = async () => Buffer.from(remoteText)
  const pass = () => synchronize({
    dav: f.dav, job: f.job, project, store, guard: async () => {}, maxEntries: 10, mode: 'edit',
  })
  return { ...f, project, path, pass, getEntries: () => entries, remoteFile, edit: () => ++localVersion }
}

for (const linked of [false, true]) {
  test(`${linked ? 'renaming a linked project' : 'initial export'} adopts a matching folder without changing Nextcloud`, async () => {
    const f = matchingFolderFixture({ linked })
    assert.deepEqual(await f.pass(), { state: 'ok' })
    assert.equal(f.job.folderId, f.target.id)
    assert.equal(f.job.folder, 'Overleaf/New')
    assert.equal(f.folders.get('Overleaf/New'), f.target)
    if (linked) assert.equal(f.folders.get('Overleaf/Old'), f.source)
    assert.deepEqual(f.writes, [])
    assert.deepEqual(Object.values(f.getEntries()), [
      { path: f.path, local: blobHash('same'), remote: blobHash('same'), etag: f.remoteFile.etag, remoteId: f.remoteFile.id },
    ])
  })
}

test('adoption refuses a separately mapped descendant even if all files match', async () => {
  const f = matchingFolderFixture({ linkedIds: ['other-root'] })
  const sub = { directory: true, id: 'other-root', etag: '"sub"' }
  const listing = f.dav.listing
  f.dav.listing = async path => path === 'Overleaf/New/shared'
    ? new Map([['', sub]])
    : (await listing()).set('shared', sub)
  f.dav.download = () => assert.fail('another project owns the shared subfolder')
  await assert.rejects(f.pass(), { code: 'folder-exists', folderConflictReason: 'linked' })
  assert.equal(f.job.folder, undefined)
})

test('renaming cannot discard a recorded conflict or an unverified source revision', async () => {
  const f = matchingFolderFixture({ linked: true })
  const original = f.getEntries()
  f.job.conflictPaths = [f.path]
  f.dav.download = () => assert.fail('source must be settled before comparing the target')
  await assert.rejects(f.pass(), { code: 'folder-rename-conflict' })
  assert.deepEqual(f.job.conflictPaths, [f.path])
  delete f.job.conflictPaths
  f.job.cleanEtag = '"earlier"'
  await assert.rejects(f.pass(), { code: 'folder-rename-conflict' })
  assert.equal(f.job.folderId, f.source.id)
  assert.equal(f.getEntries(), original)
})

test('an edit in the original folder during rename comparison preserves its mapping', async () => {
  const f = matchingFolderFixture({ linked: true })
  const download = f.dav.download
  f.dav.download = async (...args) => {
    f.folders.set(f.job.folder, { ...f.source, etag: '"edited"' })
    return download(...args)
  }
  await assert.rejects(f.pass(), { code: 'folder-rename-conflict' })
  assert.equal(f.job.folderId, f.source.id)
  assert.deepEqual(f.writes, [])
})

test('a matching destination is adopted when an overwrite confirmation is stale', async () => {
  const f = matchingFolderFixture()
  f.job.folderResolution = { action: 'overwrite-folder', id: 'a'.repeat(64) }
  assert.deepEqual(await f.pass(), { state: 'ok' })
  assert.deepEqual(f.writes, [])
})

test('different file contents keep the initial export unlinked', async () => {
  const f = matchingFolderFixture({ remoteText: 'different' })
  await assert.rejects(f.pass(), { code: 'folder-exists' })
  assert.equal(f.job.folder, undefined)
  assert.deepEqual(f.writes, [])
})

test('an extra remote file prevents automatic adoption', async () => {
  const f = matchingFolderFixture()
  const listing = f.dav.listing
  f.dav.listing = async () => (await listing()).set('extra.tex', { id: 'extra', etag: '"extra"' })
  await assert.rejects(f.pass(), { code: 'folder-exists' })
  assert.equal(f.job.folder, undefined)
  assert.deepEqual(f.writes, [])
})

test('an extra empty Overleaf directory does not prevent adoption', async () => {
  const f = matchingFolderFixture()
  const snapshot = f.project.snapshot
  f.project.snapshot = async () => ({
    ...(await snapshot()), dirs: new Set(['empty', 'empty/nested']),
  })
  assert.deepEqual(await f.pass(), { state: 'ok' })
  assert.equal(f.job.folderId, f.target.id)
  assert.deepEqual(f.writes, [])
})

test('extra empty Nextcloud directories do not prevent adoption', async () => {
  const f = matchingFolderFixture()
  const listing = f.dav.listing
  const empty = { directory: true, id: 'empty', etag: '"empty"' }
  const nested = { directory: true, id: 'nested', etag: '"nested"' }
  f.dav.listing = async (path) => {
    if (path === 'Overleaf/New/empty')
      return new Map([['', empty], ['nested', nested]])
    if (path === 'Overleaf/New/empty/nested')
      return new Map([['', nested]])
    return (await listing()).set('empty', empty)
  }
  assert.deepEqual(await f.pass(), { state: 'ok' })
  assert.equal(f.job.folderId, f.target.id)
  assert.deepEqual(f.writes, [])
})

test('a file inside an extra Nextcloud directory prevents adoption', async () => {
  const f = matchingFolderFixture()
  const listing = f.dav.listing
  const extra = { directory: true, id: 'extra', etag: '"extra"' }
  f.dav.listing = async (path) => {
    if (path === 'Overleaf/New/extra')
      return new Map([['', extra], ['extra.tex', { id: 'file2', etag: '"file2"' }]])
    return (await listing()).set('extra', extra)
  }
  await assert.rejects(f.pass(), { code: 'folder-exists' })
  assert.equal(f.job.folder, undefined)
  assert.deepEqual(f.writes, [])
})

test('normalized text line endings match and preserve both hashes', async () => {
  const f = matchingFolderFixture({ text: 'same\n', remoteText: 'same\r\n', doc: true })
  assert.deepEqual(await f.pass(), { state: 'ok' })
  assert.deepEqual(Object.values(f.getEntries()), [
    { path: f.path, local: blobHash('same\n'), remote: blobHash('same\r\n'), etag: f.remoteFile.etag, remoteId: f.remoteFile.id },
  ])
})

test('an unreadable oversized file does not establish a baseline', async () => {
  const f = matchingFolderFixture()
  f.dav.download = async () => { throw new SyncError('too-large') }
  await assert.rejects(f.pass(), { code: 'folder-exists' })
  assert.equal(f.job.folder, undefined)
  assert.deepEqual(f.writes, [])
})

for (const status of [403, 413, 423]) {
  for (const linked of [false, true]) {
    test(`GET ${status} during ${linked ? 'rename' : 'initial export'} comparison offers folder collision resolution`, async () => {
      const f = matchingFolderFixture({ linked })
      const originalFolder = f.job.folder
      const originalEntries = f.getEntries()
      f.dav.download = async () => { throw new DavError(status, 'GET') }
      await assert.rejects(f.pass(), err => {
        assert.equal(err.code, linked ? 'folder-rename-conflict' : 'folder-exists')
        assert.ok(err.folderConflictId)
        return true
      })
      assert.equal(f.job.folder, originalFolder)
      assert.equal(f.getEntries(), originalEntries)
      assert.deepEqual(f.writes, [])
    })
  }
}

for (const status of [401, 404, 412, 429, 500]) {
  test(`GET ${status} during comparison still interrupts synchronization`, async () => {
    const f = matchingFolderFixture()
    const error = new DavError(status, 'GET')
    f.dav.download = async () => { throw error }
    await assert.rejects(f.pass(), err => err === error)
    assert.equal(f.job.folder, undefined)
    assert.deepEqual(f.writes, [])
  })
}

test('a network failure during comparison does not offer a destructive confirmation', async () => {
  const f = matchingFolderFixture()
  const error = new Error('network failure')
  f.dav.download = async () => { throw error }
  await assert.rejects(f.pass(), err => err === error)
  assert.deepEqual(f.writes, [])
})

test('an oversized listing prevents automatic adoption but allows collision resolution', async () => {
  const f = matchingFolderFixture()
  f.dav.listing = async () => { throw new SyncError('listing-too-large') }
  await assert.rejects(f.pass(), err => {
    assert.equal(err.code, 'folder-exists')
    assert.ok(err.folderConflictId)
    return true
  })
  assert.equal(f.job.folder, undefined)
  assert.deepEqual(f.writes, [])
})

test('a project edit during comparison prevents adoption', async () => {
  const f = matchingFolderFixture()
  const download = f.dav.download
  f.dav.download = async (...args) => {
    f.edit()
    return download(...args)
  }
  await assert.rejects(f.pass(), { code: 'changed' })
  assert.equal(f.job.folder, undefined)
  assert.deepEqual(f.writes, [])
})

test('a target edit during comparison prevents adoption', async () => {
  const f = matchingFolderFixture()
  const download = f.dav.download
  f.dav.download = async (...args) => {
    f.folders.set('Overleaf/New', { ...f.target, etag: '"changed"' })
    return download(...args)
  }
  await assert.rejects(f.pass(), { code: 'changed' })
  assert.equal(f.job.folder, undefined)
  assert.deepEqual(f.writes, [])
})

test('matching contents never allow adoption of another linked folder', async () => {
  const f = matchingFolderFixture({ targetLinked: true })
  f.dav.download = () => assert.fail('another project owns this folder')
  await assert.rejects(f.pass(), (err) => err.code === 'folder-exists' && err.folderConflictId === undefined)
  assert.equal(f.job.folder, undefined)
  assert.deepEqual(f.writes, [])
})


test('a confirmed overwrite deletes the target even if creation subsequently fails', async () => {
  const f = folderFixture({ occupied: true })
  await assert.rejects(f.run(), (err) => {
    f.job.folderResolution = { action: 'overwrite-folder', id: err.folderConflictId }
    return true
  })
  f.dav.mkdir = async () => { throw new Error('connection lost') }
  await assert.rejects(f.run(), /connection lost/)
  assert.deepEqual(f.writes, [['remove', 'Overleaf/New']])
  assert.equal(f.folders.has('Overleaf/New'), false)
  assert.equal(f.job.folder, undefined)
})

for (const directory of [false, true]) {
  test(`a newly created folder containing an unexpected ${directory ? 'subdirectory' : 'file'} is not linked`, async () => {
    const f = folderFixture()
    const listing = f.dav.listing
    f.dav.listing = async (path) => (await listing(path)).set('unexpected', {
      directory, id: 'unexpected', etag: '"unexpected"',
    })
    await assert.rejects(f.run(), (err) => {
      assert.equal(err.code, 'folder-exists')
      assert.match(err.folderConflictId, /^[a-f0-9]{64}$/)
      return true
    })
    assert.deepEqual(f.writes, [['mkdir', 'Overleaf/New']])
    assert.equal(f.job.folder, undefined)
  })
}

test('a replaced empty directory during verification is not linked', async () => {
  const f = folderFixture()
  const listing = f.dav.listing
  f.dav.listing = async (path) => {
    f.folders.set(path, f.target)
    return listing(path)
  }
  await assert.rejects(f.run(), { code: 'changed' })
  assert.equal(f.job.folder, undefined)
})

test('an interrupted creation is treated as an existing folder on retry', async () => {
  const f = folderFixture()
  const listing = f.dav.listing
  f.dav.listing = async () => { throw new Error('connection lost') }
  await assert.rejects(f.run(), /connection lost/)
  assert.equal(f.job.folder, undefined)
  f.dav.listing = listing
  await assert.rejects(f.run(), { code: 'folder-exists' })
  assert.deepEqual(f.writes, [['mkdir', 'Overleaf/New']])
  assert.equal(f.job.folder, undefined)
})

for (const replacement of [null, { directory: true, id: 'replacement', etag: '"source"' }, { directory: true, id: 'source', etag: '"edited"' }]) {
  test(`a changed source prevents confirmed overwrite (${replacement?.id ?? 'missing'}, ${replacement?.etag ?? ''})`, async () => {
    const f = folderFixture({ linked: true, occupied: true })
    await assert.rejects(f.run(), err => {
      f.job.folderResolution = { action: 'overwrite-folder', id: err.folderConflictId }
      return true
    })
    const stat = f.dav.stat
    let reads = 0
    f.dav.stat = async path => {
      if (path === 'Overleaf/Old' && ++reads === 2) return replacement
      return stat(path)
    }
    await assert.rejects(f.run(), { code: replacement?.id === 'source' ? 'changed' : 'folder-missing' })
    assert.deepEqual(f.writes, [])
    assert.equal(f.folders.get('Overleaf/New'), f.target)
  })
}

test('a destination replaced during the final checks is not deleted', async () => {
  const f = folderFixture({ linked: true, occupied: true })
  await assert.rejects(f.run(), err => {
    f.job.folderResolution = { action: 'overwrite-folder', id: err.folderConflictId }
    return true
  })
  const stat = f.dav.stat
  let reads = 0
  f.dav.stat = async path => {
    if (path === 'Overleaf/New' && ++reads === 3) {
      f.folders.set(path, { ...f.target, id: 'replacement' })
    }
    return stat(path)
  }
  await assert.rejects(f.run(), { code: 'folder-rename-conflict' })
  assert.deepEqual(f.writes, [])
  assert.equal(f.folders.get('Overleaf/New').id, 'replacement')
})

function nestedUploadFixture() {
  const f = fixture()
  const path = 'src/chapters/main.tex'
  f.edit('new file')
  const snapshot = f.project.snapshot
  f.project.snapshot = async () => {
    const result = await snapshot()
    result.files.set(path, result.files.get(f.path))
    result.files.delete(f.path)
    result.dirs = new Set(['src', 'src/chapters'])
    return result
  }
  const created = []
  f.dav.ensureFolder = async name => { created.push(name) }
  return { ...f, path, created }
}

test('a replaced root prevents parent-directory creation', async () => {
  const f = nestedUploadFixture()
  const stat = f.dav.stat
  const read = f.project.read
  let replaced = false
  f.project.read = async (...args) => {
    replaced = true
    return read(...args)
  }
  f.dav.stat = async name => {
    if (name === f.job.folder && replaced)
      return { directory: true, id: 'replacement', etag: '"replacement"' }
    return stat(name)
  }
  await assert.rejects(f.pass(), { code: 'folder-missing' })
  assert.deepEqual(f.created, [])
  assert.deepEqual(f.writes, [])
  assert.equal(f.job.pending, undefined)
})

test('the root is rechecked before each missing parent-directory creation', async () => {
  const f = nestedUploadFixture()
  const stat = f.dav.stat
  f.dav.stat = async name => {
    if (name === f.job.folder && f.created.length)
      return { directory: true, id: 'replacement', etag: '"replacement"' }
    return stat(name)
  }
  await assert.rejects(f.pass(), { code: 'folder-missing' })
  assert.deepEqual(f.created, [f.job.folder + '/src'])
  assert.deepEqual(f.writes, [])
  assert.equal(f.job.pending, undefined)
})

test('an obsolete explicit conflict choice cannot create parent directories', async () => {
  const f = nestedUploadFixture()
  const uncertainExports = [f.path]
  const conflict = await f.pass({ uncertainExports })
  assert.equal(conflict.state, 'conflict')
  assert.equal(conflict.conflicts[0].path, f.path)
  f.project.confirmFile = async () => { throw new SyncError('changed', f.path) }
  const resolutions = [{ id: conflict.conflicts[0].id, source: 'overleaf' }]
  await assert.rejects(f.pass({ uncertainExports, resolutions }), { code: 'changed' })
  assert.deepEqual(f.created, [])
  assert.deepEqual(f.writes, [])
})

test('a normal nested upload still creates the necessary directories', async () => {
  const f = nestedUploadFixture()
  f.dav.upload = async (name, etag, bytes) => {
    assert.equal(name, f.job.folder + '/' + f.path)
    assert.equal(etag, undefined)
    assert.equal(bytes.toString(), 'new file')
    assert.equal(f.job.pending, f.path)
    f.writes.push('upload')
    return '"new"'
  }
  assert.equal((await f.pass()).state, 'ok')
  assert.deepEqual(f.created, [f.job.folder + '/src', f.job.folder + '/src/chapters'])
  assert.deepEqual(f.writes, ['upload'])
  assert.equal(f.job.pending, undefined)
})


test('a credential replacement during a history read stops an export before recording intent', async () => {
  const f = fixture('original')
  f.edit('local edit')
  let replaced = false
  const read = f.project.read
  f.project.read = async (...args) => {
    const result = await read(...args)
    replaced = true
    return result
  }
  await assert.rejects(f.pass({}, 'edit', async (force = true) => {
    if (force && replaced) throw new SyncError('changed')
  }), { code: 'changed' })
  assert.ok(replaced)
  assert.equal(f.job.pending, undefined)
  assert.deepEqual(f.writes, [])
})


test('a lost source MOVE response recovers the original mapping by ID', async () => {
  const f = folderFixture({ linked: true })
  const move = f.dav.moveFolder
  f.dav.moveFolder = async (...args) => {
    await move(...args)
    throw new Error('lost response')
  }
  await assert.rejects(f.run(), /lost response/)
  assert.equal(f.job.folderOperation.kind, 'move-source')
  assert.equal(f.job.folder, 'Overleaf/Old')
  await f.run()
  assert.equal(f.job.folder, 'Overleaf/New')
  assert.equal(f.job.folderId, f.source.id)
  assert.equal(f.job.folderOperation, undefined)
  assert.equal(f.writes.length, 1)
})

for (const action of ['overwrite-folder', 'rename-folder']) {
  test(`an interrupted ${action} does not reuse the destructive choice`, async () => {
    const f = folderFixture({ linked: true, occupied: true })
    await assert.rejects(f.run(), err => {
      f.job.folderResolution = { action, id: err.folderConflictId }
      return true
    })
    const method = action === 'overwrite-folder' ? 'remove' : 'moveFolder'
    const mutate = f.dav[method]
    f.dav[method] = async () => { throw new Error('lost response') }
    await assert.rejects(f.run(), /lost response/)
    assert.ok(f.job.folderOperation)
    f.dav[method] = mutate
    await assert.rejects(f.run(), { code: 'folder-rename-conflict' })
    assert.equal(f.job.folderOperation, undefined)
    assert.deepEqual(f.writes, [])
    assert.equal(f.folders.get('Overleaf/New'), f.target)
  })

  test(`a successful ${action} with a lost response is not repeated`, async () => {
    const f = folderFixture({ linked: true, occupied: true })
    await assert.rejects(f.run(), err => {
      f.job.folderResolution = { action, id: err.folderConflictId }
      return true
    })
    const method = action === 'overwrite-folder' ? 'remove' : 'moveFolder'
    const mutate = f.dav[method]
    f.dav[method] = async (...args) => {
      await mutate(...args)
      throw new Error('lost response')
    }
    await assert.rejects(f.run(), /lost response/)
    f.dav[method] = mutate
    await f.run()
    assert.equal(f.job.folder, 'Overleaf/New')
    assert.equal(f.job.folderOperation, undefined)
    assert.equal(f.writes.length, 2)
    assert.equal(f.folders.get('Overleaf/New'), f.source)
  })
}

test('a replacement destination after an interrupted deletion needs new confirmation', async () => {
  const f = folderFixture({ linked: true, occupied: true })
  await assert.rejects(f.run(), err => {
    f.job.folderResolution = { action: 'overwrite-folder', id: err.folderConflictId }
    return true
  })
  f.dav.remove = async () => {
    f.folders.set('Overleaf/New', { ...f.target, id: 'replacement' })
    throw new Error('lost response')
  }
  await assert.rejects(f.run(), /lost response/)
  f.dav.remove = () => assert.fail('replacement must not be deleted')
  await assert.rejects(f.run(), { code: 'folder-rename-conflict' })
  assert.equal(f.folders.get('Overleaf/New').id, 'replacement')
})


test('a replacement file with the same ETag must be downloaded', async () => {
  const f = fixture('original')
  const previous = await f.dav.stat(f.job.folder + '/' + f.path)
  const replacement = { ...previous, id: 'replacement', text: 'remote edit' }
  const listing = f.dav.listing
  const stat = f.dav.stat
  f.dav.listing = async () => (await listing()).set(f.path, replacement)
  f.dav.stat = name => name === f.job.folder + '/' + f.path ? replacement : stat(name)
  assert.equal((await f.pass()).state, 'ok')
  assert.deepEqual(f.writes, ['import'])
  assert.equal(f.entries[f.path].remote, blobHash('remote edit'))
  assert.equal(f.entries[f.path].remoteId, replacement.id)
})

test('matching remote IDs and ETags still reuse cached hashes', async () => {
  const f = fixture('original')
  f.dav.download = () => assert.fail('unchanged revision was downloaded')
  assert.equal((await f.pass()).state, 'ok')
  assert.deepEqual(f.writes, [])
})

test('legacy checkpoints with a matching ETag learn the remote ID without a GET', async () => {
  const f = fixture('original')
  delete f.entries[f.path].remoteId
  let reads = 0
  const download = f.dav.download
  f.dav.download = (...args) => { reads++; return download(...args) }
  assert.equal((await f.pass()).state, 'ok')
  assert.equal(reads, 0)
  assert.equal(f.entries[f.path].remoteId, 'nc')
  assert.equal((await f.pass()).state, 'ok')
  assert.equal(reads, 0)
})

test('an upload does not reuse a pre-write file ID for a new revision', async () => {
  const f = fixture('original')
  f.edit('changed')
  assert.equal((await f.pass()).state, 'ok')
  assert.equal(f.entries[f.path].remoteId, undefined)
  assert.equal(f.entries[f.path].remote, blobHash('changed'))
  assert.equal((await f.pass()).state, 'ok')
  assert.equal(f.entries[f.path].remoteId, 'nc')
  assert.deepEqual(f.writes, ['upload'])
})


test('overwrite refuses a separately linked descendant even through another mount', async () => {
  const f = folderFixture({ occupied: true, linkedIds: ['linked-child'] })
  await assert.rejects(f.run(), err => {
    f.job.folderResolution = { action: 'overwrite-folder', id: err.folderConflictId }
    return err.code === 'folder-exists'
  })
  const parent = { directory: true, id: 'subfolder', etag: '"sub"' }
  const child = { directory: true, id: 'linked-child', etag: '"child"' }
  const listing = f.dav.listing
  f.dav.listing = async path => {
    if (path === 'Overleaf/New') return new Map([['', f.target], ['sub', parent]])
    if (path === 'Overleaf/New/sub') return new Map([['', parent], ['chapter', child]])
    return listing(path)
  }
  await assert.rejects(f.run(), { code: 'folder-exists', folderConflictReason: 'linked' })
  assert.deepEqual(f.writes, [])
  assert.equal(f.job.folderOperation, undefined)
})

test('overwrite refuses when a descendant listing cannot be verified', async () => {
  const f = folderFixture({ occupied: true })
  await assert.rejects(f.run(), err => {
    f.job.folderResolution = { action: 'overwrite-folder', id: err.folderConflictId }
    return err.code === 'folder-exists'
  })
  const listing = f.dav.listing
  f.dav.listing = async path => path === 'Overleaf/New'
    ? new Map([['', f.target], ['sub', { directory: true, id: 'sub', etag: '"sub"' }]])
    : listing(path)
  await assert.rejects(f.run(), { code: 'changed' })
  assert.deepEqual(f.writes, [])
})


for (const linked of [false, true]) {
  for (const phase of ['listing', 'final stat']) {
    test(`overwrite inspection timeout during ${phase} (${linked ? 'linked' : 'initial'}) leaves destination untouched`, async (t) => {
      const f = folderFixture({ linked, occupied: true })
      const code = linked ? 'folder-rename-conflict' : 'folder-exists'
      await assert.rejects(f.run(), err => {
        f.job.folderResolution = { action: 'overwrite-folder', id: err.folderConflictId }
        return err.code === code
      })
      const controller = new AbortController()
      t.mock.method(AbortSignal, 'timeout', ms => {
        assert.equal(ms, 60_000)
        return controller.signal
      })
      const listing = f.dav.listing
      const stat = f.dav.stat
      const abort = signal => {
        assert.equal(signal, controller.signal)
        controller.abort(new DOMException('Timed out', 'TimeoutError'))
        signal.throwIfAborted()
      }
      f.dav.listing = async (path, depth, signal) => {
        if (phase === 'listing' && signal) abort(signal)
        return listing(path, depth)
      }
      f.dav.stat = async (path, signal) => {
        if (phase === 'final stat' && signal) abort(signal)
        return stat(path)
      }
      await assert.rejects(f.run(), err => {
        assert.equal(err.code, code)
        assert.equal(err.folderConflictReason, 'inspection-timeout')
        assert.equal(err.folderConflictId, undefined)
        return true
      })
      assert.deepEqual(f.writes, [])
      assert.equal(f.job.folderOperation, undefined)
      assert.equal(f.folders.get('Overleaf/New'), f.target)
    })
  }
}

test('overwrite inspection rejects a late response even before the abort timer fires', async (t) => {
  const f = folderFixture({ occupied: true })
  await assert.rejects(f.run(), err => {
    f.job.folderResolution = { action: 'overwrite-folder', id: err.folderConflictId }
    return err.code === 'folder-exists'
  })
  const controller = new AbortController()
  t.mock.method(AbortSignal, 'timeout', () => controller.signal)
  let now = 0
  t.mock.method(performance, 'now', () => now)
  const stat = f.dav.stat
  f.dav.stat = async (path, signal) => {
    if (signal) now = 60_000
    return stat(path)
  }
  await assert.rejects(f.run(), {
    code: 'folder-exists', folderConflictReason: 'inspection-timeout',
  })
  assert.deepEqual(f.writes, [])
  assert.equal(f.job.folderOperation, undefined)
})


for (const replacement of [false, true]) {
  test(`ambiguous target MOVE retains its checkpoint (${replacement ? 'replacement' : 'missing'} source)`, async () => {
    const f = folderFixture({ occupied: true })
    const checkpoint = {
      kind: 'move-target', from: 'Overleaf/New', to: 'Overleaf/New (old)',
      id: f.target.id, etag: f.target.etag,
    }
    f.job.folderOperation = checkpoint
    if (replacement) f.folders.set(checkpoint.from, { ...f.target, id: 'replacement' })
    else f.folders.delete(checkpoint.from)
    for (let attempt = 0; attempt < 2; attempt++) {
      await assert.rejects(f.run(), { code: 'review', path: checkpoint.from })
      assert.deepEqual(f.job.folderOperation, checkpoint)
      assert.deepEqual(f.writes, [])
    }
  })
}

test('an interrupted target MOVE with a verified destination can recover', async () => {
  const f = folderFixture({ occupied: true })
  const checkpoint = {
    kind: 'move-target', from: 'Overleaf/New', to: 'Overleaf/New (old)',
    id: f.target.id, etag: f.target.etag,
  }
  f.job.folderOperation = checkpoint
  f.folders.delete(checkpoint.from)
  f.folders.set(checkpoint.to, f.target)
  await f.run()
  assert.equal(f.job.folderOperation, undefined)
  assert.equal(f.folders.get(checkpoint.to), f.target)
  assert.deepEqual(f.writes, [['mkdir', checkpoint.from]])
})

test('locked PUT preserves its checkpoint, permits unrelated uploads and retries after unlock', async () => {
  const f = fixture('original')
  f.edit('changed')
  const upload = f.dav.upload
  f.dav.upload = async () => { throw new DavError(423, 'PUT') }
  const other = addSmallFile(f, { local: 'new', remote: null })
  const wrapped = f.dav.upload
  const result = await f.pass()
  assert.deepEqual(result, { state: 'locked', lockedPaths: [f.path], conflicts: [] })
  assert.deepEqual(f.writes, ['other-upload'])
  assert.equal(f.entries[f.path].local, blobHash('original'))
  assert.equal(f.entries[other].local, blobHash('new'))
  assert.equal(f.job.pending, undefined)
  assert.deepEqual(f.job.uncertainExports, [])
  f.dav.upload = (...args) => args[0].endsWith('/' + f.path) ? upload(...args) : wrapped(...args)
  assert.equal((await f.pass()).state, 'ok')
  assert.equal(f.entries[f.path].local, blobHash('changed'))
})

test('locked GET permits other transfers and defers automatic deletions', async () => {
  const f = fixture('original')
  f.put('remote edit')
  f.dav.download = async () => { throw new DavError(423, 'GET') }
  addSmallFile(f, { local: null, remote: 'old', base: 'old' })
  assert.deepEqual(await f.pass(), { state: 'locked', lockedPaths: [f.path], conflicts: [] })
  assert.deepEqual(f.writes, [])
  assert.equal(f.entries[f.path].local, blobHash('original'))
  assert.equal(f.job.pending, undefined)
})

test('locked DELETE clears only the rejected transfer marker and retains the checkpoint', async () => {
  const f = fixture('original')
  f.edit(null)
  f.dav.remove = async () => { throw new DavError(423, 'DELETE') }
  assert.deepEqual(await f.pass(), { state: 'locked', lockedPaths: [f.path], conflicts: [] })
  assert.equal(f.job.pending, undefined)
  assert.deepEqual(f.job.uncertainExports, [])
  assert.equal(f.entries[f.path].local, blobHash('original'))
  assert.deepEqual(f.writes, [])
})

test('locked conflict resolution retains the conflict and requires a fresh choice', async () => {
  const f = fixture('original')
  f.edit('local edit')
  f.put('remote edit')
  const { conflicts } = await f.pass()
  const upload = f.dav.upload
  f.dav.upload = async () => { throw new DavError(423, 'PUT') }
  const result = await f.pass({ conflicts, resolutions: [{ id: conflicts[0].id, source: 'overleaf' }] })
  assert.equal(result.state, 'conflict')
  assert.deepEqual(result.lockedPaths, [f.path])
  assert.deepEqual(result.conflicts, conflicts)
  assert.equal(f.job.pending, undefined)
  f.dav.upload = upload
  assert.equal((await f.pass({ conflicts: result.conflicts })).state, 'conflict')
  assert.deepEqual(f.writes, [])
})

test('locked GET during PUT verification leaves the pending marker and stops the pass', async () => {
  const f = fixture('original')
  f.edit('changed')
  f.dav.upload = async () => { throw new DavError(423, 'GET') }
  addSmallFile(f, { local: 'new', remote: null })
  await assert.rejects(f.pass(), { status: 423, method: 'GET' })
  assert.equal(f.job.pending, f.path)
  assert.deepEqual(f.job.uncertainExports, [f.path])
  assert.deepEqual(f.writes, [])
})

test('locked files and independent conflicts are reported separately', async () => {
  const f = fixture('original')
  f.put('remote edit')
  f.dav.download = async () => { throw new DavError(423, 'GET') }
  const other = addSmallFile(f, { local: 'local edit', remote: 'remote edit', base: 'original' })
  const result = await f.pass()
  assert.equal(result.state, 'conflict')
  assert.deepEqual(result.paths, [other])
  assert.deepEqual(result.lockedPaths, [f.path])
  assert.equal(result.conflicts[0].path, other)
})


test('overwrite refuses a descendant that is the current linked source through another mount', async () => {
  const f = folderFixture({ linked: true, occupied: true })
  await assert.rejects(f.run(), err => {
    f.job.folderResolution = { action: 'overwrite-folder', id: err.folderConflictId }
    return err.code === 'folder-rename-conflict'
  })
  const listing = f.dav.listing
  f.dav.listing = async path => path === 'Overleaf/New'
    ? new Map([['', f.target], ['shared-source', f.source]])
    : listing(path)
  await assert.rejects(f.run(), {
    code: 'folder-rename-conflict', folderConflictReason: 'source-contained',
  })
  assert.deepEqual(f.writes, [])
  assert.equal(f.job.folderOperation, undefined)
  assert.equal(f.folders.get('Overleaf/Old'), f.source)
  assert.equal(f.folders.get('Overleaf/New'), f.target)
})

for (const replacement of [null, { directory: true, id: 'replacement', etag: '"source"' }, { directory: true, id: 'source', etag: '"edited"' }]) {
  test(`source changed during overwrite inspection (${replacement?.id ?? 'missing'}, ${replacement?.etag ?? ''})`, async () => {
    const f = folderFixture({ linked: true, occupied: true })
    await assert.rejects(f.run(), err => {
      f.job.folderResolution = { action: 'overwrite-folder', id: err.folderConflictId }
      return err.code === 'folder-rename-conflict'
    })
    const listing = f.dav.listing
    f.dav.listing = async path => {
      if (path === 'Overleaf/New') {
        if (replacement) f.folders.set('Overleaf/Old', replacement)
        else f.folders.delete('Overleaf/Old')
      }
      return listing(path)
    }
    await assert.rejects(f.run(), { code: replacement?.id === 'source' ? 'changed' : 'folder-missing' })
    assert.deepEqual(f.writes, [])
    assert.equal(f.job.folderOperation, undefined)
    assert.equal(f.folders.get('Overleaf/New'), f.target)
  })
}

for (const action of ['overwrite-folder', 'rename-folder']) {
  test(`valid explicit ${action} skips automatic adoption comparison`, async () => {
    const f = folderFixture({ linked: true, occupied: true })
    let comparisons = 0
    const adopt = async () => { comparisons++; return false }
    await assert.rejects(f.run(adopt), err => {
      f.job.folderResolution = { action, id: err.folderConflictId }
      return err.code === 'folder-rename-conflict'
    })
    assert.equal(comparisons, 1)
    await f.run(() => assert.fail('confirmed operation must not compare contents'))
    assert.equal(f.job.folderId, f.source.id)
    assert.equal(f.folders.get('Overleaf/New'), f.source)
  })
}

test('oversized overwrite inspection reports a folder conflict and leaves the destination untouched', async () => {
  const f = folderFixture({ occupied: true })
  await assert.rejects(f.run(), err => {
    f.job.folderResolution = { action: 'overwrite-folder', id: err.folderConflictId }
    return err.code === 'folder-exists'
  })
  const file = { directory: false, id: 'file', etag: '"file"', size: 1 }
  f.dav.listing = async () => new Map([
    ['', f.target],
    ...Array.from({ length: 20_001 }, (_, i) => [`file${i}`, file]),
  ])
  await assert.rejects(f.run(), {
    code: 'folder-exists', folderConflictReason: 'inspection-limit',
  })
  assert.deepEqual(f.writes, [])
  assert.equal(f.job.folderOperation, undefined)
  assert.equal(f.folders.get('Overleaf/New'), f.target)
})


test('oversized WebDAV listing refuses confirmed overwrite without modifying the destination', async () => {
  const f = folderFixture({ occupied: true })
  await assert.rejects(f.run(), err => {
    f.job.folderResolution = { action: 'overwrite-folder', id: err.folderConflictId }
    return err.code === 'folder-exists'
  })
  f.dav.listing = async () => { throw new SyncError('listing-too-large') }
  await assert.rejects(f.run(), {
    code: 'folder-exists', folderConflictReason: 'inspection-limit',
  })
  assert.deepEqual(f.writes, [])
  assert.equal(f.job.folderOperation, undefined)
  assert.equal(f.folders.get('Overleaf/New'), f.target)
})

// Count calls at the WebDAV client boundary. In production each stat/listing
// is one PROPFIND and upload/download is one PUT/GET when the ETag is present.
function traceDAV(f) {
  const calls = []
  for (const [name, method] of Object.entries({
    stat: 'PROPFIND 0',
    listing: 'PROPFIND 1',
    download: 'GET',
    upload: 'PUT',
    remove: 'DELETE',
  })) {
    const operation = f.dav[name]
    f.dav[name] = (...args) => {
      calls.push(`${method} ${args[0]}`)
      return operation(...args)
    }
  }
  return calls
}

test('one changed Overleaf file needs one listing and one PUT, then no readback', async () => {
  const f = fixture('original')
  f.edit('changed')
  const calls = traceDAV(f)
  const folder = f.job.folder
  const checks = []
  const guard = async (force = true) => checks.push(force)
  const clean = { cleanVersion: 0, cleanEtag: '"root"', cleanMode: 'edit' }
  assert.equal((await f.pass(clean, 'edit', guard)).state, 'ok')
  assert.deepEqual(calls, [`PROPFIND 1 ${folder}`, `PUT ${folder}/${f.path}`])
  assert.equal(checks.filter(Boolean).length, 1)
  assert.equal(f.entries[f.path].remoteId, undefined)
  calls.length = 0
  const result = await f.pass()
  assert.equal(result.state, 'ok')
  assert.deepEqual(calls, [`PROPFIND 1 ${folder}`])
  assert.equal(f.entries[f.path].remoteId, 'nc')
  calls.length = 0
  assert.equal((await f.pass(result)).state, 'ok')
  assert.deepEqual(calls, [`PROPFIND 0 ${folder}`])
})

test('ten changed Overleaf files share one listing and require ten conditional PUTs', async () => {
  const f = fixture('original')
  f.edit('changed')
  const paths = [f.path]
  for (let i = 1; i < 10; i++) {
    const path = addSmallFile(f, { local: 'changed', remote: 'original', base: 'original' }, `file${i}.tex`)
    f.entries[path].etag = '"other"'
    paths.push(path)
  }
  const calls = traceDAV(f)
  const checks = []
  assert.equal((await f.pass({}, 'edit', async (force = true) => checks.push(force))).state, 'ok')
  assert.deepEqual(calls, [
    `PROPFIND 1 ${f.job.folder}`,
    ...paths.map(path => `PUT ${f.job.folder}/${path}`),
  ])
  assert.equal(checks.filter(Boolean).length, 10)
})

test('a changed remote file with a previously clean root needs two PROPFINDs and one GET', async () => {
  const f = fixture('original')
  f.put('changed')
  const calls = traceDAV(f)
  const checks = []
  const clean = { cleanVersion: 1, cleanEtag: '"previous-root"', cleanMode: 'edit' }
  assert.equal((await f.pass(clean, 'edit', async (force = true) => checks.push(force))).state, 'ok')
  assert.deepEqual(calls, [
    `PROPFIND 0 ${f.job.folder}`,
    `PROPFIND 1 ${f.job.folder}`,
    `GET ${f.job.folder}/${f.path}`,
  ])
  assert.equal(checks.filter(Boolean).length, 1)
  assert.deepEqual(f.writes, ['import'])
})

test('a nested project retains its final root verification', async () => {
  const f = fixture('original')
  const listing = f.dav.listing
  const directory = { directory: true, id: 'sub', etag: '"sub"' }
  f.dav.listing = async path => path === f.job.folder
    ? (await listing()).set('sub', directory)
    : new Map([['', directory]])
  const calls = traceDAV(f)
  assert.equal((await f.pass()).state, 'ok')
  assert.deepEqual(calls, [
    `PROPFIND 1 ${f.job.folder}`,
    `PROPFIND 1 ${f.job.folder}/sub`,
    `PROPFIND 0 ${f.job.folder}`,
  ])
})

test('a mapped child protects its files during a full pass while unrelated uploads proceed', async () => {
  const f = fixture('old')
  const sub = { directory: true, id: 'other-root', etag: '"sub"' }
  const note = { id: 'note', etag: '"note"', size: 4 }
  const path = 'shared/note.tex'
  const baseline = { path, local: blobHash('note'), remote: blobHash('note'), etag: note.etag, remoteId: note.id }
  f.entries[path] = baseline
  f.edit('new')
  const listing = f.dav.listing
  f.dav.listing = async name => name === f.job.folder + '/shared'
    ? new Map([['', sub], ['note.tex', note]])
    : (await listing()).set('shared', sub)
  let queries = 0
  f.store.linkedFolderIds = async ids => {
    queries++
    assert.deepEqual(ids, [sub.id])
    return new Set(ids)
  }
  const result = await f.pass()
  assert.equal(queries, 1)
  assert.equal(result.state, 'conflict')
  assert.deepEqual(result.paths, ['shared'])
  assert.deepEqual(result.conflicts, [])
  assert.deepEqual(f.writes, ['upload'])
  assert.deepEqual(f.entries[path], baseline)
})

test('ordinary file deletion retains the root and file-type checks', async () => {
  const f = fixture('original')
  f.edit(null)
  const calls = traceDAV(f)
  assert.equal((await f.pass()).state, 'ok')
  assert.deepEqual(calls, [
    `PROPFIND 1 ${f.job.folder}`,
    `PROPFIND 0 ${f.job.folder}`,
    `PROPFIND 0 ${f.job.folder}/${f.path}`,
    `DELETE ${f.job.folder}/${f.path}`,
  ])
})

for (const source of ['overleaf', 'nextcloud']) {
  test(`unchanged conflicts skip downloads except for a confirmed ${source} import`, async () => {
    const f = fixture('original')
    f.edit('local edit')
    f.put('remote edit')
    const { conflicts } = await f.pass()
    const calls = traceDAV(f)
    assert.deepEqual((await f.pass({ conflicts })).conflicts, conflicts)
    assert.deepEqual(calls, [`PROPFIND 1 ${f.job.folder}`])
    calls.length = 0
    const resolutions = [{ id: conflicts[0].id, source }]
    assert.equal((await f.pass({ conflicts, resolutions })).state, 'ok')
    assert.deepEqual(calls, [
      `PROPFIND 1 ${f.job.folder}`,
      `${source === 'overleaf' ? 'PUT' : 'GET'} ${f.job.folder}/${f.path}`,
    ])
    assert.deepEqual(f.writes, [source === 'overleaf' ? 'upload' : 'import'])
  })
}

test('a new remote ETag invalidates a previously observed conflict and its choice', async () => {
  const f = fixture('original')
  f.edit('local edit')
  f.put('remote edit')
  const { conflicts } = await f.pass()
  f.put('another remote edit')
  const calls = traceDAV(f)
  const result = await f.pass({
    conflicts,
    resolutions: [{ id: conflicts[0].id, source: 'overleaf' }],
  })
  assert.equal(result.state, 'conflict')
  assert.notEqual(result.conflicts[0].id, conflicts[0].id)
  assert.deepEqual(calls, [
    `PROPFIND 1 ${f.job.folder}`,
    `GET ${f.job.folder}/${f.path}`,
  ])
  assert.deepEqual(f.writes, [])
})

test('a committed checkpoint can clear an otherwise unchanged stale conflict', async () => {
  const f = fixture('original')
  f.edit('local edit')
  f.put('remote edit')
  const { conflicts } = await f.pass()
  // The checkpoint may have been committed immediately before a worker exit.
  const remote = await f.dav.stat(f.job.folder + '/' + f.path)
  f.entries[f.path] = {
    path: f.path, local: blobHash('local edit'), remote: blobHash('remote edit'),
    etag: remote.etag, remoteId: remote.id,
  }
  const calls = traceDAV(f)
  assert.equal((await f.pass({ conflicts })).state, 'ok')
  assert.deepEqual(calls, [`PROPFIND 1 ${f.job.folder}`])
  assert.deepEqual(f.writes, [])
})

test('a changed ETag after PUT still downloads the file', async () => {
  const f = fixture('original')
  f.edit('changed')
  assert.equal((await f.pass()).state, 'ok')
  f.put('new remote edit')
  const calls = traceDAV(f)
  assert.equal((await f.pass()).state, 'ok')
  assert.deepEqual(calls, [`PROPFIND 1 ${f.job.folder}`, `GET ${f.job.folder}/${f.path}`])
  assert.deepEqual(f.writes, ['upload', 'import'])
})

test('credential replacement during GET stops an import at the full guard', async () => {
  const f = fixture('original')
  f.put('changed')
  let replaced = false
  const download = f.dav.download
  f.dav.download = async (...args) => {
    const bytes = await download(...args)
    replaced = true
    return bytes
  }
  await assert.rejects(f.pass({}, 'edit', async (force = true) => {
    if (force && replaced) throw new SyncError('changed')
  }), { code: 'changed' })
  assert.equal(f.job.pending, undefined)
  assert.deepEqual(f.writes, [])
})
