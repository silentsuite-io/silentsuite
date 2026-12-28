'use client'

import { useSyncExternalStore } from 'react'
import { isAndroidBundle } from './android-bundle'
import type { AndroidAccountSettings, AndroidSettingsResult } from './android-settings-channel'
import { AccountBoundaryChangedError, getAccountEpoch, isCurrentAccountEpoch } from './account-epoch'

type WebDomain = 'calendar' | 'tasks' | 'contacts'
type Presentation = Pick<AndroidSettingsResult<'readPresentation'>, WebDomain>
const domains: readonly WebDomain[] = ['calendar', 'tasks', 'contacts']
const allVisible: Presentation = { calendar: true, tasks: true, contacts: true }
let current = allVisible
let publishedEpoch = -1
let revision = 0
const listeners = new Set<() => void>()
type WritableDomain = WebDomain | 'notes'
const paused = new Map<WritableDomain, number>()
const active = new Map<string, Set<Promise<unknown>>>()
let notesPresentationVersion = 0
let notesUnverified = false
let settlingWebNotes = false
let notesOwner: { epoch: number; readFingerprint: () => string | null } | null = null

// Only a committed web home receives the native binding. Never persist it in
// the profile it protects or expose it in the general presentation snapshot.
let offlineOwner: { epoch: number; binding: string; fingerprint: () => string | null } | null = null

export function publishAndroidOfflineBinding(binding: string | undefined, fingerprint: () => string | null) {
  offlineOwner = binding ? { epoch: getAccountEpoch(), binding, fingerprint } : null
}

export function androidOfflineBinding(fingerprint: string) {
  return offlineOwner && isCurrentAccountEpoch(offlineOwner.epoch) && offlineOwner.fingerprint() === fingerprint
    ? offlineOwner.binding : null
}

function subscribe(listener: () => void) {
  listeners.add(listener)
  return () => { listeners.delete(listener) }
}

// Only the protected Android shell supplies this proof after reading the native
// presentation. The reader ties it to the SDK session as soon as it is restored.
export function publishAndroidNotesOwner(
  owner: AndroidSettingsResult<'readPresentation'>['notesEditor'],
  readFingerprint: () => string | null,
  fromVersion = notesPresentationVersion,
) {
  if (fromVersion !== notesPresentationVersion || (owner === 'web' && settlingWebNotes)) return
  const epoch = getAccountEpoch()
  if (owner === 'web' && notesOwner?.epoch === epoch && notesOwner.readFingerprint === readFingerprint) return
  if (owner !== 'web' && !notesOwner) return
  notesOwner = owner === 'web' ? { epoch, readFingerprint } : null
  for (const listener of listeners) listener()
}

export function androidNotesPresentationVersion() {
  return notesPresentationVersion
}

// Keep the admitted proof for in-flight work and for holding drafts. New writes
// wait for a fresh native read before using it again.
export function setAndroidNotesUnverified(value: boolean) {
  notesUnverified = value
}

export async function settleRevokedAndroidNotes(settle: () => Promise<void>): Promise<void> {
  settlingWebNotes = true
  notesPresentationVersion++
  publishAndroidNotesOwner('native', () => null)
  try {
    await settle()
  } finally {
    notesPresentationVersion++
    settlingWebNotes = false
    window.dispatchEvent(new Event('focus'))
  }
}

function androidNotesFingerprint() {
  return notesOwner && isCurrentAccountEpoch(notesOwner.epoch) ? notesOwner.readFingerprint() : null
}

export function useAndroidNotesVisible() {
  return useSyncExternalStore(subscribe, () => isAndroidBundle && !!androidNotesFingerprint(), () => false)
}

let unsyncedNotesEpoch = -1

/** Text from the old Android editor still waits on this device, to be sent or reviewed. */
export function publishAndroidUnsyncedNotes(value: boolean) {
  const next = value ? getAccountEpoch() : -1
  if (next === unsyncedNotesEpoch) return
  unsyncedNotesEpoch = next
  for (const listener of listeners) listener()
}

export function useAndroidUnsyncedNotes() {
  return useSyncExternalStore(subscribe, () => isAndroidBundle && isCurrentAccountEpoch(unsyncedNotesEpoch), () => false)
}

export function captureAndroidNotesAccess(type: string, fingerprint?: string) {
  if (!isAndroidBundle || type !== 'notes') return () => true
  const proof = notesOwner
  const admitted = androidNotesFingerprint()
  return () => !!admitted && (fingerprint === undefined || fingerprint === admitted)
    && proof === notesOwner && androidNotesFingerprint() === admitted
}

