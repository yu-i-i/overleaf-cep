import { render, screen, fireEvent, cleanup } from '@testing-library/react'
import { expect } from 'chai'
import sinon from 'sinon'
import LivePreviewErrorBoundary from '../../../frontend/js/components/live-preview-error-boundary'

describe('<LivePreviewErrorBoundary/>', function () {
  let shouldThrow: boolean
  let consoleError: sinon.SinonStub

  function Child() {
    if (shouldThrow) throw new Error('boom')
    return <div>live viewer</div>
  }

  beforeEach(function () {
    shouldThrow = true
    consoleError = sinon.stub(console, 'error')
  })

  afterEach(function () {
    consoleError.restore()
    cleanup()
  })

  it('shows the regular viewer and a manual retry when the preview fails', function () {
    render(
      <LivePreviewErrorBoundary fallback={<div>PDF viewer</div>}>
        <Child />
      </LivePreviewErrorBoundary>
    )
    screen.getByText('PDF viewer')
    screen.getByText('TeXpresso preview could not be updated.')
    expect(screen.queryByText('live viewer')).to.equal(null)

    shouldThrow = false
    fireEvent.click(screen.getByRole('button', { name: 'Retry preview' }))
    screen.getByText('live viewer')
    expect(screen.queryByText('PDF viewer')).to.equal(null)
  })
})
