'use client'

import { useCallback, useEffect, useRef, useState, type FormEvent, type ReactNode } from 'react'
import { useLocale, useTranslations } from 'next-intl'
import { z } from 'zod'
import { formatLocale } from '@/app/lib/date'
import { isDesktopBundle } from '@/app/lib/desktop-bundle'
import { useAuthStore } from '@/app/stores/use-auth-store'
import { useHydratedNativeAccount } from '../calendar-session'
import { verifiedNativeOrigin } from '../native-origin'
import { useOwnServerLacks } from '../own-server-feature'
import {
  HostedError, listSources, notifyHostedChanges, openHostedScope,
  hadConnections, useHostedEnabled, useHostedSession, type HostedScope, type HostedSession, type HostedSource,
} from './client'
import { identifier, rights } from './fields'

const button = 'rounded-md border border-[rgb(var(--border))] px-3 py-2 text-sm disabled:opacity-50'
const primary = button + ' bg-[rgb(var(--primary-strong))] text-white'
const field = button + ' mt-1 block w-full min-w-0 bg-[rgb(var(--background))]'
const muted = 'text-sm text-[rgb(var(--muted))]'
const candidate = z.object({ candidateId: identifier, label: z.string().min(1).max(256), rights })
const discoveryReasons = ['login', 'address', 'private', 'unsupported', 'unavailable', 'empty'] as const
const bdi = (chunks: ReactNode) => <bdi>{chunks}</bdi>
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
  const t = useTranslations('ConnectedCalendars')
  const session = useHostedSession()
  const enabled = useHostedEnabled(session)
  const known = !!session && hadConnections(session)
  const lacks = useOwnServerLacks(enabled && !known ? session : null, askSources)
  const shown = !!session && enabled && (known || !lacks)
  useEffect(() => {
    if (!shown) return
    const followLink = () => {
      if (window.location.hash === '#caldav-connections' || window.location.hash === '#connected-calendars') {
        document.getElementById('caldav-connections')?.scrollIntoView?.()
      }
    }
    followLink()
    window.addEventListener('hashchange', followLink)
    return () => window.removeEventListener('hashchange', followLink)
  }, [shown])
  if (!shown) return null
  return <section id="caldav-connections" className="space-y-3">
    <h2 className="text-base font-semibold">{t('title')}</h2>
    <p className={muted}>{t('intro')}{!isDesktopBundle && ' ' + t('importOnce')}</p>
    <Connections key={JSON.stringify([session.epoch, session.userId, session.fingerprint])} session={session} />
  </section>
}

const STATES = ['initializing', 'active', 'paused', 'expired', 'unavailable', 'unauthorized', 'uncertain', 'disconnecting']

type Text = ReturnType<typeof useTranslations<'ConnectedSetup'>>

function failure(error: unknown, t: Text) {
  const status = error instanceof HostedError ? error.status : 0
  if (status === 429 && error instanceof HostedError && error.retryAfter) return t('wait', { count: Math.ceil(error.retryAfter / 60) })
  return t(([400, 401, 403, 409, 413, 429] as const).includes(status as 400) ? `e${status as 400 | 401 | 403 | 409 | 413 | 429}` : 'eOther')
}

function IncompleteCalendar({ issue }: { issue: NonNullable<HostedSource['overflow']> }) {
  const t = useTranslations('ConnectedSetup')
  return <div role="status" className="space-y-1 break-words">
    <p>{t(issue.blocked ? 'blocked' : 'missing')}</p>
    {issue.oversized > 0 && <p>{t('oversized', { count: issue.oversized })}</p>}
    {issue.excess > 0 && <p>{t('excess', { count: issue.excess })}</p>}
    {issue.fileLabel && <p>{t.rich('checkFile', { name: issue.fileLabel, b: bdi })}</p>}
    <p>{t('sharingPaused')}</p>
  </div>
}

