import { act, renderHook } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import { usePreferencesStore } from '@/app/stores/use-preferences-store'
import { useUserTimezone } from '../use-user-timezone'

const device = vi.hoisted(() => ({ zone: 'Europe/Berlin' }))
vi.mock('@/app/lib/tz', () => ({
  resolveUserTimezone: (preferred: string) => (preferred === 'system' ? device.zone : preferred),
}))

afterEach(() => usePreferencesStore.getState().resetSyncedPreferences())

it('reads the device zone again when the app comes back, unless a zone is chosen', () => {
  const { result } = renderHook(() => useUserTimezone())
  expect(result.current).toBe('Europe/Berlin')

  device.zone = 'Asia/Tokyo'
  act(() => { document.dispatchEvent(new Event('visibilitychange')) })
  expect(result.current).toBe('Asia/Tokyo')

  act(() => usePreferencesStore.getState().setDefaultTimezone('UTC'))
  expect(result.current).toBe('UTC')
})
