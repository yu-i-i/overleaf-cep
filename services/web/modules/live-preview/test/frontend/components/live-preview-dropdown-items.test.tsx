import { render, screen, fireEvent, cleanup } from '@testing-library/react'
import sinon from 'sinon'
import { expect } from 'chai'
import * as layout from '@/shared/context/layout-context'
import * as settings from '@/features/ide-settings/context/project-settings-context'
import LivePreviewDropdownItems from '../../../frontend/js/components/live-preview-dropdown-items'
import {
  OLDropdown,
  OLDropdownMenu,
} from '@/shared/components/ol/ol-dropdown-menu'

describe('<LivePreviewDropdownItems/>', function () {
  const sandbox = sinon.createSandbox()
  const switchKey = 'texpresso_live_preview:project'
  const followKey = 'texpresso_follow_cursor:project'

  function setup(
    compiler: string,
    featureEnabled: boolean | null = true,
    liveOn = false,
    detachRole: string | null = null
  ) {
    window.localStorage.clear()
    if (liveOn) window.localStorage.setItem(switchKey, 'true')
    window.metaAttributesCache.set('ol-project_id', 'project')
    if (featureEnabled === null) {
      window.metaAttributesCache.delete('ol-livePreviewEnabled')
    } else {
      window.metaAttributesCache.set('ol-livePreviewEnabled', featureEnabled)
    }
    sandbox.stub(layout, 'useLayoutContext').returns({ detachRole } as any)
    sandbox
      .stub(settings, 'useProjectSettingsContext')
      .returns({ compiler } as any)
    render(
      <OLDropdown show>
        <OLDropdownMenu>
          <LivePreviewDropdownItems />
        </OLDropdownMenu>
      </OLDropdown>
    )
  }

  afterEach(function () {
    cleanup()
    sandbox.restore()
    window.localStorage.clear()
  })

  it('toggles and persists the setting for XeLaTeX projects', function () {
    setup('xelatex')
    const item = screen.getByRole('menuitem', {
      name: 'Live preview (TeXpresso)',
    })
    expect(item.getAttribute('aria-disabled')).to.not.equal('true')
    fireEvent.click(item)
    expect(window.localStorage.getItem(switchKey)).to.equal('true')
    fireEvent.click(
      screen.getByRole('menuitem', { name: 'Live preview (TeXpresso)' })
    )
    expect(window.localStorage.getItem(switchKey)).to.equal(null)
  })

  it('is disabled with an explanation for other compilers', function () {
    setup('pdflatex')
    const item = screen.getByRole('menuitem', {
      name: /Live preview \(TeXpresso\)/,
    })
    expect(item.getAttribute('aria-disabled')).to.equal('true')
    screen.getByText('Requires XeLaTeX')
  })

  it('renders nothing when the feature is disabled', function () {
    setup('xelatex', false)
    expect(screen.queryByText('Live preview (TeXpresso)')).to.equal(null)
  })

  it('renders nothing when the feature flag is missing', function () {
    setup('xelatex', null)
    expect(screen.queryByText('Live preview (TeXpresso)')).to.equal(null)
  })

  it('renders nothing in the detached PDF window', function () {
    setup('xelatex', true, true, 'detached')
    expect(screen.queryByText('Live preview (TeXpresso)')).to.equal(null)
  })

  it('offers "Follow cursor" and "Restart preview" only while the preview is on', function () {
    setup('xelatex')
    expect(screen.queryByRole('menuitem', { name: 'Follow cursor' })).to.equal(
      null
    )
    expect(
      screen.queryByRole('menuitem', { name: 'Restart preview' })
    ).to.equal(null)
  })

  it('toggles "Follow cursor" (default on)', function () {
    setup('xelatex', true, true)
    const follow = screen.getByRole('menuitem', { name: 'Follow cursor' })
    expect(follow.textContent).to.contain('check')
    fireEvent.click(follow)
    expect(window.localStorage.getItem(followKey)).to.equal('false')
    fireEvent.click(screen.getByRole('menuitem', { name: 'Follow cursor' }))
    expect(window.localStorage.getItem(followKey)).to.equal(null)
  })

  it('"Restart preview" restarts the live preview', async function () {
    const { useLivePreviewRestartListener } =
      await import('../../../frontend/js/hooks/use-live-preview-switch')
    setup('xelatex', true, true)
    const restarted = sinon.stub()
    function Listener() {
      useLivePreviewRestartListener(restarted)
      return null
    }
    render(<Listener />)
    fireEvent.click(screen.getByRole('menuitem', { name: 'Restart preview' }))
    expect(restarted.callCount).to.equal(1)
  })
})
