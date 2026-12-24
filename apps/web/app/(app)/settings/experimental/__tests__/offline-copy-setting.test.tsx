import 'fake-indexeddb/auto'
import { act, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { NextIntlClientProvider } from 'next-intl'
import { getMessagesForLocale } from '@/i18n/messages'
import { OFFLINE_GENERATION } from '@/app/lib/offline-generation'
import * as core from '@silentsuite/core'
import { establishLogoutGeneration } from '@/app/lib/account-epoch'
import { ETEBASE_SERVER_URL } from '@/app/lib/config'
import { secureClear, secureSet } from '@/app/lib/secure-storage'
import { setSessionScope } from '@/app/lib/session-scope'
import { useEtebaseStore } from '@/app/stores/use-etebase-store'
import { useAuthStore } from '@/app/stores/use-auth-store'
import { useSyncStore } from '@/app/stores/use-sync-store'
import { OfflineCopySetting } from '../offline-copy-setting'

const identity = { id: 21, username: 'test@synthetic.invalid', loginVersion: 4 }
const account = { user: { username: identity.username }, serverUrl: ETEBASE_SERVER_URL, authToken: 'synthetic' }
const owner = 'test-owner'
const toggle = { name: 'Keep an offline copy on this device' }
const save = vi.fn<(enabled: boolean) => Promise<boolean>>()

function renderSetting(locale: 'en' | 'de' | 'it' = 'en') {
  return render(
    <NextIntlClientProvider locale={locale} messages={getMessagesForLocale(locale)}>
      <OfflineCopySetting />
    </NextIntlClientProvider>,
  )
}

beforeEach(async () => {
  localStorage.clear()
  sessionStorage.clear()
  establishLogoutGeneration(null)
  await secureSet('etebase_session', 'saved', { persist: true, owner, identity })
  localStorage.setItem('silentsuite-hosted-validation-remembered', JSON.stringify({ userId: owner, validatedAt: Date.now(), rememberDevice: true }))
  vi.spyOn(core, 'restoreSession').mockResolvedValue(account as never)
  vi.spyOn(core, 'getAccountFingerprint').mockReturnValue('fingerprint')
  useAuthStore.setState({ user: { id: owner, rememberDevice: true } as never, isAuthenticated: true })
  useSyncStore.setState({ isOnline: true, syncStatus: 'synced' })
  save.mockReset()
  useEtebaseStore.setState({ account, accountFingerprint: 'fingerprint', isInitialized: true, offlineCopy: null, setOfflineCopy: save })
})

afterEach(async () => {
  vi.restoreAllMocks()
  await secureClear()
})

it('offers the switch only after checking the remembered session and withdraws it on downgrade', async () => {
  setSessionScope('tab')
  renderSetting()
  expect(screen.queryByRole('switch', toggle)).toBeNull()
  expect(core.restoreSession).not.toHaveBeenCalled()
  act(() => setSessionScope('device', owner))
  expect(await screen.findByRole('switch', toggle)).not.toBeChecked()
  expect(save).not.toHaveBeenCalled()
  act(() => setSessionScope('tab'))
  expect(screen.queryByRole('switch', toggle)).toBeNull()
})

it('shows filling, incomplete, saved and offline states and reports removal failure', async () => {
  let finish!: (ok: boolean) => void
  save.mockImplementationOnce(() => new Promise(resolve => { finish = resolve }))
  renderSetting()
  const control = await screen.findByRole('switch', toggle)
  fireEvent.click(control)
  expect(control).toBeDisabled()
  expect(screen.getByRole('status')).toHaveTextContent('Saving your offline copy')
  expect(save).toHaveBeenCalledWith(true)
  const copy = { generation: 'test', saved: {} }
  await act(async () => {
    useEtebaseStore.setState({ offlineCopy: copy })
    finish(true)
  })
  expect(control).toBeChecked()
  expect(screen.getByRole('status')).toHaveTextContent('incomplete')
  const now = Date.now()
  act(() => useEtebaseStore.setState({ offlineCopy: { ...copy, saved: {
    'etebase.vevent': now, 'etebase.vtodo': now, 'etebase.vcard': now,
  } } }))
  // Notes is kept for every signed-in browser account, so the copy is not ready without them.
  expect(screen.getByRole('status')).toHaveTextContent('incomplete')
  act(() => useEtebaseStore.setState({ offlineCopy: { ...copy, saved: {
    'etebase.vevent': now, 'etebase.vtodo': now, 'etebase.vcard': now, 'etebase.md.note': now,
  } } }))
  expect(screen.getByRole('status')).toHaveTextContent('Offline copy ready. Last synced')
  act(() => useSyncStore.setState({ isOnline: false }))
  expect(screen.getByRole('status')).toHaveTextContent('Offline. Showing the last saved data.')
  save.mockResolvedValueOnce(false)
  fireEvent.click(control)
  expect(save).toHaveBeenLastCalledWith(false)
  expect(await screen.findByRole('alert')).toHaveTextContent('Could not confirm removal')
  expect(control).toBeChecked()
})

it.each([
  ['de', 'Offline-Kopie auf diesem Gerät speichern', 'Zuletzt synchronisiert am'],
  ['it', 'Conserva una copia offline su questo dispositivo', 'Ultima sincronizzazione il'],
] as const)('uses the %s catalogue and locale for the last sync time', async (locale, name, prefix) => {
  const now = Date.UTC(2026, 9, 23, 16, 5)
  localStorage.setItem(OFFLINE_GENERATION, 'test')
  useEtebaseStore.setState({ offlineCopy: { generation: 'test', saved: {
    'etebase.vevent': now, 'etebase.vtodo': now, 'etebase.vcard': now, 'etebase.md.note': now,
  } } })
  renderSetting(locale)
  expect(await screen.findByRole('switch', { name })).toBeChecked()
  const time = new Date(now).toLocaleString(locale, { dateStyle: 'medium', timeStyle: 'short' })
  expect(screen.getByRole('status')).toHaveTextContent(prefix + ' ' + time)
})

it('offers recovery when an existing copy could not be opened in this tab', async () => {
  localStorage.setItem(OFFLINE_GENERATION, 'unavailable')
  renderSetting()
  expect(await screen.findByRole('switch', toggle)).toBeDisabled()
  expect(screen.getByRole('status')).toHaveTextContent('Could not open the offline copy')
  expect(screen.getByRole('status')).toHaveTextContent('sign out to remove')
  expect(save).not.toHaveBeenCalled()
})
