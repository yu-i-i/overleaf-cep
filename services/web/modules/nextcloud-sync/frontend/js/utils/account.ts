export type Account = {
  linked: boolean
  needsAuth: boolean
  serverUnavailable: boolean
  servers: string[]
  serverNames?: Record<string, string>
  server?: string
  uid?: string
}
