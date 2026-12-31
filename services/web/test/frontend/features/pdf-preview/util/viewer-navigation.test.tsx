import { render, screen, act, cleanup } from '@testing-library/react'
import { expect } from 'chai'
import sinon from 'sinon'
import {
  claimViewerNavigation,
  getViewerNavigation,
  useViewerNavigation,
} from '@/features/pdf-preview/util/viewer-navigation'

describe('viewer navigation registry', function () {
  afterEach(cleanup)

  it('has no claim by default', function () {
    expect(getViewerNavigation()).to.equal(null)
  })

  it('claims and releases', function () {
    const nav = { syncToPdf: sinon.stub() }
    const release = claimViewerNavigation(nav)
    expect(getViewerNavigation()).to.equal(nav)
    release()
    expect(getViewerNavigation()).to.equal(null)
  })

  it('keeps a single holder: a newer claim replaces, a stale release is a no-op', function () {
    const first = { syncToPdf: sinon.stub() }
    const second = { syncToPdf: sinon.stub() }
    const releaseFirst = claimViewerNavigation(first)
    const releaseSecond = claimViewerNavigation(second)
    expect(getViewerNavigation()).to.equal(second)
    releaseFirst()
    expect(getViewerNavigation()).to.equal(second)
    releaseSecond()
    expect(getViewerNavigation()).to.equal(null)
  })

  it('re-renders subscribers on claim and release', function () {
    function Probe() {
      const nav = useViewerNavigation()
      return <div>{nav ? 'claimed' : 'stock'}</div>
    }
    render(<Probe />)
    screen.getByText('stock')
    let release = () => {}
    act(() => {
      release = claimViewerNavigation({ syncToPdf: () => {} })
    })
    screen.getByText('claimed')
    act(() => release())
    screen.getByText('stock')
  })
})
