import { useMemo, useEffect, useState } from 'react'
import { useTranslation } from 'react-i18next'
import ProjectsActionModal from './projects-action-modal'
import ProjectsList from './projects-list'
import SelectOwnerForm from '../select-owner-form'
import { UserRef } from '../../../../../types/project/api'
import OLForm from '@/shared/components/ol/ol-form'
import OLFormGroup from '@/shared/components/ol/ol-form-group'
import OLFormCheckbox from '@/shared/components/ol/ol-form-checkbox'

type TransferProjectModalProps = Pick<
  React.ComponentProps<typeof ProjectsActionModal>,
  'projects' | 'actionHandler' | 'showModal' | 'handleCloseModal'
>

function TransferProjectModal({
  projects,
  actionHandler,
  showModal,
  handleCloseModal,
}: TransferProjectModalProps) {
  const { t } = useTranslation()
  const [projectsToDisplay, setProjectsToDisplay] = useState<typeof projects>(
    []
  )
  const sourceProjects = projectsToDisplay.length ? projectsToDisplay : projects
  const excludeIds = useMemo(
    () => [...new Set(sourceProjects.flatMap(project => project.owner ? [project.owner] : []))],
    [sourceProjects]
  )
  const preferredUsers = useMemo(() => {
    const collaborators = new Map<string, UserRef>()
    for (const project of sourceProjects) {
      for (const user of project.collaborators) {
        collaborators.set(user.id, user)
      }
    }
    return [...collaborators.values()]
  }, [sourceProjects])

  const [newOwner, setNewOwner] = useState<UserRef | null>(null)
  const [sendEmails, setSendEmails] = useState(false)

  const options = useMemo(() => {
    if (!newOwner) return null

    return {
      user_id: newOwner.id,
      skipEmails: !sendEmails,
    }
  }, [newOwner, sendEmails])

  useEffect(() => {
    if (showModal) {
      setNewOwner(null)
      setSendEmails(false)
    }
  }, [showModal])

  useEffect(() => {
    if (showModal) {
      setProjectsToDisplay(displayProjects => {
        return displayProjects.length ? displayProjects : projects
      })
    } else {
      setProjectsToDisplay([])
    }
  }, [showModal, projects])

  const handleCheckboxChange = (e: React.ChangeEvent<HTMLInputElement>) => {
    setSendEmails(e.currentTarget.checked)
  }

  return (
    <ProjectsActionModal
      action="transfer"
      actionHandler={actionHandler}
      title={t('change_project_owner')}
      showModal={showModal}
      handleCloseModal={handleCloseModal}
      projects={projects}
      options={options}
      actionIsDisabled={!newOwner}
    >
      <p>{t('ownership_of_projects_will_be_transferred')}</p>
      <ProjectsList projects={projects} projectsToDisplay={projectsToDisplay} />
      <OLForm id="ownership-form">
        <OLFormGroup>
          <SelectOwnerForm
            excludeIds={excludeIds}
            preferredUsers={preferredUsers}
            value={newOwner}
            onChange={setNewOwner}
          />
        </OLFormGroup>

        <OLFormGroup controlId="send_notification_emails_checkbox">
          <OLFormCheckbox
            autoComplete="off"
            onChange={handleCheckboxChange}
            name="sendEmails"
            label={t('send_notification_emails_to_users')}
            checked={sendEmails}
          />
        </OLFormGroup>
      </OLForm>
    </ProjectsActionModal>
  )
}

export default TransferProjectModal
