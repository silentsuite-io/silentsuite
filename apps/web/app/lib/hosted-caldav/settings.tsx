'use client'

import { useCallback, useEffect, useRef, useState, type FormEvent } from 'react'
import { z } from 'zod'
import { isAndroidBundle } from '@/app/lib/android-bundle'
import { useAuthStore } from '@/app/stores/use-auth-store'
import { useHydratedNativeAccount } from '../calendar-session'
import { verifiedNativeOrigin } from '../native-origin'
import { useOwnServerLacks } from '../own-server-feature'
import {
  HostedError, listSources, notifyHostedChanges, openHostedScope,
  setHostedEnabled, useHostedEnabled, useHostedSession, type HostedScope, type HostedSession, type HostedSource,
} from './client'
import { identifier, rights } from './fields'

const button = 'rounded-md border border-[rgb(var(--border))] px-3 py-2 text-sm disabled:opacity-50'
const primary = button + ' bg-[rgb(var(--primary-strong))] text-white'
const field = button + ' mt-1 block w-full min-w-0 bg-[rgb(var(--background))]'
const muted = 'text-sm text-[rgb(var(--muted))]'
const candidate = z.object({ candidateId: identifier, label: z.string().min(1).max(256), rights })
const discoveryMessages = {
  login: 'The provider rejected your login. Check your username and app password.',
  address: 'No CalDAV service found at this address. Check the address at your provider.',
  private: 'Use a public CalDAV address. SilentSuite can’t connect to a private network.',
  unsupported: 'This provider or address isn’t supported. Use a public HTTPS CalDAV address on port 443.',
  unavailable: 'The provider didn’t return a usable response. Check the address or try again later.',
  empty: 'No readable calendars found.',
}
const discovery = z.object({ reason: z.string().optional(), state: z.enum(['pending', 'failed', 'ready']), candidates: z.array(candidate).max(64) })
const transition = z.object({ epoch: z.int().positive(), state: z.enum(['paused', 'initializing']) })
type Choice = { candidateId: string; consent: 'read' | 'write' }
type Review = { discoveryId: string; candidates: z.infer<typeof candidate>[]; selections: Choice[]; requestId: string }

export function ConnectedCalendarsSetting() {
  const account = useHydratedNativeAccount()
  if (!account || !verifiedNativeOrigin(account.serverUrl)) return null
  return <AccountSetting />
}

async function askSources(session: HostedSession) {
  const scope = openHostedScope(session, 'manage')
  try { await listSources(scope) }
  finally { scope.close() }
}

function AccountSetting() {
  const session = useHostedSession()
  const enabled = useHostedEnabled(session)
  const lacks = useOwnServerLacks(session, askSources)
  const [failed, setFailed] = useState(false)
  const [open, setOpen] = useState(false)
  useEffect(() => {
    const followLink = () => {
      if (window.location.hash === '#caldav-connections') setOpen(true)
    }
    followLink()
    window.addEventListener('hashchange', followLink)
    return () => window.removeEventListener('hashchange', followLink)
  }, [])
  // A switch that is already on stays, so it can be turned off.
  if (!session || (lacks && !enabled)) return null
  return <div id="caldav-connections" className="space-y-3 rounded-lg border border-[rgb(var(--border))] bg-[rgb(var(--surface))] p-4">
    {!isAndroidBundle && <>
    <div className="flex items-center justify-between gap-4">
      <label htmlFor="connected-calendars" className="font-medium">Connected calendars</label>
      <input id="connected-calendars" type="checkbox" role="switch" checked={enabled} aria-describedby="connected-help"
        className="h-5 w-5 shrink-0 accent-emerald-600" onChange={() => {
          try { setHostedEnabled(session, !enabled); setFailed(false) }
          catch { setFailed(true) }
        }} />
    </div>
    <p id="connected-help" className={muted}>Show CalDAV calendars on this device. Turning this off clears local copies. Server sync continues until you pause or disconnect.</p>
    {failed && <p role="alert">Could not save this setting.</p>}
    </>}
    <button type="button" className={button} aria-expanded={open} onClick={() => setOpen(!open)}>
      {open ? 'Close connections' : 'Manage CalDAV connections'}
    </button>
    {open && <Connections key={JSON.stringify([session.epoch, session.userId, session.fingerprint, enabled])} session={session} enabled={enabled} />}
  </div>
}

