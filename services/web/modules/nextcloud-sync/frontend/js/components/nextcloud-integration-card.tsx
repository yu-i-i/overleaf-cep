import { useState } from 'react'
import { useTranslation } from 'react-i18next'
import IntegrationCard from '@/features/integrations-panel/integration-card'
import { useProjectContext } from '@/shared/context/project-context'
import NextcloudLogo from './svgs/nextcloud-logo'
import ProjectSyncModal from './project-sync-modal'
import useProjectSyncStatus from '../hooks/use-project-sync-status'
import { statusBadgeMessage, statusColor } from '../utils/project-sync-status'
import '../../stylesheets/nextcloud-dropdown.css'
import '../../stylesheets/nextcloud-integration-card.css'

export default function NextcloudIntegrationCard() {
  const { t } = useTranslation()
  const { projectId } = useProjectContext()
  const url = '/project/' + projectId + '/nextcloud'
  const [open, setOpen] = useState(false)
  const [selectedServer, setSelectedServer] = useState('')
  const syncStatus = useProjectSyncStatus(url)
  const { status, readError, refreshStatus } = syncStatus
  const server =
    status?.server ||
    (status?.servers?.includes(selectedServer)
      ? selectedServer
      : status?.servers?.[0])
  const color = statusColor(status, readError)
  return (
    <>
      <div className="nextcloud-integration-card">
        <IntegrationCard
          title="Nextcloud"
          description={
            server
              ? t('nextcloud_card', {
                  server: status?.serverNames?.[server] || server,
                })
              : t('nextcloud_sync_title')
          }
          icon={
            <span className="nextcloud-integration-icon">
              <NextcloudLogo size={32} />
              {color && status && (
                <>
                  <span
                    aria-hidden="true"
                    className={`nextcloud-integration-badge nextcloud-integration-badge-${color}`}
                  />
                  <span className="visually-hidden">
                    {t(statusBadgeMessage(status, color, readError))}
                  </span>
                </>
              )}
            </span>
          }
          showPaywallBadge={false}
          onClick={() => {
            refreshStatus()
            setOpen(true)
          }}
        />
      </div>
      {open && (
        <ProjectSyncModal
          hide={() => setOpen(false)}
          url={url}
          syncStatus={syncStatus}
          server={server}
          setSelectedServer={setSelectedServer}
        />
      )}
    </>
  )
}
