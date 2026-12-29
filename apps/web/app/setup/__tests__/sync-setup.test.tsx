import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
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
  const custom = () => fireEvent.click(screen.getByRole('radio', { name: 'Choose yourself' }))
  const pick = (type: string, name: string) => fireEvent.click(within(screen.getByRole('group', { name: type })).getByRole('radio', { name }))
  const access = /Other apps with that access can read/

  it('saves the preselected recommended setup from the first screen', async () => {
    const bridge = install(true)
    renderSetup()
    expect(screen.getByRole('heading').textContent).toBe('Welcome to SilentSuite')
    expect(screen.getAllByRole('radio')).toHaveLength(2)
    expect(screen.getByRole('radio', { name: 'Use the recommended setup' })).toBeChecked()
    expect(screen.getByText(access)).toBeTruthy()
    expect(screen.getByText('How it works').closest('details')).not.toHaveAttribute('open')
    expect(screen.getAllByRole('listitem', { hidden: true })).toHaveLength(4)
    next()
    await waitFor(() => expect(bridge.commands).toHaveLength(1))
    expect(bridge.commands[0].operation).toBe('saveSetupModes')
    expect(bridge.commands[0].args).toEqual({ calendar: 'androidOnly', contacts: 'androidOnly', tasks: 'androidOnly' })
    expect(fetchSpy).not.toHaveBeenCalled()
  })

  it('asks for each type on the same screen and saves each choice', async () => {
    const bridge = install(true)
    renderSetup()
    custom()
    expect(within(screen.getByRole('group', { name: 'Contacts' })).getByRole('radio', { name: 'Your contacts app' })).toBeChecked()
    expect(screen.getByRole('radio', { name: 'A tasks app' })).toHaveAccessibleDescription('Needs Tasks.org or OpenTasks.')
    pick('Contacts', 'SilentSuite')
    next()
    await waitFor(() => expect(bridge.commands).toHaveLength(1))
    expect(bridge.commands[0].args).toEqual({ calendar: 'androidOnly', contacts: 'webOnly', tasks: 'androidOnly' })
  })

  it('keeps tasks in SilentSuite while granting calendar and contacts integration', async () => {
    const bridge = install(true)
    renderSetup()
    custom()
    pick('Tasks', 'SilentSuite')
    next()
    await waitFor(() => expect(bridge.commands).toHaveLength(1))
    expect(bridge.commands[0].args).toEqual({ calendar: 'androidOnly', contacts: 'androidOnly', tasks: 'webOnly' })
  })

  it('says nothing about access when everything stays in SilentSuite', async () => {
    const bridge = install(true)
    renderSetup()
    custom()
    for (const type of ['Contacts', 'Calendar', 'Tasks']) pick(type, 'SilentSuite')
    expect(screen.queryByText(access)).toBeNull()
    expect(screen.queryByText('How it works')).toBeNull()
    next()
    await waitFor(() => expect(bridge.commands).toHaveLength(1))
    expect(bridge.commands[0].args).toEqual({ calendar: 'webOnly', contacts: 'webOnly', tasks: 'webOnly' })
  })

  it('saves the recommended setup after going back to it from own choices', async () => {
    const bridge = install(true)
    renderSetup()
    custom()
    pick('Calendar', 'SilentSuite')
    fireEvent.click(screen.getByRole('radio', { name: 'Use the recommended setup' }))
    expect(screen.queryByRole('group', { name: 'Calendar' })).toBeNull()
    next()
    await waitFor(() => expect(bridge.commands).toHaveLength(1))
    expect(bridge.commands[0].args).toEqual({ calendar: 'androidOnly', contacts: 'androidOnly', tasks: 'androidOnly' })
  })

  it('keeps the choices after Android rebuilds the page', () => {
    install(true)
    const page = renderSetup()
    custom()
    pick('Contacts', 'SilentSuite')
    page.unmount()
    renderSetup()
    expect(screen.getByRole('radio', { name: 'Choose yourself' })).toBeChecked()
    expect(within(screen.getByRole('group', { name: 'Contacts' })).getByRole('radio', { name: 'SilentSuite' })).toBeChecked()
  })

  it('stays on the page with a retry message when Android refuses or is absent', async () => {
    install(false)
    renderSetup()
    next()
    expect((await screen.findByRole('alert')).textContent).toBe('Could not save. Try again.')
    expect((screen.getByRole('button', { name: 'Continue' }) as HTMLButtonElement).disabled).toBe(false)

    Reflect.deleteProperty(window, ANDROID_SETTINGS_BRIDGE)
    next()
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