const stateNames: Record<string, string> = {
  initializing: 'Starting sync', active: 'Syncing', paused: 'Paused', expired: 'Expired',
  unavailable: 'Unavailable', unauthorized: 'Sign in again', uncertain: 'Checking calendar', disconnecting: 'Disconnecting',
}

function failure(error: unknown) {
  const status = error instanceof HostedError ? error.status : 0
  if (status === 401) return 'Sign in again to manage calendars.'
  if (status === 403) return 'You don’t have access to make this change.'
  if (status === 409) return 'The connection changed or already exists. Refresh and check your calendars.'
  if (status === 413) return 'The calendar limit has been reached.'
  if (status === 429 && error instanceof HostedError && error.retryAfter) {
    const minutes = Math.ceil(error.retryAfter / 60)
    return `Too many requests. Try again in ${minutes} ${minutes === 1 ? 'minute' : 'minutes'}.`
  }
  if (status === 429) return 'Too many requests. Please try again later.'
  if (status === 400) return 'Check the CalDAV address and login details.'
  return 'Could not confirm the result. Check your connection and refresh.'
}

function IncompleteCalendar({ issue }: { issue: NonNullable<HostedSource['overflow']> }) {
  return <div role="status" className="space-y-1 break-words">
    <p>{issue.blocked ? 'Sync couldn’t update this calendar.' : 'Some events are missing. This copy is read-only.'}</p>
    {issue.oversized > 0 && <p>{issue.oversized === 1 ? 'One file exceeds' : issue.oversized + ' files exceed'} the 1 MiB limit.</p>}
    {issue.excess > 0 && <p>{issue.excess === 1 ? 'One file is' : issue.excess + ' files are'} over the 2,000-file limit.</p>}
    {issue.fileLabel && <p>Check <bdi>{issue.fileLabel}</bdi> at your provider.</p>}
    <p>Sharing is paused until a complete sync succeeds.</p>
  </div>
}

