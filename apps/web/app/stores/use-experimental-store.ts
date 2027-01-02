import { create } from 'zustand'

// 'silentsuite-experimental-v1' held the accounts that turned Notes on in this browser before Notes left
// Experimental. It is no longer read, written or removed, so a revert brings each account's earlier choice back.
const LIVE_CALENDAR_KEY = 'silentsuite-experimental-live-calendar-v1'
const NOTE_IMPORT_KEY = 'silentsuite-experimental-note-import-v1'
const PRIVATE_LINKS_KEY = 'silentsuite-experimental-private-links-v1'
const SUBTASKS_KEY = 'silentsuite-experimental-subtasks-v1'
const TIME_TRACKING_KEY = 'silentsuite-experimental-time-tracking-v1'
const PLANNING_STORAGE_KEY = 'silentsuite-experimental-planning-v1'
const PLANNING_DISPOSITION_STORAGE_KEY = 'silentsuite-experimental-planning-disposition-v1'

/** What the planning view does with a task once its calendar event is confirmed saved. */
export type PlanningDisposition = 'label' | 'complete' | 'delete'
const PLANNING_DISPOSITIONS: readonly PlanningDisposition[] = ['label', 'complete', 'delete']
const PLANNING_DURATION_STORAGE_KEY = 'silentsuite-experimental-planning-duration-v1'
/** One key per account fingerprint, so a change for one account never rewrites another's. Absent means off. */
const CONTACTS_MAP_KEY_PREFIX = 'silentsuite-experimental-contacts-map-v1:'

/** Contacts map: off, countries only, or countries and cities (a second opt-in). */
export type ContactsMapMode = 'off' | 'countries' | 'cities'
type StoredContactsMapMode = Exclude<ContactsMapMode, 'off'>
const STORED_CONTACTS_MAP_MODES: readonly StoredContactsMapMode[] = ['countries', 'cities']

/** Length of the event a placed task becomes, in whole minutes. */
export const PLANNING_DURATION_DEFAULT = 30
export const PLANNING_DURATION_MIN = 5
export const PLANNING_DURATION_MAX = 1440
export function isValidPlanningDuration(minutes: unknown): minutes is number {
  return typeof minutes === 'number' && Number.isInteger(minutes)
    && minutes >= PLANNING_DURATION_MIN && minutes <= PLANNING_DURATION_MAX
}

interface ExperimentalState {
  hydrated: boolean
  /** Public-key fingerprints only: never email addresses, credentials or note content. */
  liveCalendarAccounts: string[]
  liveCalendarConnected: string | null
  /** The account whose server last answered that it has no live updates. */
  liveCalendarUnsupported: string | null
  setLiveCalendarEnabled: (accountFingerprint: string, enabled: boolean) => void
  /** Public-key fingerprints only. */
  noteImportAccounts: string[]
  privateLinksAccounts: string[]
  subtasksAccounts: string[]
  timeTrackingAccounts: string[]
  planningAccounts: string[]
  /** Per account fingerprint; a missing entry means 'label'. */
  planningDispositions: Record<string, PlanningDisposition>
  /** Per account fingerprint, in minutes; a missing entry means PLANNING_DURATION_DEFAULT. */
  planningDurations: Record<string, number>
  /** Per account fingerprint; a missing entry means off. One key, so turning the map off clears cities in the same write. */
  contactsMapModes: Record<string, StoredContactsMapMode>
  hydrate: () => void
  setNoteImportEnabled: (accountFingerprint: string, enabled: boolean) => void
  setPrivateLinksEnabled: (accountFingerprint: string, enabled: boolean) => void
  setSubtasksEnabled: (accountFingerprint: string, enabled: boolean) => void
  setTimeTrackingEnabled: (accountFingerprint: string, enabled: boolean) => void
  setPlanningEnabled: (accountFingerprint: string, enabled: boolean) => void
  setPlanningDisposition: (accountFingerprint: string, disposition: PlanningDisposition) => void
  setPlanningDuration: (accountFingerprint: string, minutes: number) => void
  setContactsMapMode: (accountFingerprint: string, mode: ContactsMapMode) => void
}

