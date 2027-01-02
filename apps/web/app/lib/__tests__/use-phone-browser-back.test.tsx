import { act, renderHook, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { afterAndroidOverlays, useAndroidOverlayBack } from '../use-android-overlay-back'

vi.mock('@/app/lib/android-bundle', () => ({ isAndroidBundle: false }))

const overlays = () => window.history.state?.silentsuiteAndroidOverlays ?? []
function screenWidth(phone: boolean) {
  vi.stubGlobal('matchMedia', () => ({ matches: phone, addEventListener: () => {}, removeEventListener: () => {} }))
}

beforeEach(() => window.history.pushState({ page: 'notes' }, ''))
afterEach(() => vi.unstubAllGlobals())

it('closes the open item with Back in a phone browser and stays on the page', async () => {
  screenWidth(true)
  const close = vi.fn()
  const { unmount } = renderHook(() => useAndroidOverlayBack(true, close))
  await waitFor(() => expect(overlays()).toHaveLength(1))

  window.history.back()
  await waitFor(() => expect(close).toHaveBeenCalledOnce())
  expect(window.history.state).toEqual({ page: 'notes' })
  unmount()
})

it('adds no entry on a wide screen', async () => {
  screenWidth(false)
  renderHook(() => useAndroidOverlayBack(true, vi.fn()))
  await act(async () => {})
  expect(overlays()).toEqual([])
  const open = vi.fn()
  afterAndroidOverlays(open)
  expect(open).toHaveBeenCalledOnce()
})

it('opens the next page only after the entry of the closing item is gone', async () => {
  screenWidth(true)
  const { rerender } = renderHook(open => useAndroidOverlayBack(open, vi.fn()), { initialProps: true })
  await waitFor(() => expect(overlays()).toHaveLength(1))
  const open = vi.fn(() => expect(overlays()).toEqual([]))
  rerender(false)
  afterAndroidOverlays(open)
  expect(open).not.toHaveBeenCalled()
  await waitFor(() => expect(open).toHaveBeenCalledOnce())
})