function Connections({ session }: { session: HostedSession }) {
  const t = useTranslations('ConnectedCalendars')
  const s = useTranslations('ConnectedSetup')
  const region = formatLocale(useLocale())
  const canWrite = useAuthStore((s) => s.canWrite())
  // The server may answer without the reason while another request checks the plan.
  const free = useAuthStore((s) => s.hostedPlan === 'free')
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
          setMessage(s(result.state === 'disconnecting' ? 'disconnectingWait'
            : result.unknown ? 'disconnectedUnknown' : 'disconnected'))
        } else {
          await scope.post(path, body, transition)
        }
        setStatus(undefined)
        notifyHostedChanges(source.sourceId)
      }
      const result = await listSources(scope)
      scope.assertCurrent()
      setStatus(result)
      // Pick up connections made on another device while the calendar list was idle.
      if (!action && result.sources.length && !hadConnections(session)) notifyHostedChanges()
    } catch (caught) {
      if (active.current === scope) {
        setStatus(undefined)
        setError(!action && caught instanceof HostedError && caught.status === 404
          ? s('serverLacks') : failure(caught, s))
      }
    } finally {
      scope.close()
      if (active.current === scope) { active.current = null; setBusy(false) }
    }
  }, [session, s])

  useEffect(() => {
    void load()
    return () => { active.current?.close(); active.current = null }
  }, [load])

  const cancel = useCallback(() => setSetup(undefined), [])
  if (setup && canWrite && status?.enabled) return <Connect session={session}
    target={setup === 'new' ? undefined : setup} remaining={8 - status.sources.length}
    done={() => { notifyHostedChanges(); void load() }} cancel={cancel} />

  return <div className="space-y-3 text-sm">
    {status && !status.enabled && <p>{status.premiumRequired || free
      ? t('needsPremium') : t('unavailable')}{status.sources.length > 0 && <> {canWrite ? t('canDisconnect') : t('readOnly')}</>}</p>}
    {status?.sources.map((source) => {
      const label = source.label || s('unnamed', { id: source.sourceId.slice(0, 8) })
      const paused = source.state === 'paused'
      let state = STATES.includes(source.state) ? source.state as string : 'attention'
      if (source.state === 'initializing' && source.progress) state = 'first'
      if (source.state === 'initializing' && source.syncIssue) state = 'interrupted'
      return <div key={source.sourceId} className="space-y-2 border-t border-[rgb(var(--border))] pt-3">
        <p className="break-words font-medium"><bdi>{label}</bdi></p>
        <p className={muted}>{s('state', { state: !status.enabled ? 'unavailable' : source.state === 'active' && source.stale ? 'stale' : state })}
          {source.lastSuccess && ` · ${s('lastSynced', { date: new Date(source.lastSuccess).toLocaleString(region) })}`}
          {source.pending > 0 && ` · ${s('pending', { count: source.pending })}`}
        </p>
        {status.enabled && !source.overflow && source.state === 'initializing' && <>
          {source.progress && <p role="status">{s('progress', { done: source.progress.done, total: source.progress.total })}</p>}
          {source.syncIssue && <p>{s(source.syncIssue === 'unsupported' ? 'tooLarge' : 'notFinished')}
            {source.nextPoll && ` ${s('nextAttempt', { date: new Date(source.nextPoll).toLocaleString(region) })}`}
          </p>}
        </>}
        {status.enabled && source.overflow && <IncompleteCalendar issue={source.overflow} />}
        {source.atCapacity && <p>{s('full')}</p>}
        {canWrite && (confirm === source ? <div className="space-y-2">
          <p>{s.rich('confirmText', { name: label, b: bdi })}</p>
          <div className="flex flex-wrap gap-2">
            <button type="button" className={button} onClick={() => setConfirm(undefined)}>{s('cancel')}</button>
            <button type="button" className={primary} onClick={() => void load('disconnect', source)}>{s('confirm')}</button>
          </div>
        </div> : <div className="flex flex-wrap gap-2">
          {status.enabled && (source.state === 'active' || source.state === 'initializing' || source.state === 'uncertain' || paused) &&
            <button type="button" className={button} disabled={busy} onClick={() => void load(paused ? 'resume' : 'pause', source)}>{s(paused ? 'resume' : 'pause')}</button>}
          {status.enabled && source.state !== 'disconnecting' && source.label && <button type="button" className={button} disabled={busy}
            onClick={() => setSetup(source)}>{s('reauthorize')}</button>}
          {source.state === 'disconnecting' ? <p role="status">{s('disconnectingCheck')}</p> : (
            <button type="button" className={button} disabled={busy} onClick={() => setConfirm(source)}>{s('disconnect')}</button>
          )}
        </div>)}
      </div>
    })}
    {status?.enabled && !status.sources.length && <p>{t('none')}</p>}
    <div className="flex flex-wrap gap-2">
      {status?.enabled && canWrite && status.sources.length < 8 &&
        <button type="button" className={primary} disabled={busy} onClick={() => setSetup('new')}>{t('connect')}</button>}
      <button type="button" className={button} disabled={busy} onClick={() => void load()}>{t('refresh')}</button>
    </div>
    {message && <p role="status">{message}</p>}
    {error && <p role="alert">{error}</p>}
  </div>
}