// Hydration can fall back to defaults. A failed read before a write must
// abort the write, or it would erase the choices for other accounts.
function readStored(key: string, writing: boolean) {
  try {
    return localStorage.getItem(key)
  } catch (error) {
    if (writing) throw error
    return null
  }
}

function readAccounts(key: string, writing = false): string[] {
  const raw = readStored(key, writing)
  try {
    const stored: unknown = JSON.parse(raw ?? 'null')
    if (Array.isArray(stored) && stored.every((value) => typeof value === 'string' && value.length > 0)) {
      return [...new Set(stored)]
    }
  } catch {
    // Unavailable or malformed storage must never opt someone in.
  }
  return []
}

function readDispositions(writing = false): Record<string, PlanningDisposition> {
  const result: Record<string, PlanningDisposition> = {}
  const raw = readStored(PLANNING_DISPOSITION_STORAGE_KEY, writing)
  try {
    const stored: unknown = JSON.parse(raw ?? 'null')
    if (stored && typeof stored === 'object' && !Array.isArray(stored)) {
      for (const [account, value] of Object.entries(stored)) {
        // Anything unrecognised falls back to the non-destructive default.
        if (account && PLANNING_DISPOSITIONS.includes(value as PlanningDisposition)) result[account] = value as PlanningDisposition
      }
    }
  } catch {
    // Unavailable or malformed storage keeps the default.
  }
  return result
}

function readDurations(writing = false): Record<string, number> {
  const result: Record<string, number> = {}
  const raw = readStored(PLANNING_DURATION_STORAGE_KEY, writing)
  try {
    const stored: unknown = JSON.parse(raw ?? 'null')
    if (stored && typeof stored === 'object' && !Array.isArray(stored)) {
      for (const [account, value] of Object.entries(stored)) {
        if (account && isValidPlanningDuration(value)) result[account] = value
      }
    }
  } catch {
    // Unavailable or malformed storage keeps the default.
  }
  return result
}

function asContactsMapMode(value: string | null): StoredContactsMapMode | null {
  // Anything unrecognised reads as off, so it can never opt someone in to cities.
  return STORED_CONTACTS_MAP_MODES.includes(value as StoredContactsMapMode) ? value as StoredContactsMapMode : null
}

function readContactsMapModes(): Record<string, StoredContactsMapMode> {
  const result: Record<string, StoredContactsMapMode> = {}
  try {
    for (let i = 0; i < localStorage.length; i++) {
      const key = localStorage.key(i)
      if (!key?.startsWith(CONTACTS_MAP_KEY_PREFIX)) continue
      const account = key.slice(CONTACTS_MAP_KEY_PREFIX.length)
      const mode = asContactsMapMode(localStorage.getItem(key))
      if (account && mode) result[account] = mode
    }
  } catch {
    // Unavailable storage keeps the map off.
  }
  return result
}

function withContactsMapMode(modes: Record<string, StoredContactsMapMode>, account: string, mode: StoredContactsMapMode | null) {
  const next = { ...modes }
  if (mode) next[account] = mode
  else delete next[account]
  return next
}

function updateAccounts(current: string[], accountFingerprint: string, enabled: boolean): string[] {
  const accounts = new Set(current)
  if (enabled) accounts.add(accountFingerprint)
  else accounts.delete(accountFingerprint)
  return [...accounts]
}

