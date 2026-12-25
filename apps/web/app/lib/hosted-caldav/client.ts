'use client'

import { useSyncExternalStore } from 'react'
import { fetchWithSessionRenewal } from '@/app/lib/session-renewal'
import { z } from 'zod'
import { isAndroidBundle } from '@/app/lib/android-bundle'
import { androidCalendarsEnabled, subscribeAndroidCalendars } from './android'
import { isIOSStore } from '@/app/lib/ios-store'
import { openCalendarScope, useCalendarSession } from '../calendar-session'
import { useAuthStore } from '@/app/stores/use-auth-store'

const PREFIX = 'silentsuite-connected-caldav-v1:'
const CHANGED = 'silentsuite-hosted-calendars-changed'

// Reuse the signed-in native session and its account fences.
export function useHostedSession() {
  const session = useCalendarSession()
  return isIOSStore ? null : session
}
export type HostedSession = NonNullable<ReturnType<typeof useHostedSession>>

// Only the Android app has a switch. Elsewhere nothing is connected until the user connects it.
function optedIn(session: HostedSession) {
  return !isAndroidBundle || androidCalendarsEnabled(session.fingerprint)
}

function subscribePreference(change: () => void) {
  return isAndroidBundle ? subscribeAndroidCalendars(change) : () => undefined
}

export function useHostedEnabled(session: HostedSession | null) {
  return useSyncExternalStore(subscribePreference, () => !!session && optedIn(session), () => false)
}

/** Whether this browser last saw connected calendars, so that a failed first check is worth telling the user. */
export function hadConnections(session: HostedSession) {
  try { return localStorage.getItem(PREFIX + session.fingerprint) === 'on' }
  catch { return false }
}

export function rememberConnections(session: HostedSession, connected: boolean) {
  try {
    if (connected) localStorage.setItem(PREFIX + session.fingerprint, 'on')
    else localStorage.removeItem(PREFIX + session.fingerprint)
  } catch { /* Storage is unavailable. */ }
}

function changeChannel() {
  try { return new BroadcastChannel(CHANGED) } catch { return null }
}

export function subscribeHostedChanges(change: (sourceId?: string) => void) {
  const channel = changeChannel()
  const local = (event: Event) => change((event as CustomEvent<string>).detail)
  if (channel) channel.onmessage = event => change(event.data)
  window.addEventListener(CHANGED, local)
  return () => {
    channel?.close()
    window.removeEventListener(CHANGED, local)
  }
}

export function notifyHostedChanges(sourceId?: string) {
  window.dispatchEvent(new CustomEvent(CHANGED, { detail: sourceId }))
  const channel = changeChannel()
  channel?.postMessage(sourceId ?? null)
  channel?.close()
}

export const identifier = z.string().regex(/^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/)
export const rights = z.array(z.enum(['read', 'create', 'update', 'delete'])).max(4)
const timestamp = z.iso.datetime({ offset: true }).nullable()
const source = z.object({
  sourceId: identifier, epoch: z.int().positive(), revision: z.int().nonnegative(),
  state: z.string().max(24), validUntil: timestamp, lastSuccess: timestamp, nextPoll: timestamp,
  stale: z.boolean(), pending: z.int().nonnegative(), atCapacity: z.boolean(),
  label: z.string().max(256).nullable(), capabilities: rights, rights,
})
export type HostedSource = z.infer<typeof source>
export type HostedRight = HostedSource['rights'][number]

export class HostedError extends Error {
  constructor(readonly status: number) { super('Calendar connection request failed') }
}

async function readResponse(response: Response) {
  const reader = response.body?.getReader()
  if (!reader) throw new HostedError(0)
  const decoder = new TextDecoder('utf-8', { fatal: true })
  let size = 0
  let text = ''
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) return JSON.parse(text + decoder.decode()) as unknown
      size += value.byteLength
      if (size > 2 * 1024 * 1024) throw new HostedError(0)
      text += decoder.decode(value, { stream: true })
    }
  } catch {
    void reader.cancel().catch(() => undefined)
    throw new HostedError(0)
  }
}

const sourceAction = /^\/sources\/([0-9a-f-]+)\/(pause|resume|disconnect|reauthorize|changes|operations|operation-status)$/

export function openHostedScope(session: HostedSession, permission: 'read' | 'write' | 'manage') {
  const owner = openCalendarScope(session, {
    write: permission === 'write',
    enabled: () => permission === 'manage' || optedIn(session),
    subscribe: subscribePreference,
  })
  const { assertCurrent, close } = owner
  async function post<T>(path: string, body: unknown, schema: z.ZodType<T>, expectedStatus = 200): Promise<T> {
    assertCurrent()
    const match = sourceAction.exec(path)
    const action = match ? match[2] : path.slice(1)
    if (match ? !identifier.safeParse(match[1]).success : !['/discover', '/discovery', '/connect', '/sources'].includes(path)) {
      throw new HostedError(0)
    }
    const token = session.account.authToken
    if (!token || !/^[a-zA-Z0-9]{40}$/.test(token)) throw new HostedError(401)
    const allowed = permission === 'manage' ? ['sources', 'pause', 'disconnect'] : ['sources', 'changes', 'operation-status']
    if (permission !== 'write' && !allowed.includes(action!)) throw new HostedError(403)
    if (permission === 'manage' && action !== 'sources' && !useAuthStore.getState().canWrite()) throw new HostedError(403)
    const controller = new AbortController()
    const abort = () => controller.abort()
    owner.signal.addEventListener('abort', abort)
    const timer = setTimeout(abort, 20_000)
    try {
      const response = await fetchWithSessionRenewal(session.account, (current) => fetch(session.origin + '/api/v1/hosted-caldav' + path, {
        method: 'POST', credentials: 'omit', cache: 'no-store', redirect: 'error', referrerPolicy: 'no-referrer',
        headers: { Authorization: 'Token ' + current, 'Content-Type': 'application/json', Accept: 'application/json' },
        body: JSON.stringify(body), signal: controller.signal,
      }))
      assertCurrent()
      if (response.status !== expectedStatus) throw new HostedError(response.status)
      const parsed = schema.safeParse(await readResponse(response))
      assertCurrent()
      if (!parsed.success || controller.signal.aborted) throw new HostedError(0)
      return parsed.data
    } catch (error) {
      assertCurrent()
      throw error instanceof HostedError ? error : new HostedError(0)
    } finally {
      clearTimeout(timer)
      owner.signal.removeEventListener('abort', abort)
    }
  }
  return { signal: owner.signal, assertCurrent, close, post }
}

export type HostedScope = ReturnType<typeof openHostedScope>

export function listSources(scope: HostedScope) {
  return scope.post('/sources', {}, z.object({ enabled: z.boolean(), sources: z.array(source).max(8) }))
}
