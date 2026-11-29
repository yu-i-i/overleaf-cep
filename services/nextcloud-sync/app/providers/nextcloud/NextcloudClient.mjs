import { parseStringPromise } from 'xml2js'
import { readBytes, safeSegment, SyncError } from '@overleaf/nextcloud-sync/protocol'
import { headersFor, request } from '@overleaf/nextcloud-sync/http'

const DAV = 'DAV:'
const OC = 'http://owncloud.org/ns'
const PROPERTIES =
  '<d:propfind xmlns:d="DAV:" xmlns:oc="http://owncloud.org/ns">' +
  '<d:prop><d:resourcetype/><d:getetag/><d:getcontentlength/><oc:fileid/></d:prop></d:propfind>'

function children(node, name, namespace = DAV) {
  return Object.values(node || {})
    .flat()
    .filter(
      (child) => child?.$ns?.uri === namespace && child.$ns.local === name
    )
}

function single(node, name, namespace) {
  const matches = children(node, name, namespace)
  if (matches.length !== 1) throw new SyncError('listing')
  return matches[0]
}

function statusCode(node) {
  const status = single(node, 'status')._
  if (!/^HTTP\/\d(?:\.\d)? \d{3}(?: |$)/.test(status))
    throw new SyncError('listing')
  return Number(status.split(' ')[1])
}

function segments(pathname) {
  const parts = pathname
    .replace(/\/$/, '')
    .split('/')
    .slice(1)
    .map(decodeURIComponent)
  if (!parts.every(safeSegment)) throw new SyncError('listing')
  return parts
}

function strongEtag(value) {
  return (
    typeof value === 'string' && /^"[\x21\x23-\x7e\x80-\xff]+"$/.test(value)
  )
}

export async function parseListing(xml, requestUrl, depth) {
  if (/<!\s*(?:DOCTYPE|ENTITY)\b/i.test(xml)) throw new SyncError('listing')
  const root = Object.values(
    await parseStringPromise(xml, { xmlns: true, strict: true })
  )[0]
  if (root?.$ns?.uri !== DAV || root.$ns.local !== 'multistatus')
    throw new SyncError('listing')
  const parent = segments(requestUrl.pathname)
  const entries = new Map()
  for (const item of children(root, 'response')) {
    const rawHref = single(item, 'href')._
    if (typeof rawHref !== 'string' || !rawHref.trim())
      throw new SyncError('listing')
    const href = new URL(rawHref, requestUrl)
    const parts = segments(href.pathname)
    if (
      href.origin !== requestUrl.origin ||
      href.username ||
      href.password ||
      href.search ||
      href.hash ||
      !parent.every((part, index) => part === parts[index]) ||
      parts.length < parent.length ||
      parts.length > parent.length + depth
    )
      throw new SyncError('listing')
    const name = parts[parent.length] || ''
    if (entries.has(name) || children(item, 'status').length)
      throw new SyncError('listing')
    const properties = children(item, 'propstat')
      .filter((group) => statusCode(group) === 200)
      .map((group) => single(group, 'prop'))
    const prop = (key, ns) => {
      const found = properties.flatMap((group) => children(group, key, ns))
      if (found.length !== 1) throw new SyncError('listing')
      return found[0]
    }
    const type = prop('resourcetype')
    const directory = children(type, 'collection').length === 1
    // An unfamiliar resource type must never become a file deletion.
    if (
      !directory &&
      Object.keys(type).some((key) => !['$', '$ns', '_'].includes(key))
    )
      throw new SyncError('listing')
    const id = prop('fileid', OC)._
    const etag = prop('getetag')._
    const length = directory ? '0' : prop('getcontentlength')._
    if (
      !id ||
      !strongEtag(etag) ||
      !/^\d+$/.test(length) ||
      !Number.isSafeInteger(Number(length))
    ) {
      throw new SyncError('listing')
    }
    entries.set(name, { directory, id, etag, size: Number(length) })
  }
  if (!entries.has('')) throw new SyncError('listing')
  return entries
}

