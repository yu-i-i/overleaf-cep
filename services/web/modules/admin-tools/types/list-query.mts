export const sortOrders = ['asc', 'desc'] as const

export const userAuthMethods = ['local', 'ldap', 'saml', 'oidc'] as const

export const userFilters = [
  'all',
  'admin',
  'suspended',
  'inactive',
  ...userAuthMethods,
  'deleted',
] as const

export const userSortFields = [
  'name',
  'email',
  'lastActive',
  'lastLoggedIn',
  'signUpDate',
  'deletedAt',
] as const

export const projectFilters = ['owned', 'trashed', 'deleted', 'inactive'] as const

export const projectSortFields = ['lastUpdated', 'title', 'deletedAt', 'owner'] as const
