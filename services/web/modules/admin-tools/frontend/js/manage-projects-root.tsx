import useWaitForI18n from '@/shared/hooks/use-wait-for-i18n'
import withErrorBoundary from '@/infrastructure/error-boundary'
import { GenericErrorBoundaryFallback } from '@/shared/components/generic-error-boundary-fallback'
import { SplitTestProvider } from '@/shared/context/split-test-context'
import { UserSettingsProvider } from '@/shared/context/user-settings-context'
import { ProjectListProvider } from './project-list/context/project-list-context'
import ProjectListRoot from './project-list/components/project-list-root'

function ManageProjectsRoot() {
  const { isReady } = useWaitForI18n()

  if (!isReady) return null

  return (
    <ProjectListProvider projectsOwnerId={null}>
      <SplitTestProvider>
        <UserSettingsProvider>
          <ProjectListRoot />
        </UserSettingsProvider>
      </SplitTestProvider>
    </ProjectListProvider>
  )
}

export default withErrorBoundary(ManageProjectsRoot, () => (
  <GenericErrorBoundaryFallback />
))