export const useExperimentalStore = create<ExperimentalState>((set, get) => ({
  hydrated: false,
  liveCalendarAccounts: [],
  liveCalendarConnected: null,
  liveCalendarUnsupported: null,
  noteImportAccounts: [],
  privateLinksAccounts: [],
  subtasksAccounts: [],
  timeTrackingAccounts: [],
  planningAccounts: [],
  planningDispositions: {},
  planningDurations: {},
  contactsMapModes: {},
  hydrate: () => {
    if (get().hydrated || typeof window === 'undefined') return
    set({
      hydrated: true,
      liveCalendarAccounts: readAccounts(LIVE_CALENDAR_KEY),
      noteImportAccounts: readAccounts(NOTE_IMPORT_KEY),
      privateLinksAccounts: readAccounts(PRIVATE_LINKS_KEY),
      subtasksAccounts: readAccounts(SUBTASKS_KEY),
      timeTrackingAccounts: readAccounts(TIME_TRACKING_KEY),
      planningAccounts: readAccounts(PLANNING_STORAGE_KEY),
      planningDispositions: readDispositions(),
      planningDurations: readDurations(),
      contactsMapModes: readContactsMapModes(),
    })
    // Another tab's contacts map change reaches this one for that account only, so a revoked city choice
    // is not kept in an open view.
    window.addEventListener('storage', (event) => {
      if (event.key === null || event.key === LIVE_CALENDAR_KEY) set({ liveCalendarAccounts: readAccounts(LIVE_CALENDAR_KEY) })
      if (event.key === null || event.key === NOTE_IMPORT_KEY) set({ noteImportAccounts: readAccounts(NOTE_IMPORT_KEY) })
      if (event.key === null || event.key === PRIVATE_LINKS_KEY) set({ privateLinksAccounts: readAccounts(PRIVATE_LINKS_KEY) })
      if (event.key === null || event.key === SUBTASKS_KEY) set({ subtasksAccounts: readAccounts(SUBTASKS_KEY) })
      if (event.key === null || event.key === TIME_TRACKING_KEY) set({ timeTrackingAccounts: readAccounts(TIME_TRACKING_KEY) })
      if (event.key === null || event.key === PLANNING_STORAGE_KEY) set({ planningAccounts: readAccounts(PLANNING_STORAGE_KEY) })
      if (event.key === null || event.key === PLANNING_DISPOSITION_STORAGE_KEY) set({ planningDispositions: readDispositions() })
      if (event.key === null || event.key === PLANNING_DURATION_STORAGE_KEY) set({ planningDurations: readDurations() })
      if (event.key === null) set({ contactsMapModes: readContactsMapModes() })
      else if (event.key.startsWith(CONTACTS_MAP_KEY_PREFIX) && event.key.length > CONTACTS_MAP_KEY_PREFIX.length) {
        const account = event.key.slice(CONTACTS_MAP_KEY_PREFIX.length)
        // The stored value now, not the event's: a queued event must not undo a later change. Unreadable means off.
        let stored: string | null = null
        try {
          stored = localStorage.getItem(event.key)
        } catch {
          // Keep off.
        }
        set({ contactsMapModes: withContactsMapMode(get().contactsMapModes, account, asContactsMapMode(stored)) })
      }
    })
  },
  setLiveCalendarEnabled: (fingerprint, enabled) => {
    if (!fingerprint || !get().hydrated) return
    const liveCalendarAccounts = updateAccounts(readAccounts(LIVE_CALENDAR_KEY, true), fingerprint, enabled)
    localStorage.setItem(LIVE_CALENDAR_KEY, JSON.stringify(liveCalendarAccounts))
    set({ liveCalendarAccounts })
  },
  setNoteImportEnabled: (accountFingerprint, enabled) => {
    if (!accountFingerprint || !get().hydrated) return
    const noteImportAccounts = updateAccounts(readAccounts(NOTE_IMPORT_KEY, true), accountFingerprint, enabled)
    localStorage.setItem(NOTE_IMPORT_KEY, JSON.stringify(noteImportAccounts))
    set({ noteImportAccounts })
  },
  setPrivateLinksEnabled: (accountFingerprint, enabled) => {
    if (!accountFingerprint || !get().hydrated) return
    const privateLinksAccounts = updateAccounts(readAccounts(PRIVATE_LINKS_KEY, true), accountFingerprint, enabled)
    localStorage.setItem(PRIVATE_LINKS_KEY, JSON.stringify(privateLinksAccounts))
    set({ privateLinksAccounts })
  },
  setSubtasksEnabled: (accountFingerprint, enabled) => {
    if (!accountFingerprint || !get().hydrated) return
    const subtasksAccounts = updateAccounts(readAccounts(SUBTASKS_KEY, true), accountFingerprint, enabled)
    localStorage.setItem(SUBTASKS_KEY, JSON.stringify(subtasksAccounts))
    set({ subtasksAccounts })
  },
  setTimeTrackingEnabled: (accountFingerprint, enabled) => {
    if (!accountFingerprint || !get().hydrated) return
    const timeTrackingAccounts = updateAccounts(readAccounts(TIME_TRACKING_KEY, true), accountFingerprint, enabled)
    localStorage.setItem(TIME_TRACKING_KEY, JSON.stringify(timeTrackingAccounts))
    set({ timeTrackingAccounts })
  },
  setPlanningEnabled: (accountFingerprint, enabled) => {
    if (!accountFingerprint || !get().hydrated) return
    const planningAccounts = updateAccounts(readAccounts(PLANNING_STORAGE_KEY, true), accountFingerprint, enabled)
    localStorage.setItem(PLANNING_STORAGE_KEY, JSON.stringify(planningAccounts))
    set({ planningAccounts })
  },
  setPlanningDisposition: (accountFingerprint, disposition) => {
    if (!accountFingerprint || !get().hydrated || !PLANNING_DISPOSITIONS.includes(disposition)) return
    const planningDispositions = { ...readDispositions(true), [accountFingerprint]: disposition }
    localStorage.setItem(PLANNING_DISPOSITION_STORAGE_KEY, JSON.stringify(planningDispositions))
    set({ planningDispositions })
  },
  setPlanningDuration: (accountFingerprint, minutes) => {
    if (!accountFingerprint || !get().hydrated || !isValidPlanningDuration(minutes)) return
    const planningDurations = { ...readDurations(true), [accountFingerprint]: minutes }
    localStorage.setItem(PLANNING_DURATION_STORAGE_KEY, JSON.stringify(planningDurations))
    set({ planningDurations })
  },
  setContactsMapMode: (accountFingerprint, mode) => {
    if (!accountFingerprint || !get().hydrated || (mode !== 'off' && !STORED_CONTACTS_MAP_MODES.includes(mode))) return
    // One write to this account's own key covers both choices; a failure leaves the stored and in-memory modes as they were.
    const key = CONTACTS_MAP_KEY_PREFIX + accountFingerprint
    if (mode === 'off') localStorage.removeItem(key)
    else localStorage.setItem(key, mode)
    set({ contactsMapModes: withContactsMapMode(get().contactsMapModes, accountFingerprint, mode === 'off' ? null : mode) })
  },
}))

export function contactsMapModeFor(state: Pick<ExperimentalState, 'hydrated' | 'contactsMapModes'>, accountFingerprint: string | null | undefined): ContactsMapMode {
  return (state.hydrated && accountFingerprint && state.contactsMapModes[accountFingerprint]) || 'off'
}

export function planningDurationFor(state: Pick<ExperimentalState, 'planningDurations'>, accountFingerprint: string | null | undefined): number {
  const minutes = accountFingerprint ? state.planningDurations[accountFingerprint] : undefined
  return isValidPlanningDuration(minutes) ? minutes : PLANNING_DURATION_DEFAULT
}

export function planningDispositionFor(state: Pick<ExperimentalState, 'planningDispositions'>, accountFingerprint: string | null | undefined): PlanningDisposition {
  return (accountFingerprint && state.planningDispositions[accountFingerprint]) || 'label'
}
