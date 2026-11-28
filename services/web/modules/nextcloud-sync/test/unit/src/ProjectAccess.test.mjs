import { beforeEach, expect, it, vi } from 'vitest'
import mongodb from 'mongodb-legacy'
import PublicAccessLevels from '../../../../../app/src/Features/Authorization/PublicAccessLevels.mjs'

const { getProject, isArchivedOrTrashed } = vi.hoisted(() => ({
  getProject: vi.fn(),
  isArchivedOrTrashed: vi.fn(),
}))

vi.mock('../../../../../app/src/Features/Project/ProjectGetter.mjs', () => ({
  default: { promises: { getProject } },
}))
vi.mock('../../../../../app/src/Features/Project/ProjectHelper.mjs', () => ({
  default: { isArchivedOrTrashed },
}))

import { access } from '../../../app/src/ProjectAccess.mjs'

const { ObjectId } = mongodb
const owner = new ObjectId()
const user = new ObjectId()
const projectId = new ObjectId()
const project = {
  owner_ref: owner,
  name: 'Paper',
  publicAccesLevel: PublicAccessLevels.TOKEN_BASED,
}

beforeEach(() => {
  isArchivedOrTrashed.mockReturnValue(false)
})

it.each([
  ['editor', { collaberator_refs: [user] }, 'edit'],
  ['reviewer', { reviewer_refs: [user] }, 'edit'],
  ['viewer', { readOnly_refs: [user] }, 'export'],
  [
    'pending reviewer',
    { readOnly_refs: [user], pendingReviewer_refs: [user] },
    'export',
  ],
  [
    'pending editor',
    { readOnly_refs: [user], pendingEditor_refs: [user] },
    'export',
  ],
  [
    'viewer with a write sharing link',
    { readOnly_refs: [user], tokenAccessReadAndWrite_refs: [user] },
    'export',
  ],
  ['write sharing link only', { tokenAccessReadAndWrite_refs: [user] }, null],
  ['non-member', {}, null],
])('returns the correct sync mode for a %s', async (_role, fields, mode) => {
  getProject.mockResolvedValue({ ...project, ...fields })
  expect(await access(user, projectId)).toEqual(
    mode ? { name: project.name, mode } : null
  )
})

it('allows the owner to synchronize in both directions', async () => {
  getProject.mockResolvedValue(project)
  expect(await access(owner, projectId)).toEqual({
    name: project.name,
    mode: 'edit',
  })
})

it('does not allow synchronization for a reviewer of an archived or trashed project', async () => {
  getProject.mockResolvedValue({ ...project, reviewer_refs: [user] })
  isArchivedOrTrashed.mockReturnValue(true)
  expect(await access(user, projectId)).toBeNull()
})