function Connections({ session, enabled }: { session: HostedSession; enabled: boolean }) {
  const canWrite = useAuthStore((s) => s.canWrite())
  const [status, setStatus] = useState<Awaited<ReturnType<typeof listSources>>>()
  const [setup, setSetup] = useState<HostedSource | 'new'>()
  const [confirm, setConfirm] = useState<HostedSource>()
  const [busy, setBusy] = useState(false)
  const [message, setMessage] = useState('')
  const [error, setError] = useState('')
  const active = useRef<HostedScope | null>(null)

  const load = useCallback(async (action?: 'pause' | 'resume' | 'disconnect', source?: HostedSource) => {
    if (active.current) return
    const scope = openHostedScope(session, action === 'resume' ? 'write' : 'manage')
    active.current = scope
    setBusy(true)
    setError('')
    setMessage('')
    setConfirm(undefined)
    setSetup(undefined)
    try {
      if (source && action) {
        const path = '/sources/' + source.sourceId + '/' + action
        const body = { epoch: source.epoch }
        if (action === 'disconnect') {
          const result = await scope.post(path, body, z.object({ state: z.enum(['disconnected', 'disconnecting']), unknown: z.boolean() }))
          setMessage(result.state === 'disconnecting'
            ? 'Disconnecting. Refresh in a minute to check the result.'
            : result.unknown ? 'Disconnected. Check the provider for changes that may have gone through.' : 'Disconnected.')
        } else {
          await scope.post(path, body, transition)
        }
        setStatus(undefined)
        notifyHostedChanges(source.sourceId)
      }
      const result = await listSources(scope)
      scope.assertCurrent()
      setStatus(result)
    } catch (caught) {
      if (active.current === scope) {
        setStatus(undefined)
        setError(!action && caught instanceof HostedError && caught.status === 404
          ? 'Connected calendars are unavailable on this server.' : failure(caught))
      }
    } finally {
      scope.close()
      if (active.current === scope) { active.current = null; setBusy(false) }
    }
  }, [session])

  useEffect(() => {
    void load()
    return () => { active.current?.close(); active.current = null }
  }, [load])

  const cancel = useCallback(() => setSetup(undefined), [])
  if (enabled && setup && canWrite && status?.enabled) return <Connect session={session}
    target={setup === 'new' ? undefined : setup} remaining={8 - status.sources.length}
    done={() => { notifyHostedChanges(); void load() }} cancel={cancel} />

  return <div className="space-y-3 text-sm">
    {status && !status.enabled && <p>{status.premiumRequired
      ? 'You need Premium to sync connected calendars.'
      : 'Calendar sync is unavailable.'}{canWrite ? ' You can still disconnect calendars.' : ' This account is read-only.'}</p>}
    {status?.sources.map((source) => {
      const label = source.label || 'Calendar ' + source.sourceId.slice(0, 8)
      const paused = source.state === 'paused'
      let state = stateNames[source.state] ?? 'Needs attention'
      if (source.state === 'initializing' && source.progress) state = 'First sync in progress'
      if (source.state === 'initializing' && source.syncIssue) state = 'Sync interrupted'
      return <div key={source.sourceId} className="space-y-2 border-t border-[rgb(var(--border))] pt-3">
        <p className="break-words font-medium"><bdi>{label}</bdi></p>
        <p className={muted}>{!status.enabled ? 'Unavailable' : source.state === 'active' && source.stale ? 'Out of date' : state}
          {source.lastSuccess && ' · Last synced ' + new Date(source.lastSuccess).toLocaleString()}
          {source.pending > 0 && ' · ' + source.pending + ' pending'}
        </p>
        {status.enabled && !source.overflow && source.state === 'initializing' && <>
          {source.progress && <p role="status">{source.progress.done} of {source.progress.total} calendar files checked. Refresh to see progress.</p>}
          {source.syncIssue && <p>{source.syncIssue === 'unsupported'
            ? 'Sync stopped because the calendar is too large or contains unsupported data.'
            : 'Couldn’t finish syncing with the provider.'}
            {source.nextPoll && ' Next attempt after ' + new Date(source.nextPoll).toLocaleString() + '.'}
          </p>}
        </>}
        {status.enabled && source.overflow && <IncompleteCalendar issue={source.overflow} />}
        {source.atCapacity && <p>Change history is full. Disconnect and reconnect to make edits again.</p>}
        {canWrite && (confirm === source ? <div className="space-y-2">
          <p>Disconnect <bdi>{label}</bdi>? SilentSuite deletes this connection, its credentials and stored events. Events at your provider stay there. Pending edits may be lost.</p>
          <div className="flex flex-wrap gap-2">
            <button type="button" className={button} onClick={() => setConfirm(undefined)}>Cancel</button>
            <button type="button" className={primary} onClick={() => void load('disconnect', source)}>Confirm disconnect</button>
          </div>
        </div> : <div className="flex flex-wrap gap-2">
          {status.enabled && (source.state === 'active' || source.state === 'initializing' || source.state === 'uncertain' || (paused && enabled)) &&
            <button type="button" className={button} disabled={busy} onClick={() => void load(paused ? 'resume' : 'pause', source)}>{paused ? 'Resume' : 'Pause'}</button>}
          {status.enabled && enabled && source.state !== 'disconnecting' && source.label && <button type="button" className={button} disabled={busy}
            onClick={() => setSetup(source)}>Reauthorize</button>}
          {source.state === 'disconnecting' ? <p role="status">Disconnecting. Refresh to check progress.</p> : (
            <button type="button" className={button} disabled={busy} onClick={() => setConfirm(source)}>Disconnect</button>
          )}
        </div>)}
      </div>
    })}
    {status?.enabled && !status.sources.length && <p>No connected calendars.</p>}
    <div className="flex flex-wrap gap-2">
      {enabled && status?.enabled && canWrite && status.sources.length < 8 &&
        <button type="button" className={primary} disabled={busy} onClick={() => setSetup('new')}>Connect CalDAV</button>}
      <button type="button" className={button} disabled={busy} onClick={() => void load()}>Refresh</button>
    </div>
    {message && <p role="status">{message}</p>}
    {error && <p role="alert">{error}</p>}
  </div>
}

