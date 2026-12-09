import { UserRef } from '../../../../types/project/api'
export function getUserName(user?: UserRef) {

  if (!user) return '[N/A]'

  const name = [user.firstName, user.lastName].filter(Boolean).join(' ').trim()
  return name || user.email || '[Noname]'
}
