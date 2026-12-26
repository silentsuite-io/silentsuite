import { expect, it, vi } from 'vitest'
import { androidDomainVisible, publishAndroidIntegrations, publishAndroidPresentation } from '../android-presentation'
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
