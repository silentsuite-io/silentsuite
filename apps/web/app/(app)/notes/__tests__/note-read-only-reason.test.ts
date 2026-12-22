import { describe, expect, it } from 'vitest'
import { noteReadOnlyReason, type NoteReadOnlyInput } from '../note-read-only-reason'

const WRITABLE: NoteReadOnlyInput = {
  notebookKnown: true,
  accessLevel: 1,
  accountCanWrite: true,
  appCanWrite: true,
  editingPaused: false,
  hostedFree: false,
  freeUsageLoaded: false,
  notebookPaused: false,
  notebookIncoming: false,
  noteEditableOnFree: true,
  noteChoiceLoaded: true,
}

const FREE: NoteReadOnlyInput = { ...WRITABLE, hostedFree: true, freeUsageLoaded: true }

const input = (change: Partial<NoteReadOnlyInput>): NoteReadOnlyInput => ({ ...WRITABLE, ...change })

describe('noteReadOnlyReason', () => {
  it('gives no reason for a writable note', () => {
    expect(noteReadOnlyReason(WRITABLE)).toBeNull()
    expect(noteReadOnlyReason(input({ accessLevel: 2 }))).toBeNull()
    expect(noteReadOnlyReason(FREE)).toBeNull()
  })

  it('names a read-only share', () => {
    expect(noteReadOnlyReason(input({ accessLevel: 0 }))).toBe('shared-read-only')
  })

  it('names a read-only account', () => {
    expect(noteReadOnlyReason(input({ accountCanWrite: false }))).toBe('account')
  })

  it('lets the read-only share win over a read-only account and over Free limits', () => {
    expect(noteReadOnlyReason(input({ accessLevel: 0, accountCanWrite: false }))).toBe('shared-read-only')
    expect(noteReadOnlyReason({ ...FREE, accessLevel: 0, notebookPaused: true })).toBe('shared-read-only')
  })

  it('lets a read-only account win over Free limits', () => {
    expect(noteReadOnlyReason({ ...FREE, accountCanWrite: false, notebookPaused: true })).toBe('account')
  })

  it('names a paused Free notebook before a Free note outside the choice', () => {
    expect(noteReadOnlyReason({ ...FREE, notebookPaused: true, noteEditableOnFree: false })).toBe('free-notebook')
  })

  it('names a Free note outside the up to 10 editable ones', () => {
    expect(noteReadOnlyReason({ ...FREE, noteEditableOnFree: false })).toBe('free-note')
  })

  it('does not apply the Free note limit to a notebook shared with the account', () => {
    expect(noteReadOnlyReason({ ...FREE, notebookIncoming: true, noteEditableOnFree: false })).toBeNull()
    expect(noteReadOnlyReason({ ...FREE, notebookIncoming: true, notebookPaused: true })).toBe('free-notebook')
  })

  it('names no Free note while the choice of notes is not known, but still names a paused notebook', () => {
    expect(noteReadOnlyReason({ ...FREE, noteEditableOnFree: false, noteChoiceLoaded: false })).toBeNull()
    expect(noteReadOnlyReason({ ...FREE, notebookPaused: true, noteEditableOnFree: false, noteChoiceLoaded: false })).toBe('free-notebook')
  })

  it('gives no Free reason while the Free usage is not loaded', () => {
    expect(noteReadOnlyReason({ ...FREE, freeUsageLoaded: false, noteEditableOnFree: false })).toBeNull()
    expect(noteReadOnlyReason({ ...FREE, freeUsageLoaded: false, notebookPaused: true })).toBeNull()
  })

  it('gives no Free reason for an account that is not on Free', () => {
    expect(noteReadOnlyReason(input({ freeUsageLoaded: true, notebookPaused: true, noteEditableOnFree: false }))).toBeNull()
  })

  it('never guesses while the notebook is not listed or its access is unknown', () => {
    expect(noteReadOnlyReason(input({ notebookKnown: false, accessLevel: 0 }))).toBeNull()
    expect(noteReadOnlyReason(input({ notebookKnown: false, accountCanWrite: false }))).toBeNull()
    expect(noteReadOnlyReason(input({ accessLevel: undefined, accountCanWrite: false }))).toBeNull()
    expect(noteReadOnlyReason(input({ accessLevel: 7, accountCanWrite: false }))).toBeNull()
  })

  it('gives no reason while a session end pauses editing', () => {
    expect(noteReadOnlyReason(input({ editingPaused: true, accessLevel: 0 }))).toBeNull()
    expect(noteReadOnlyReason(input({ editingPaused: true, accountCanWrite: false }))).toBeNull()
  })

  it('keeps the share line but names no other reason while the Android app pauses Notes writes', () => {
    expect(noteReadOnlyReason(input({ appCanWrite: false, accessLevel: 0 }))).toBe('shared-read-only')
    expect(noteReadOnlyReason({ ...FREE, appCanWrite: false, notebookPaused: true })).toBeNull()
    expect(noteReadOnlyReason(input({ appCanWrite: false }))).toBeNull()
  })

  it('answers every combination of the inputs consistently', () => {
    const flags = [false, true]
    for (const accessLevel of [undefined, 0, 1, 2]) {
      for (const notebookKnown of flags) for (const accountCanWrite of flags) for (const appCanWrite of flags)
        for (const editingPaused of flags) for (const hostedFree of flags) for (const freeUsageLoaded of flags)
          for (const notebookPaused of flags) for (const notebookIncoming of flags) for (const noteEditableOnFree of flags) for (const noteChoiceLoaded of flags) {
            const reason = noteReadOnlyReason({
              notebookKnown, accessLevel, accountCanWrite, appCanWrite, editingPaused,
              hostedFree, freeUsageLoaded, notebookPaused, notebookIncoming, noteEditableOnFree, noteChoiceLoaded,
            })
            const writable = accessLevel === 1 || accessLevel === 2
            // The note the app would let you edit never gets a reason.
            const editable = notebookKnown && !editingPaused && writable && accountCanWrite && appCanWrite
              && !(hostedFree && freeUsageLoaded && (notebookPaused || (!notebookIncoming && !noteEditableOnFree)))
            if (editable) expect(reason).toBeNull()
            if (reason === 'free-note') expect(noteChoiceLoaded).toBe(true)
            if (reason === 'shared-read-only') expect(accessLevel).toBe(0)
            if (reason === 'account') expect(accountCanWrite).toBe(false)
            if (reason === 'free-notebook' || reason === 'free-note') {
              expect(hostedFree && freeUsageLoaded && accountCanWrite && writable).toBe(true)
            }
            if (!notebookKnown || editingPaused) expect(reason).toBeNull()
          }
    }
  })
})
