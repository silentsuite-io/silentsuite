import { afterEach, expect, it, vi } from 'vitest'
import { formatLocale } from '../date'

vi.mock('@/app/lib/android-bundle', () => ({ isAndroidBundle: true }))
afterEach(() => vi.unstubAllGlobals())

it('names the app language in Android, where the default format can stay in the phone language', () => {
  vi.stubGlobal('navigator', { language: 'de-AT' })
  expect(formatLocale('de')).toBe('de-AT')
  expect(formatLocale('en')).toBe('en')
})