export class NextcloudClient {
  constructor(server, uid, credentials, maxBytes, signal) {
    if (!safeSegment(uid)) throw new Error('Invalid DAV user ID')
    this.base = server + '/remote.php/dav/files/' + encodeURIComponent(uid)
    this.auth = headersFor(credentials)
    this.maxBytes = maxBytes
    this.signal = signal
  }

  url(path) {
    if (path === '') return new URL(this.base + '/')
    const parts = path.split('/')
    if (!parts.every(safeSegment)) throw new SyncError('invalid-path', path)
    return new URL(this.base + '/' + parts.map(encodeURIComponent).join('/'))
  }

  async listing(path, depth, signal) {
    const url = this.url(path)
    const response = await request(
      url,
      {
        method: 'PROPFIND',
        signal: this.signal && signal
          ? AbortSignal.any([this.signal, signal])
          : signal ?? this.signal,
        headers: {
          ...this.auth,
          Depth: String(depth),
          'Content-Type': 'application/xml',
        },
        body: PROPERTIES,
      },
      [207, 404]
    )
    if (response.status === 404) {
      await response.body?.cancel()
      return null
    }
    let bytes
    try {
      bytes = await readBytes(response.body, 16 * 1024 * 1024)
    } catch (err) {
      if (err instanceof SyncError && err.code === 'too-large')
        throw new SyncError('listing-too-large', path)
      throw err
    }
    return parseListing(bytes.toString('utf8'), url, depth)
  }

  async stat(path, signal) {
    return (await this.listing(path, 0, signal))?.get('') ?? null
  }

  async mkdir(path) {
    const res = await request(
      this.url(path),
      { method: 'MKCOL', headers: this.auth, signal: this.signal },
      [201, 405]
    )
    await res.body?.cancel()
    return res.status === 201
  }

  async moveFolder(from, to, expected) {
    // Nextcloud evaluates specific If-Match tags for files only. Check the collection
    // identity and tag here, forbid overwrites, then verify the destination ID in projectFolder.
    const source = await this.stat(from)
    if (
      !source?.directory ||
      source.id !== expected.id ||
      source.etag !== expected.etag
    ) {
      throw new SyncError('changed', from)
    }
    const res = await request(
      this.url(from),
      {
        method: 'MOVE',
        signal: this.signal,
        headers: {
          ...this.auth,
          Destination: this.url(to).href,
          Overwrite: 'F',
          'If-Match': '*',
        },
      },
      [201, 412]
    )
    await res.body?.cancel()
    return res.status === 201
  }

  async ensureFolder(path) {
    if (!(await this.mkdir(path)) && !(await this.stat(path))?.directory)
      throw new SyncError('folder', path)
  }

  async download(path, entry) {
    if (entry.size > this.maxBytes) throw new SyncError('too-large', path)
    const res = await request(
      this.url(path),
      {
        signal: this.signal,
        headers: {
          ...this.auth,
          'If-Match': entry.etag,
          'Accept-Encoding': 'identity',
        },
      },
      [200]
    )
    const bytes = await readBytes(res.body, this.maxBytes)
    if (bytes.length !== entry.size || res.headers.get('etag') !== entry.etag)
      throw new SyncError('changed', path)
    return bytes
  }

  async upload(path, etag, bytes) {
    const condition = etag ? { 'If-Match': etag } : { 'If-None-Match': '*' }
    const res = await request(
      this.url(path),
      {
        method: 'PUT',
        signal: this.signal,
        headers: {
          ...this.auth,
          ...condition,
          'Content-Type': 'application/octet-stream',
        },
        body: bytes,
      },
      [201, 204]
    )
    await res.body?.cancel()
    const written = res.headers.get('etag') || res.headers.get('oc-etag')
    if (strongEtag(written)) return written
    // Some proxies strip the PUT response ETag. Verify the bytes before acknowledging any newer revision.
    const current = await this.stat(path)
    if (
      !current ||
      current.directory ||
      !(await this.download(path, current)).equals(bytes)
    )
      throw new SyncError('changed', path)
    return current.etag
  }

  async remove(path, etag) {
    const res = await request(
      this.url(path),
      { method: 'DELETE', headers: { ...this.auth, 'If-Match': etag }, signal: this.signal },
      [204]
    )
    await res.body?.cancel()
  }
}
