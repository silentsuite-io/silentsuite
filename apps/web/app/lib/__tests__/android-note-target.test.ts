import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { bumpAccountEpoch } from '@/app/lib/account-epoch'
import { offerNoteTarget, takeNoteTarget } from '@/app/lib/android-note-target'

beforeEach(() => { vi.useFakeTimers() })
afterEach(() => { takeNoteTarget(); vi.useRealTimers() })

it('keeps a note or a new note once', () => {
  expect(offerNoteTarget('/notes/#note/note_1-A')).toBe(true)
  expect(takeNoteTarget()).toEqual({ note: 'note_1-A' })
  expect(takeNoteTarget()).toBeNull()
  expect(offerNoteTarget('/notes/#new')).toBe(true)
  expect(takeNoteTarget()).toEqual({ notebook: null })
  expect(offerNoteTarget('/notes/#new/book')).toBe(true)
  expect(takeNoteTarget()).toEqual({ notebook: 'book' })
})

it('leaves every other place alone', () => {
  for (const path of ['/notes/', '/notes/#note', '/notes/#note/', '/notes/#new/a/b', '/notes/#note/a%2Fb', '/tasks/#new'])
    expect(offerNoteTarget(path)).toBe(false)
  expect(takeNoteTarget()).toBeNull()
})

it('drops a note for another account and an old tap', () => {
  offerNoteTarget('/notes/#new')
  bumpAccountEpoch()
  expect(takeNoteTarget()).toBeNull()
  offerNoteTarget('/notes/#new')
  vi.advanceTimersByTime(60_000)
  expect(takeNoteTarget()).toBeNull()
})
