import { beforeEach, expect, it, vi } from 'vitest'
import { phoneEditsWaiting } from '../android-unsent-changes'

const channel = vi.hoisted(() => ({ request: vi.fn(), close: vi.fn(), connected: true }))
vi.mock('@/app/lib/android-settings-channel', () => ({
  connectAndroidSettings: () => channel.connected ? { request: channel.request, close: channel.close } : null,
}))

beforeEach(() => {
  channel.request.mockReset().mockResolvedValue({ count: 0 })
  channel.close.mockReset()
  channel.connected = true
})

it('asks Android about the one collection or entry', async () => {
  channel.request.mockResolvedValueOnce({ count: 2 })
  expect(await phoneEditsWaiting('calendar', 'work')).toBe(true)
  expect(await phoneEditsWaiting('tasks', 'list', 'item')).toBe(false)
  expect(channel.request.mock.calls.map(([command]) => command)).toEqual([
    { operation: 'readSignOutCount', args: { type: 'calendar', uid: 'work' } },
    { operation: 'readSignOutCount', args: { type: 'tasks', uid: 'list', item: 'item' } },
  ])
  expect(channel.close).toHaveBeenCalledTimes(2)
})

it('refuses nothing without a count, outside Android and for notes', async () => {
  channel.request.mockResolvedValueOnce({ count: null }).mockRejectedValueOnce(new Error('unavailable'))
  expect(await phoneEditsWaiting('contacts', 'book')).toBe(false)
  expect(await phoneEditsWaiting('contacts', 'book')).toBe(false)
  channel.connected = false
  expect(await phoneEditsWaiting('contacts', 'book')).toBe(false)
  expect(await phoneEditsWaiting('notes', 'book')).toBe(false)
  expect(channel.request).toHaveBeenCalledTimes(2)
})
