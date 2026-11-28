import Settings from '@overleaf/settings'
import { fetchJson } from '@overleaf/fetch-utils'

export async function countConnectedClients(projectId) {
  const url = new URL(
    `/project/${projectId}/count-connected-clients`,
    Settings.apis.realTime.url
  )
  const { nConnectedClients } = await fetchJson(url, {
    signal: AbortSignal.timeout(10_000),
  })
  return nConnectedClients
}
