import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { NextIntlClientProvider } from 'next-intl'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { getMessagesForLocale } from '@/i18n/messages'
import { ANDROID_SETTINGS_BRIDGE, type AndroidSettingsReply, type AndroidSettingsRequest } from '@/app/lib/android-settings-channel'
import { AndroidSyncSetup } from '../sync-setup'

const build = vi.hoisted(() => ({ android: true }))
vi.mock('@/app/lib/android-bundle', () => ({ get isAndroidBundle() { return build.android } }))
const notFound = vi.hoisted(() => vi.fn(() => { throw new Error('not found') }))
vi.mock('next/navigation', () => ({ notFound }))

class FakeBridge extends EventTarget {
  commands: AndroidSettingsRequest[] = []
  constructor(private readonly ok: boolean) { super() }
  postMessage(message: string) {
    const request = JSON.parse(message) as AndroidSettingsRequest
    this.commands.push(request)
    const reply: AndroidSettingsReply = this.ok
      ? { version: 1, id: request.id, ok: true, result: null }
      : { version: 1, id: request.id, ok: false, error: 'failed' }
    queueMicrotask(() => this.dispatchEvent(new MessageEvent('message', { data: JSON.stringify(reply) })))
  }
}

function install(ok: boolean) {
  const bridge = new FakeBridge(ok)
  Object.defineProperty(window, ANDROID_SETTINGS_BRIDGE, { configurable: true, value: bridge })
  return bridge
}

function renderSetup(locale = 'en') {
  return render(
    <NextIntlClientProvider locale={locale} messages={getMessagesForLocale(locale)}>
      <AndroidSyncSetup />
    </NextIntlClientProvider>,
  )
}

const fetchSpy = vi.fn()
beforeEach(() => { vi.stubGlobal('fetch', fetchSpy) })
afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
  fetchSpy.mockReset()
  Reflect.deleteProperty(window, ANDROID_SETTINGS_BRIDGE)
  build.android = true
  window.history.replaceState(null, '')
})

