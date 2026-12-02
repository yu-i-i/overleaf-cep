import { headersFor, request } from '@overleaf/nextcloud-sync/http'
import {
  isAllowedServer,
  readBytes,
  safeSegment,
  serverUrl,
} from '@overleaf/nextcloud-sync/protocol'

async function json(response) {
  return JSON.parse(
    (await readBytes(response.body, 256 * 1024)).toString('utf8')
  )
}

function flowUrl(server, value, action) {
  const url = new URL(value)
  const prefix = new URL(server).pathname.replace(/\/$/, '')
  const path = url.pathname.slice(prefix.length)
  const route =
    action === 'poll'
      ? /^\/(?:index\.php\/)?login\/v2\/poll\/?$/
      : /^\/(?:index\.php\/)?login\/v2\/flow\/[A-Za-z0-9_-]+\/?$/
  if (
    url.origin !== new URL(server).origin ||
    !url.pathname.startsWith(prefix + '/') ||
    url.username ||
    url.password ||
    url.search ||
    url.hash ||
    !route.test(path)
  ) {
    throw new Error('Unexpected Nextcloud login endpoint')
  }
  return url.href
}

export async function beginLogin(server) {
  const { login, poll } = await json(
    await request(server + '/index.php/login/v2', { method: 'POST' }, [200])
  )
  if (typeof poll?.token !== 'string' || !poll.token)
    throw new Error('Missing Nextcloud poll token')
  return {
    login: flowUrl(server, login, 'login'),
    endpoint: flowUrl(server, poll.endpoint, 'poll'),
    token: poll.token,
  }
}

export async function finishLogin(server, flow, config) {
  const response = await request(
    flowUrl(server, flow.endpoint, 'poll'),
    {
      method: 'POST',
      body: new URLSearchParams({ token: flow.token }),
    },
    [200, 404]
  )
  if (response.status === 404) {
    await response.body?.cancel()
    return null
  }
  const { server: grantedServer, loginName, appPassword } = await json(response)
  if (typeof grantedServer !== 'string')
    throw new Error('Invalid Nextcloud login response')
  const actualServer = serverUrl(grantedServer)
  if (
    !isAllowedServer(config, actualServer, server) ||
    typeof loginName !== 'string' ||
    !loginName ||
    loginName.includes(':') ||
    typeof appPassword !== 'string' ||
    !appPassword
  ) {
    throw new Error('Invalid Nextcloud login response')
  }
  return { server: actualServer, loginName, appPassword }
}

export async function accountId(server, credentials) {
  const info = await json(
    await request(
      server + '/ocs/v2.php/cloud/user?format=json',
      {
        headers: {
          ...headersFor(credentials),
          'OCS-APIRequest': 'true',
          Accept: 'application/json',
        },
      },
      [200]
    )
  )
  const uid = info?.ocs?.data?.id
  if (info?.ocs?.meta?.status !== 'ok' || !safeSegment(uid))
    throw new Error('Cannot identify Nextcloud user')
  return uid
}

export async function revoke(server, credentials) {
  const res = await request(
    server + '/ocs/v2.php/core/apppassword',
    {
      method: 'DELETE',
      headers: { ...headersFor(credentials), 'OCS-APIRequest': 'true' },
    },
    [200, 204, 401]
  )
  await res.body?.cancel()
}
