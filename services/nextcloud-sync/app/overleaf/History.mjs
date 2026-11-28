import Settings from '@overleaf/settings'
import { blobHash } from '../BlobHash.mjs'
import { readBytes, SyncError } from '@overleaf/nextcloud-sync/protocol'

export async function readFileVersion(
  projectId,
  path,
  version,
  hash,
  maxBytes
) {
  const base = Settings.apis.project_history.url.replace(/\/$/, '')
  const url = `${base}/project/${projectId}/version/${version}/${encodeURIComponent(path)}`
  const res = await fetch(url, {
    redirect: 'error',
    signal: AbortSignal.timeout(60_000),
  })
  if (!res.ok) {
    await res.body?.cancel()
    throw new Error('History returned HTTP ' + res.status)
  }
  const bytes = await readBytes(res.body, maxBytes)
  if (blobHash(bytes) !== hash) throw new SyncError('changed', path)
  return bytes
}