describe('Android first-open sync choice', () => {
  const next = () => fireEvent.click(screen.getByRole('button', { name: 'Continue' }))
  const title = () => screen.getByRole('heading').textContent

  it('preselects the recommended setup and explains each type before saving it', async () => {
    const bridge = install(true)
    renderSetup()
    expect(title()).toBe('Welcome to SilentSuite')
    expect(screen.getAllByRole('radio')).toHaveLength(2)
    expect(screen.getByRole('radio', { name: 'Use the recommended setup' })).toBeChecked()
    for (const [type, lead] of [['Calendar', /Synced with your phone/], ['Contacts', /Synced with your phone/], ['Tasks', /Stay in SilentSuite/], ['Notes', /Stay in SilentSuite/]] as const) {
      next()
      expect(title()).toBe(type)
      expect(screen.getByText(lead)).toBeTruthy()
      expect(screen.queryByRole('radio')).toBeNull()
    }
    next()
    expect(title()).toBe('How your phone’s apps work with SilentSuite')
    expect(screen.getAllByRole('listitem')).toHaveLength(4)
    expect(bridge.commands).toHaveLength(0)
    next()
    await waitFor(() => expect(bridge.commands).toHaveLength(1))
    expect(bridge.commands[0].operation).toBe('saveSetupModes')
    expect(bridge.commands[0].args).toEqual({ calendar: 'androidOnly', contacts: 'androidOnly', tasks: 'webOnly' })
    expect(fetchSpy).not.toHaveBeenCalled()
  })

  it('does not skip a screen on a double tap', () => {
    renderSetup()
    next()
    fireEvent.click(screen.getByRole('button', { name: 'Continue' }), { detail: 2 })
    expect(title()).toBe('Calendar')
  })

  it('asks for one type per screen and saves each choice', async () => {
    const bridge = install(true)
    renderSetup()
    fireEvent.click(screen.getByRole('radio', { name: 'Choose yourself' }))
    next()
    expect(title()).toBe('Contacts')
    expect(screen.getByRole('radio', { name: 'Your contacts app' })).toBeChecked()
    fireEvent.click(screen.getByRole('radio', { name: 'SilentSuite' }))
    next()
    expect(title()).toBe('Calendar')
    next()
    expect(title()).toBe('Tasks')
    expect(screen.getByRole('radio', { name: 'SilentSuite' })).toBeChecked()
    expect(screen.getByRole('radio', { name: 'A tasks app' })).toHaveAccessibleDescription('Not recommended Needs Tasks.org or OpenTasks.')
    fireEvent.click(screen.getByRole('radio', { name: 'A tasks app' }))
    next()
    expect(title()).toBe('Notes')
    expect(screen.queryByRole('radio')).toBeNull()
    next()
    expect(title()).toBe('How your phone’s apps work with SilentSuite')
    next()
    await waitFor(() => expect(bridge.commands).toHaveLength(1))
    expect(bridge.commands[0].args).toEqual({ calendar: 'androidOnly', contacts: 'webOnly', tasks: 'androidOnly' })
  })

  it('skips the Android screens when everything stays in SilentSuite', async () => {
    const bridge = install(true)
    renderSetup()
    fireEvent.click(screen.getByRole('radio', { name: 'Choose yourself' }))
    next()
    for (const type of ['Contacts', 'Calendar']) {
      expect(title()).toBe(type)
      fireEvent.click(screen.getByRole('radio', { name: 'SilentSuite' }))
      next()
    }
    next()
    expect(title()).toBe('Notes')
    next()
    await waitFor(() => expect(bridge.commands).toHaveLength(1))
    expect(bridge.commands[0].args).toEqual({ calendar: 'webOnly', contacts: 'webOnly', tasks: 'webOnly' })
  })

  it('goes back one screen, keeps the choices, and continues after Android rebuilds the page', async () => {
    install(true)
    const page = renderSetup()
    fireEvent.click(screen.getByRole('radio', { name: 'Choose yourself' }))
    next()
    fireEvent.click(screen.getByRole('radio', { name: 'SilentSuite' }))
    next()
    fireEvent.click(screen.getByRole('button', { name: 'Back' }))
    await waitFor(() => expect(title()).toBe('Contacts'))
    expect(screen.getByRole('radio', { name: 'SilentSuite' })).toBeChecked()
    next()
    page.unmount()
    renderSetup()
    expect(title()).toBe('Calendar')
    fireEvent.click(screen.getByRole('button', { name: 'Back' }))
    await waitFor(() => expect(title()).toBe('Contacts'))
    expect(screen.getByRole('radio', { name: 'SilentSuite' })).toBeChecked()
  })

  it('stays on the page with a retry message when Android refuses or is absent', async () => {
    install(false)
    renderSetup()
    for (let screens = 0; screens < 6; screens++) next()
    expect((await screen.findByRole('alert')).textContent).toBe('Could not save. Try again.')
    expect((screen.getByRole('button', { name: 'Continue' }) as HTMLButtonElement).disabled).toBe(false)

    Reflect.deleteProperty(window, ANDROID_SETTINGS_BRIDGE)
    fireEvent.click(screen.getByRole('button', { name: 'Continue' }))
    expect(await screen.findByRole('alert')).toBeTruthy()
    expect(fetchSpy).not.toHaveBeenCalled()
  })

  it.each(['de', 'it'])('has %s text for every string', (locale) => {
    const en = getMessagesForLocale('en') as unknown as Record<string, Record<string, string>>
    const other = getMessagesForLocale(locale) as unknown as Record<string, Record<string, string>>
    expect(Object.keys(other.SyncSetup).sort()).toEqual(Object.keys(en.SyncSetup).sort())
  })

  it('does not exist outside the Android bundle', async () => {
    build.android = false
    const { default: Page } = await import('../page')
    expect(() => Page()).toThrow('not found')
  })
})
