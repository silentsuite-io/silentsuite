// @vitest-environment node
import { expect, it, vi } from 'vitest'
import { useAuthStore } from '../use-auth-store'
import { useCalendarStore } from '../use-calendar-store'
import { useContactStore } from '../use-contact-store'
import { useEtebaseStore } from '../use-etebase-store'
import { useTaskStore } from '../use-task-store'

vi.mock('@/app/stores/use-label-suggestions-store', () => ({
  useLabelSuggestionsStore: { getState: () => ({ recordUsage: vi.fn(async () => {}) }) },
}))

// A file close to the size limit. Copying the list once per entry takes more than ten seconds here.
const COUNT = 40_000
const entries = <T,>(entry: (index: number) => T) => Array.from({ length: COUNT }, (_, index) => entry(index))
const startDate = new Date('2027-01-05T09:00:00Z')
const endDate = new Date('2027-01-05T10:00:00Z')
const contacts = () => entries((i) => ({ uid: `contact-${i}`, displayName: `Contact ${i}`, listId: 'target' }))

it.each([
  ['events', () => useCalendarStore.getState().importEvents(entries((i) => ({ title: `Event ${i}`, startDate, endDate, calendarId: 'target' })))],
  ['tasks', () => useTaskStore.getState().importTasks(entries((i) => ({ title: `Task ${i}`, listId: 'target' })))],
  ['contacts', () => useContactStore.getState().importContacts(contacts())],
  ['contacts of a file', () => useContactStore.getState().importContacts(contacts(), { fileImport: {} })],
])('imports many %s without holding up the page', async (_, run) => {
  let now = performance.now()
  let longest = 0
  // The time between two looks is the time the page could not answer.
  const look = () => { longest = Math.max(longest, performance.now() - now); now = performance.now() }
  const timer = setInterval(look, 1)
  useAuthStore.setState({ canWrite: () => true } as never)
  useEtebaseStore.setState({
    account: {},
    accountFingerprint: 'test',
    resolveCollectionUid: () => 'target',
    readCollectionUids: async () => new Set<string>(),
    createItemsBatch: async (
      _type: string, items: { tempId: string }[], _collection?: string,
      onCommitted?: (tempId: string, item: unknown) => void,
      options?: { fileImport?: { onSettled?: (results: unknown[]) => void } },
    ) => {
      for (const { tempId } of items) onCommitted?.(tempId, { etag: tempId })
      options?.fileImport?.onSettled?.(items.map((item) => ({ outcome: 'saved', item })))
      return items.map((item, index) => `saved-${index}`)
    },
  } as never)
  try {
    expect(await run()).toBe(COUNT)
  } finally {
    clearInterval(timer)
  }
  look()
  expect(longest).toBeLessThan(5_000)
}, 120_000)
