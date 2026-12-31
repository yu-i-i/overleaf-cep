import { render, screen, fireEvent, cleanup } from '@testing-library/react'
import sinon from 'sinon'
import { expect } from 'chai'
import * as layout from '@/shared/context/layout-context'
import * as settings from '@/features/ide-settings/context/project-settings-context'
import * as eventTracking from '@/infrastructure/event-tracking'
import LivePreviewToolbarToggle from '../../../frontend/js/components/live-preview-toolbar-toggle'

describe('<LivePreviewToolbarToggle/>', function () {
  const sandbox = sinon.createSandbox()
  const switchKey = 'texpresso_live_preview:project'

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
    render(<LivePreviewToolbarToggle />)
  }

  afterEach(function () {
    cleanup()
    sandbox.restore()
    window.localStorage.clear()
  })

  it('toggles, persists the setting and tracks it for XeLaTeX projects', function () {
    const sendMB = sandbox.stub(eventTracking, 'sendMB')
    setup('xelatex')
    const button = screen.getByRole('button', { name: 'Live preview' })
    expect(button.getAttribute('aria-pressed')).to.equal('false')
    expect((button as HTMLButtonElement).disabled).to.equal(false)

    fireEvent.click(button)
    expect(window.localStorage.getItem(switchKey)).to.equal('true')
    expect(
      screen
        .getByRole('button', { name: 'Live preview' })
        .getAttribute('aria-pressed')
    ).to.equal('true')
    sinon.assert.calledWith(sendMB, 'recompile-setting-changed', {
      setting: 'texpresso-live-preview',
      settingVal: true,
    })

    fireEvent.click(screen.getByRole('button', { name: 'Live preview' }))
    expect(window.localStorage.getItem(switchKey)).to.equal(null)
    sinon.assert.calledWith(sendMB, 'recompile-setting-changed', {
      setting: 'texpresso-live-preview',
      settingVal: false,
    })
  })

  it('is an icon-only toolbar button named by its aria-label', function () {
    setup('xelatex', true, true)
    const button = screen.getByRole('button', { name: 'Live preview' })
    expect(button.getAttribute('aria-label')).to.equal('Live preview')
    expect(button.getAttribute('aria-pressed')).to.equal('true')
    expect(button.classList.contains('pdf-toolbar-btn')).to.equal(true)
    expect(button.classList.contains('live-preview-toggle')).to.equal(true)
    expect(button.classList.contains('active')).to.equal(false)
    expect(button.querySelector('.material-symbols')?.textContent).to.equal(
      'bolt'
    )
    expect(button.textContent).to.equal('bolt')
  })

  it('renders the bolt icon when disabled too', function () {
    setup('pdflatex')
    const button = screen.getByRole('button', { name: 'Live preview' })
    expect(button.querySelector('.material-symbols')?.textContent).to.equal(
      'bolt'
    )
  })

  it('is disabled and explains why for other compilers', async function () {
    setup('pdflatex', true, true)
    const button = screen.getByRole('button', {
      name: 'Live preview',
    }) as HTMLButtonElement
    expect(button.disabled).to.equal(true)
    expect(button.getAttribute('aria-pressed')).to.equal('false')

    // the focusable wrapper carries the tooltip
    const wrapper = button.parentElement as HTMLElement
    expect(wrapper.getAttribute('tabindex')).to.equal('0')
    fireEvent.focus(wrapper)
    const tooltip = await screen.findByRole('tooltip')
    expect(tooltip.textContent).to.contain('XeLaTeX is required')

    fireEvent.click(button)
    expect(window.localStorage.getItem(switchKey)).to.equal('true')
  })

  it('describes the feature in a tooltip when available', async function () {
    setup('xelatex')
    const button = screen.getByRole('button', { name: 'Live preview' })
    fireEvent.focus(button)
    const tooltip = await screen.findByRole('tooltip')
    expect(tooltip.textContent).to.equal('Typeset as you type with TeXpresso')
  })

  it('renders nothing when the feature is disabled', function () {
    setup('xelatex', false)
    expect(screen.queryByText('Live preview')).to.equal(null)
  })

  it('renders nothing when the feature flag is missing', function () {
    setup('xelatex', null)
    expect(screen.queryByText('Live preview')).to.equal(null)
  })

  it('renders nothing in the detached PDF window', function () {
    setup('xelatex', true, true, 'detached')
    expect(screen.queryByText('Live preview')).to.equal(null)
  })
})
