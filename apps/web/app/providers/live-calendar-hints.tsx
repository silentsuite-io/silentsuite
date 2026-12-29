'use client'

import { useEffect, useReducer, useRef, useSyncExternalStore, type RefObject } from 'react'
import { type SyncEngine, decodeMfaResponse as decodeMsgpack } from '@silentsuite/core'
import { openCalendarScope, useCalendarSession } from '@/app/lib/calendar-session'
import { isCurrentAccountEpoch } from '@/app/lib/account-epoch'
import { isAndroidOwnServer } from '@/app/lib/android-server-transport'
import { onSessionRotated, sessionRotationCount } from '@/app/lib/session-renewal'
import { canWriteCollection } from '@/app/lib/collection-access'
import { useCalendarListStore } from '@/app/stores/use-calendar-list-store'
import { useContactStore } from '@/app/stores/use-contact-store'
import { useEtebaseStore } from '@/app/stores/use-etebase-store'
import { useExperimentalStore } from '@/app/stores/use-experimental-store'
import { isFullRefreshPending, useSyncStore } from '@/app/stores/use-sync-store'

const protocol = 'silentsuite.hints.v1'

export function canRefreshVisibleTab(epoch: number, engine: SyncEngine) {
  return isCurrentAccountEpoch(epoch) && navigator.onLine && useSyncStore.getState().isOnline &&
    !isFullRefreshPending(epoch) && document.visibilityState === 'visible' &&
    !useContactStore.getState().fileImport && useEtebaseStore.getState().syncEngine === engine && !engine.isPaused()
}

function ordinaryDefault(state: ReturnType<typeof useCalendarListStore.getState>) {
  const calendar = state.calendars.find(c => c.id === state.defaultCalendarId)
  return calendar && (!calendar.birthdayMarker || calendar.birthdayMarker === 'none') && canWriteCollection(calendar) ? calendar.id : null
}

function admitted(state: ReturnType<typeof useEtebaseStore.getState>, uid: string | null): SyncEngine | null {
  return !!uid && state.domainLoadState.calendar === 'loaded' &&
    state.collections.calendar.some(c => c.uid === uid) ? state.syncEngine : null
}

