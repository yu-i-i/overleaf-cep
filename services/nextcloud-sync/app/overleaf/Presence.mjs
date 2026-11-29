import Settings from '@overleaf/settings'
import { signalWithTimeout } from '@overleaf/nextcloud-sync/http'
import { fetchJson } from '@overleaf/fetch-utils'

export async function countConnectedClients(projectId, signal) {
  const url = new URL(
    `/project/${projectId}/count-connected-clients`,
    Settings.apis.realTime.url
  )
  const { nConnectedClients } = await fetchJson(url, {
    signal: signalWithTimeout(signal, 10_000),
  })
  return nConnectedClients
}