function Connect({ session, target, remaining, done, cancel }: {
  session: HostedSession; target?: HostedSource; remaining: number; done: () => void; cancel: () => void
}) {
  const active = useRef<HostedScope | null>(null)
  const endpoint = useRef<HTMLInputElement>(null)
  const username = useRef<HTMLInputElement>(null)
  const password = useRef<HTMLInputElement>(null)
  const [consent, setConsent] = useState(false)
  const [review, setReview] = useState<Review>()
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')

  useEffect(() => {
    const clear = () => {
      active.current?.close()
      active.current = null
      if (password.current) password.current.value = ''
    }
    const hide = () => { clear(); cancel() }
    window.addEventListener('pagehide', hide)
    return () => { window.removeEventListener('pagehide', hide); clear() }
  }, [session, cancel])

  async function submit(event: FormEvent) {
    event.preventDefault()
    if (active.current || (review ? !review.selections.length : !consent)) return
    const scope = openHostedScope(session, 'write')
    active.current = scope
    setBusy(true)
    setError('')
    try {
      if (review) {
        const { requestId, discoveryId, selections } = review
        if (target) {
          await scope.post('/sources/' + target.sourceId + '/reauthorize',
            { epoch: target.epoch, discoveryId, ...selections[0] }, transition)
        } else {
          await scope.post('/connect', { requestId, discoveryId, selections },
            z.object({ sourceIds: z.array(identifier).length(selections.length) }))
        }
        scope.assertCurrent()
        done()
        return
      }
      const url = endpoint.current!.value.trim()
      if (!/^https:\/\/[^/@?#\s\\]+(\/[^?#\s\\]*)?$/.test(url)) {
        setError('Use an HTTPS CalDAV address without credentials or a query string.')
        return
      }
      let parsed: URL
      try { parsed = new URL(url) } catch {
        setError('Check the CalDAV address and port.')
        return
      }
      const { hostname, port } = parsed
      if (['www.google.com', 'calendar.google.com', 'apidata.googleusercontent.com'].includes(hostname)) {
        setError('Google Calendar needs Google sign-in. SilentSuite doesn’t support it here.')
        return
      }
      if (!hostname.includes('.') || /^\d+\.\d+\.\d+\.\d+$/.test(hostname) || hostname.endsWith('.local')) {
        setError('Use a public CalDAV hostname. Private networks and IP addresses aren’t supported.')
        return
      }
      if (port) { setError(discoveryMessages.unsupported); return }
      const pending = scope.post('/discover', {
        endpoint: url, username: username.current!.value, appPassword: password.current!.value, consent: true,
      }, z.object({ discoveryId: identifier }), 202)
      password.current!.value = ''
      setConsent(false)
      const { discoveryId } = await pending
      const deadline = Date.now() + 300_000
      while (Date.now() < deadline) {
        const result = await scope.post('/discovery', { discoveryId }, discovery)
        if (result.state === 'failed') {
          const reason = result.reason
          if (!reason || !Object.hasOwn(discoveryMessages, reason)) break
          setError(discoveryMessages[reason as keyof typeof discoveryMessages])
          return
        }
        if (result.state === 'ready') {
          const candidates = result.candidates.filter((item) => item.rights.includes('read'))
          if (!candidates.length) { setError('No readable calendars found.'); return }
          setReview({ discoveryId, candidates, selections: [], requestId: crypto.randomUUID() })
          return
        }
        await new Promise((resolve) => setTimeout(resolve, 3000))
        scope.assertCurrent()
      }
      setError('Could not find calendars. Check your CalDAV address and app password.')
    } catch (caught) {
      if (active.current === scope) setError(caught instanceof HostedError && caught.status === 404
        ? 'This request expired. Cancel and start again.' : failure(caught))
    } finally {
      scope.close()
      if (active.current === scope) { active.current = null; setBusy(false) }
    }
  }

  const repeatedNames = review && new Set(review.candidates.map((item) => item.label)).size !== review.candidates.length
  return <form className="space-y-3 text-sm" autoComplete="off" onSubmit={submit}>
    {target && <p className="font-medium">Reauthorize <bdi>{target.label}</bdi></p>}
    <fieldset disabled={busy} className="min-w-0 space-y-3">
      {!review ? <>
        <p>SilentSuite needs your CalDAV login to find calendars. Its server can read your login and the calendars you connect. These calendars have no end-to-end encryption.</p>
        <p>Sync continues after sign-out until you pause or disconnect. Disconnecting leaves events at your provider.</p>
        <label className="block">CalDAV address
          <input ref={endpoint} className={field} type="url" required maxLength={1024} autoComplete="off"
            placeholder="https://calendar.example.com/" onChange={() => setConsent(false)} />
        </label>
        <label className="block">Username
          <input ref={username} className={field} required maxLength={1024} autoComplete="off" autoCapitalize="none"
            spellCheck={false} onChange={() => setConsent(false)} />
        </label>
        <label className="block">App password
          <input ref={password} className={field} required type="password" maxLength={1024} autoComplete="new-password"
            onChange={() => setConsent(false)} />
        </label>
        <label className="flex items-start gap-2">
          <input className="mt-1" type="checkbox" required checked={consent} onChange={(e) => setConsent(e.target.checked)} />
          Send my login to SilentSuite to find calendars at this provider.
        </label>
      </> : <>
        <p>{target ? 'Choose the same calendar to restart sync.' : 'Choose which calendars to sync.'} SilentSuite stores the login and selected calendars until you disconnect. Sync continues after sign-out.</p>
        {repeatedNames && <p>Some calendars have the same name. Numbers show their order in this list. If you’re unsure, rename them at your provider and try again.</p>}
        {!target && review.selections.length >= remaining && <p role="status">You can connect up to 8 calendars. Deselect one to choose another.</p>}
        {review.candidates.map(({ candidateId, label, rights }, index) => {
          const chosen = review.selections.find((item) => item.candidateId === candidateId)
          return <label key={candidateId} className="block break-words">{repeatedNames && (index + 1) + '. '}<bdi>{label}</bdi>
            <select className={field} value={chosen?.consent ?? ''}
              disabled={!target && !chosen && review.selections.length >= remaining}
              onChange={(e) => {
                const value = e.target.value
                const selections = target ? [] : review.selections.filter((item) => item.candidateId !== candidateId)
                if (value === 'read' || value === 'write') selections.push({ candidateId, consent: value })
                setReview({ ...review, selections, requestId: crypto.randomUUID() })
                setError('')
              }}>
              <option value="">Don’t connect</option>
              <option value="read">Read only</option>
              {rights.some((right) => right !== 'read') && <option value="write">Allow changes at provider</option>}
            </select>
          </label>
        })}
      </>}
    </fieldset>
    {error && <p role="alert">{error}</p>}
    <div className="flex flex-wrap gap-2">
      <button className={primary} type="submit" disabled={busy || (review ? !review.selections.length : !consent)}>
        {review ? busy ? 'Connecting…' : target ? 'Restart sync' : 'Connect selected calendars' : busy ? 'Finding calendars…' : 'Find calendars'}
      </button>
      <button type="button" className={button} disabled={busy && !!review} onClick={cancel}>Cancel</button>
    </div>
  </form>
}