export function LiveCalendarHints({ startupComplete }: { startupComplete: RefObject<boolean> }) {
  const session = useCalendarSession()
  const enabled = useExperimentalStore(s => !!session && s.hydrated && s.liveCalendarAccounts.includes(session.fingerprint))
  const uid = useCalendarListStore(ordinaryDefault)
  const engine = useEtebaseStore(s => admitted(s, uid))
  const online = useSyncStore(s => s.isOnline)
  const visible = useSyncExternalStore(subscribeVisibility, isVisible, () => false)
  // The page policy cannot change before a reload, so a blocked socket origin stays blocked for this page.
  const blocked = useRef(new Set<string>())
  const token = session?.account.authToken
  const [, rearm] = useReducer((n: number) => n + 1, 0)
  // A renewed session closes the scope below (its token changed); reconnect at once with a fresh ticket.
  const rotation = useSyncExternalStore(onSessionRotated, sessionRotationCount, () => 0)

  useEffect(() => {
    // On the user's own server Android carries requests but no socket: ordinary polling stays.
    if (isAndroidOwnServer() || !session || !token || !enabled || !online || !engine || !uid || !/^[\w-]+=*$/.test(uid) ||
        typeof WebSocket === 'undefined' || typeof AbortSignal.any !== 'function' || !visible) return
    const { origin, fingerprint } = session
    const socketOrigin = origin.replace(/^https:/, 'wss:')
    const scope = openCalendarScope(session, {
      write: false,
      enabled: () => session.account.authToken === token &&
        useExperimentalStore.getState().liveCalendarAccounts.includes(session.fingerprint) &&
        ordinaryDefault(useCalendarListStore.getState()) === uid && admitted(useEtebaseStore.getState(), uid) === engine,
      subscribe(check) {
        const unsubscribe = [useExperimentalStore.subscribe(check), useCalendarListStore.subscribe(check)]
        return () => unsubscribe.forEach(remove => remove())
      },
    })
    let socket: WebSocket | undefined
    let pending: ReturnType<typeof setTimeout> | undefined
    let retry: ReturnType<typeof setTimeout> | undefined
    let handshake: ReturnType<typeof setTimeout> | undefined
    let stopWaiting: (() => void) | undefined
    let pollAtHint = engine.pollGeneration
    let nextRead = 0
    let delay = 1000
    let opened = 0
    const refused = (event: SecurityPolicyViolationEvent) => {
      // A report-only policy lets the socket through, so only an enforced block counts.
      if (event.disposition !== 'enforce' || event.effectiveDirective !== 'connect-src') return
      try {
        if (new URL(event.blockedURI).origin === socketOrigin) block()
      } catch {
        // Reports for inline or eval sources carry no URL.
      }
    }
    function block() {
      blocked.current.add(socketOrigin)
      clearTimeout(retry)
    }
    const current = () => !scope.signal.aborted && startupComplete.current &&
      canRefreshVisibleTab(session.epoch, engine) && engine.canCatchUp() &&
      engine.getStatus() === 'synced' && useSyncStore.getState().syncStatus === 'synced'
    const changed = () => {
      pollAtHint = engine.pollGeneration
      if (pending || stopWaiting || scope.signal.aborted) return
      pending = setTimeout(() => {
        pending = undefined
        const generation = pollAtHint
        if (engine.pollGeneration !== generation) return
        // An in-flight read can predate the change. Keep one follow-up only on success.
        if (engine.getStatus() === 'syncing') {
          stopWaiting = engine.onStatusChange((status, restored) => {
            if (status === 'syncing') return
            stopWaiting?.()
            stopWaiting = undefined
            if (status === 'synced' && !restored) changed()
          })
        } else if (current()) {
          nextRead = Date.now() + 2000
          useSyncStore.getState().simulateSyncCycle('foreground', () => current() && engine.pollGeneration === generation)
        }
      }, Math.max(250, nextRead - Date.now()))
    }
    function disconnect() {
      stopWaiting?.()
      stopWaiting = undefined
      clearTimeout(handshake)
      clearTimeout(pending)
      pending = undefined
      const previous = socket
      socket = undefined
      previous?.close()
      useExperimentalStore.setState({ liveCalendarConnected: null })
    }
    function reconnect() {
      if (scope.signal.aborted || !isVisible()) return
      if (opened && Date.now() - opened > 30_000) delay = 1000
      opened = 0
      retry = setTimeout(() => void connect(), delay * (1 + Math.random()))
      delay = Math.min(delay * 2, 60_000)
    }
    async function connect() {
      try {
        scope.assertCurrent()
        if (!isVisible() || blocked.current.has(socketOrigin)) return
        const signal = AbortSignal.any([scope.signal, AbortSignal.timeout(10_000)])
        const response = await fetch(origin + '/api/v1/collection/' + uid + '/item/subscription-ticket/', {
          method: 'POST', credentials: 'omit', cache: 'no-store', redirect: 'error', referrerPolicy: 'no-referrer',
          headers: { Authorization: 'Token ' + token, Accept: 'application/msgpack', 'Content-Type': 'application/msgpack' },
          signal,
        })
        if (response.redirected) return
        if (response.status !== 200) {
          // A server without Redis returns 501. Leave unsupported and refused sessions on ordinary polling.
          if (response.status === 501) useExperimentalStore.setState({ liveCalendarUnsupported: fingerprint })
          if (response.status >= 500 && response.status !== 501) reconnect()
          return
        }
        const body = decodeMsgpack(new Uint8Array(await response.arrayBuffer()))
        scope.assertCurrent()
        if (signal.aborted || !isVisible() || !body || typeof body !== 'object' ||
            !('ticket' in body) || typeof body.ticket !== 'string' || !/^[\w-]{43}=?$/.test(body.ticket)) return
        const ws = new WebSocket(socketOrigin + '/api/v1/ws/hints/v1/',
          [protocol, 'ticket.' + body.ticket.replace(/=$/, '')])
        socket = ws
        handshake = setTimeout(() => ws.close(), 10_000)
        ws.onopen = () => {
          if (socket !== ws) return
          clearTimeout(handshake)
          if (ws.protocol !== protocol) return disconnect()
          opened = Date.now()
          useExperimentalStore.setState({ liveCalendarConnected: fingerprint, liveCalendarUnsupported: null })
          if (delay > 1000) changed()
        }
        ws.onmessage = event => {
          if (socket !== ws) return
          if (!opened || ws.protocol !== protocol || event.data !== 'changed') return disconnect()
          changed()
        }
        ws.onclose = event => {
          if (socket !== ws) return
          disconnect()
          if (event.code !== 1008) reconnect()
        }
      } catch (error) {
        // Never forward transport errors: they can include handshake details.
        if (error instanceof DOMException && error.name === 'SecurityError') block()
        else if (!scope.signal.aborted) reconnect()
      }
    }
    document.addEventListener('securitypolicyviolation', refused)
    scope.signal.addEventListener('abort', () => {
      document.removeEventListener('securitypolicyviolation', refused)
      clearTimeout(retry)
      disconnect()
      // A token rotated in place changes no store value, so render again to start over with the new token.
      if (session.account.authToken !== token) rearm()
    })
    void connect()
    return scope.close
  }, [session, token, enabled, uid, engine, online, visible, startupComplete, rotation])
  return null
}

function subscribeVisibility(check: () => void) {
  document.addEventListener('visibilitychange', check)
  return () => document.removeEventListener('visibilitychange', check)
}

function isVisible() {
  return document.visibilityState === 'visible'
}
