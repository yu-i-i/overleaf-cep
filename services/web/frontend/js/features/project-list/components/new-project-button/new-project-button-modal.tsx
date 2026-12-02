import BlankProjectModal from './blank-project-modal'
import ExampleProjectModal from './example-project-modal'
import importOverleafModules from '../../../../../macros/import-overleaf-module.macro'
import { JSXElementConstructor, lazy, Suspense, useCallback } from 'react'
import { Nullable } from '../../../../../../types/utils'
import { FullSizeLoadingSpinner } from '@/shared/components/loading-spinner'
import { useLocation } from '@/shared/hooks/use-location'
import { Tag } from '../../../../../../app/src/Features/Tags/types'

const UploadProjectModal = lazy(() => import('./upload-project-modal'))
const UploadProjectsModal = lazy(() => import('./upload-projects-modal'))
const ImportDocumentModal = lazy(() => import('./import-document-modal'))

export type NewProjectButtonModalVariant =
  | 'blank_project'
  | 'example_project'
  | 'upload_project'
  | 'upload_projects'
  | 'import_from_github'
  | 'import_from_gitlab'
  | 'import_from_gitea'
  | 'import_from_nextcloud'
  | 'import_docx'
  | 'import_markdown'

type NewProjectButtonModalProps = {
  modal: Nullable<NewProjectButtonModalVariant>
  onHide: () => void
  initialTags?: Tag[]
}

function NewProjectButtonModal({
  modal,
  onHide,
  initialTags,
}: NewProjectButtonModalProps) {
  const [importProjectFromGithubModalWrapper] = importOverleafModules(
    'importProjectFromGithubModalWrapper'
  )
  const ImportProjectFromGithubModalWrapper: JSXElementConstructor<{
    onHide: () => void
  }> = importProjectFromGithubModalWrapper?.import.default

  const [importProjectFromGitLabModalWrapper] = importOverleafModules(
    'importProjectFromGitLabModalWrapper'
  )
  const ImportProjectFromGitLabModalWrapper: JSXElementConstructor<{
    onHide: () => void
  }> = importProjectFromGitLabModalWrapper?.import.default

  const [importProjectFromGiteaModalWrapper] = importOverleafModules(
    'importProjectFromGiteaModalWrapper'
  )
  const ImportProjectFromGiteaModalWrapper: JSXElementConstructor<{
    onHide: () => void
  }> = importProjectFromGiteaModalWrapper?.import.default

  const [importProjectFromNextcloudModalWrapper] = importOverleafModules(
    'importProjectFromNextcloudModalWrapper'
  )
  const ImportProjectFromNextcloudModalWrapper: JSXElementConstructor<{
    onHide: () => void
  }> = importProjectFromNextcloudModalWrapper?.import.default

  const location = useLocation()

  const openProject = useCallback(
    (projectId: string, convertedFrom?: string) => {
      const url = convertedFrom
        ? `/project/${projectId}?converted-from=${convertedFrom}`
        : `/project/${projectId}`

      location.assign(url)
    },
    [location]
  )

  const hideAndRefresh = useCallback(() => {
    onHide()
    location.reload()
  }, [onHide, location])

  switch (modal) {
    case 'blank_project':
      return <BlankProjectModal onHide={onHide} initialTags={initialTags} />
    case 'example_project':
      return <ExampleProjectModal onHide={onHide} initialTags={initialTags} />
    case 'upload_project':
      return (
        <Suspense fallback={<FullSizeLoadingSpinner delay={500} />}>
          <UploadProjectModal onHide={onHide} openProject={openProject} />
        </Suspense>
      )
    case 'upload_projects':
      return (
        <Suspense fallback={<FullSizeLoadingSpinner delay={500} />}>
          <UploadProjectsModal onHide={onHide} hideAndRefresh={hideAndRefresh} />
        </Suspense>
      )
    case 'import_docx':
      return (
        <Suspense fallback={<FullSizeLoadingSpinner delay={500} />}>
          <ImportDocumentModal
            type="docx"
            onHide={onHide}
            openProject={openProject}
          />
        </Suspense>
      )
    case 'import_markdown':
      return (
        <Suspense fallback={<FullSizeLoadingSpinner delay={500} />}>
          <ImportDocumentModal
            type="markdown"
            onHide={onHide}
            openProject={openProject}
          />
        </Suspense>
      )
    case 'import_from_github':
      return <ImportProjectFromGithubModalWrapper onHide={onHide} />
    case 'import_from_gitlab':
      return <ImportProjectFromGitLabModalWrapper onHide={onHide} />
    case 'import_from_gitea':
      return <ImportProjectFromGiteaModalWrapper onHide={onHide} />
    case 'import_from_nextcloud':
      return <ImportProjectFromNextcloudModalWrapper onHide={onHide} />
    default:
      return null
  }
}

export default NewProjectButtonModal