function Connect({ session, target, remaining, done, cancel }: {
  session: HostedSession; target?: HostedSource; remaining: number; done: () => void; cancel: () => void
}) {
  const t = useTranslations('ConnectedSetup')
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
        setError(t('https'))
        return
      }
      let parsed: URL
      try { parsed = new URL(url) } catch {
        setError(t('port'))
        return
      }
      const { hostname, port } = parsed
      if (['www.google.com', 'calendar.google.com', 'apidata.googleusercontent.com'].includes(hostname)) {
        setError(t('google'))
        return
      }
      if (!hostname.includes('.') || /^\d+\.\d+\.\d+\.\d+$/.test(hostname) || hostname.endsWith('.local')) {
        setError(t('publicHost'))
        return
      }
      if (port) { setError(t('unsupported')); return }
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
          const reason = discoveryReasons.find((known) => known === result.reason)
          if (!reason) break
          setError(t(reason))
          return
        }
        if (result.state === 'ready') {
          const candidates = result.candidates.filter((item) => item.rights.includes('read'))
          if (!candidates.length) { setError(t('empty')); return }
          setReview({ discoveryId, candidates, selections: [], requestId: crypto.randomUUID() })
          return
        }
        await new Promise((resolve) => setTimeout(resolve, 3000))
        scope.assertCurrent()
      }
      setError(t('notFound'))
    } catch (caught) {
      if (active.current === scope) setError(caught instanceof HostedError && caught.status === 404
        ? t('expired') : failure(caught, t))
    } finally {
      scope.close()
      if (active.current === scope) { active.current = null; setBusy(false) }
    }
  }

  const repeatedNames = review && new Set(review.candidates.map((item) => item.label)).size !== review.candidates.length
  return <form className="space-y-3 text-sm" autoComplete="off" onSubmit={submit}>
    {target && <p className="font-medium">{t.rich('reauthorizeName', { name: target.label ?? '', b: bdi })}</p>}
    <fieldset disabled={busy} className="min-w-0 space-y-3">
      {!review ? <>
        <p>{t('needsLogin')}</p>
        <p>{t('continues')}</p>
        <label className="block">{t('fieldAddress')}
          <input ref={endpoint} className={field} type="url" required maxLength={1024} autoComplete="off"
            placeholder="https://calendar.example.com/" onChange={() => setConsent(false)} />
        </label>
        <label className="block">{t('fieldUser')}
          <input ref={username} className={field} required maxLength={1024} autoComplete="off" autoCapitalize="none"
            spellCheck={false} onChange={() => setConsent(false)} />
        </label>
        <label className="block">{t('fieldPassword')}
          <input ref={password} className={field} required type="password" maxLength={1024} autoComplete="new-password"
            onChange={() => setConsent(false)} />
        </label>
        <label className="flex items-start gap-2">
          <input className="mt-1" type="checkbox" required checked={consent} onChange={(e) => setConsent(e.target.checked)} />
          {t('consent')}
        </label>
      </> : <>
        <p>{t(target ? 'same' : 'which')} {t('stores')}</p>
        {repeatedNames && <p>{t('sameNames')}</p>}
        {!target && review.selections.length >= remaining && <p role="status">{t('max')}</p>}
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
              <option value="">{t('dont')}</option>
              <option value="read">{t('read')}</option>
              {rights.some((right) => right !== 'read') && <option value="write">{t('write')}</option>}
            </select>
          </label>
        })}
      </>}
    </fieldset>
    {error && <p role="alert">{error}</p>}
    <div className="flex flex-wrap gap-2">
      <button className={primary} type="submit" disabled={busy || (review ? !review.selections.length : !consent)}>
        {t(review ? busy ? 'connecting' : target ? 'restart' : 'connectSelected' : busy ? 'finding' : 'find')}
      </button>
      <button type="button" className={button} disabled={busy && !!review} onClick={cancel}>{t('cancel')}</button>
    </div>
  </form>
}