export function assertAndroidNotesAccess(current: () => boolean) {
  if (!current()) throw new AccountBoundaryChangedError()
}

export function androidPresentationRevision() {
  return revision
}

export function publishAndroidPresentation(next: Presentation, fromRevision = revision) {
  if (fromRevision !== revision) return
  const epoch = getAccountEpoch()
  if (publishedEpoch === epoch && domains.every(type => current[type] === next[type])) return
  publishedEpoch = epoch
  revision++
  current = { calendar: next.calendar, tasks: next.tasks, contacts: next.contacts }
  for (const listener of listeners) listener()
}

export function publishAndroidIntegrations(integrations: AndroidAccountSettings['integrations']) {
  publishAndroidPresentation({
    calendar: integrations.calendar.mode !== 'androidOnly',
    // Android shows Tasks here until a task app can take over. Only its own read tells when; do not hide them first.
    tasks: integrations.tasks.mode !== 'androidOnly' || (current.tasks && integrations.tasks.availability !== 'ready'),
    contacts: integrations.contacts.mode !== 'androidOnly',
  })
}

export function useAndroidPresentation() {
  return useSyncExternalStore(subscribe, () => isAndroidBundle ? current : allVisible, () => allVisible)
}

export function androidPageDomain(pathname: string): WebDomain | undefined {
  return domains.find(domain => pathname === '/' + domain || pathname.startsWith('/' + domain + '/'))
}

export function androidDomainVisible(type: string): boolean {
  if (!isAndroidBundle) return true
  if (type === 'notes') return !!androidNotesFingerprint()
  if (!domains.includes(type as WebDomain)) return true
  // The protected shell publishes the device snapshot before mounting the data provider.
  if (publishedEpoch < 0) return true
  return isCurrentAccountEpoch(publishedEpoch) && current[type as WebDomain]
}

export function androidDomainCanWrite(type: string): boolean {
  if (!isAndroidBundle) return true
  return androidDomainVisible(type) && !paused.has(type as WritableDomain) && (type !== 'notes' || !notesUnverified)
}

export function runAndroidDomainWrite<T>(type: string, refused: T, write: () => Promise<T>): Promise<T> {
  return runWhileAllowed(type, androidDomainCanWrite(type), refused, write)
}

/**
 * For changes sent straight to the server that never touch this page's own items: a collection's
 * name, members or existence, or an older version put back. They also work while Android keeps the
 * type's items, but still wait out a running switch. Notes keep their owner check.
 */
export function runAndroidCollectionWrite<T>(type: string, refused: T, write: () => Promise<T>): Promise<T> {
  const allowed = type === 'notes' ? androidDomainCanWrite(type)
    : !paused.has(type as WritableDomain) && (publishedEpoch < 0 || isCurrentAccountEpoch(publishedEpoch))
  return runWhileAllowed(type, allowed, refused, write)
}

function runWhileAllowed<T>(type: string, allowed: boolean, refused: T, write: () => Promise<T>): Promise<T> {
  if (!isAndroidBundle || (type !== 'notes' && !domains.includes(type as WebDomain))) return write()
  if (!allowed) return Promise.resolve(refused)
  const pending = active.get(type) ?? new Set<Promise<unknown>>()
  active.set(type, pending)
  const epoch = getAccountEpoch()
  const notesAccess = captureAndroidNotesAccess(type)
  const operation = Promise.resolve().then(() => isCurrentAccountEpoch(epoch) && notesAccess() ? write() : refused)
  pending.add(operation)
  return operation.finally(() => {
    pending.delete(operation)
    if (pending.size === 0) active.delete(type)
  })
}

export function pauseAndroidDomainWrites(type: WritableDomain) {
  paused.set(type, (paused.get(type) ?? 0) + 1)
  return {
    drained: Promise.allSettled(active.get(type) ?? []),
    resume: () => {
      const remaining = (paused.get(type) ?? 1) - 1
      if (remaining === 0) paused.delete(type)
      else paused.set(type, remaining)
    },
  }
}

export async function changeAndroidIntegration<T>(type: WritableDomain, change: () => Promise<T>): Promise<T> {
  const writes = pauseAndroidDomainWrites(type)
  try {
    await writes.drained
    return await change()
  } finally {
    writes.resume()
  }
}
