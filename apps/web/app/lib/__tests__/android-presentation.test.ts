import { expect, it, vi } from 'vitest'
import { androidDomainVisible, pauseAndroidDomainWrites, publishAndroidIntegrations, publishAndroidPresentation, runAndroidCollectionWrite, runAndroidDomainWrite } from '../android-presentation'
import type { AndroidAccountSettings } from '../android-settings-channel'

vi.mock('../android-bundle', () => ({ isAndroidBundle: true }))

type Integrations = AndroidAccountSettings['integrations']
const phoneOnly = (tasks: Integrations['tasks']['availability']): Integrations => {
  const ready = { mode: 'androidOnly', availability: 'ready', automatic: true } as const
  return { calendar: ready, contacts: ready, tasks: { ...ready, availability: tasks } }
}

it('keeps Tasks in SilentSuite after a settings change until a task app is ready', () => {
  publishAndroidPresentation({ calendar: false, contacts: false, tasks: true })
  for (const availability of ['unavailable', 'permissionRequired', 'waiting'] as const) {
    publishAndroidIntegrations(phoneOnly(availability))
    expect(androidDomainVisible('tasks')).toBe(true)
  }
  expect(androidDomainVisible('calendar')).toBe(false)

  publishAndroidIntegrations(phoneOnly('ready'))
  expect(androidDomainVisible('tasks')).toBe(false)
  // Hidden Tasks return only when Android says so, not while a change is still settling.
  publishAndroidIntegrations(phoneOnly('waiting'))
  expect(androidDomainVisible('tasks')).toBe(false)
})

it('lets collection changes through while Android keeps the items, but not during a switch', async () => {
  publishAndroidPresentation({ calendar: false, contacts: false, tasks: true })
  const write = vi.fn(async () => 'written')
  expect(await runAndroidDomainWrite('calendar', 'refused', write)).toBe('refused')
  expect(await runAndroidCollectionWrite('calendar', 'refused', write)).toBe('written')
  // Notes stay with their owner.
  expect(await runAndroidCollectionWrite('notes', 'refused', write)).toBe('refused')

  let finish!: () => void
  const running = runAndroidCollectionWrite('calendar', 'refused', () => new Promise<string>(resolve => { finish = () => resolve('late') }))
  await Promise.resolve()
  const switching = pauseAndroidDomainWrites('calendar')
  expect(await runAndroidCollectionWrite('calendar', 'refused', write)).toBe('refused')
  let drained = false
  void switching.drained.then(() => { drained = true })
  await Promise.resolve()
  expect(drained).toBe(false)
  finish()
  expect(await running).toBe('late')
  await switching.drained
  switching.resume()
  expect(await runAndroidCollectionWrite('calendar', 'refused', write)).toBe('written')
  expect(write).toHaveBeenCalledTimes(2)
})
