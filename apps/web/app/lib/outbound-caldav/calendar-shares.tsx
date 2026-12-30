'use client'

import { ShareNotice } from './share-focus'

import { useEffect, useRef, useState } from 'react'
import { HostedError, listSources, openHostedScope, useHostedEnabled } from '../hosted-caldav/client'
import { normalizeCalendarColor } from './calendar-colors'
import { calendarName, CalendarNameNotice, CalendarColorNotice } from './calendar-names'
import { approvalV2, sameScope, sourceKey, type CalendarGrant, type CalendarSource, type CredentialsV2,
  type ListedGrant, type Selection } from './grants-v2'
import { openOwnerScope, type useOutboundSession } from './session'
import { useHostedEvents } from '@/app/stores/hosted-events'
import { useEtebaseStore } from '@/app/stores/use-etebase-store'

type Session = NonNullable<ReturnType<typeof useOutboundSession>>
type Scope = ReturnType<typeof openOwnerScope>
type Calendar = { source: CalendarSource; name: string; rawName?: string; color?: string | null; writable: boolean; bookings: boolean }
const button = 'rounded-md border border-[rgb(var(--border))] px-3 py-2 text-sm disabled:opacity-50'
const primary = button + ' bg-[rgb(var(--primary-strong))] text-white'
const field = button + ' mt-1 block w-full min-w-0 bg-[rgb(var(--background))]'
const card = 'space-y-3 rounded-lg border border-[rgb(var(--border))] bg-[rgb(var(--surface))] p-4 text-sm'
const failure = 'Could not verify this share. Check existing shares before trying again.'

function access(s: Selection) {
  if (s.mode === 'scheduler') return s.accessLevel === 'read_write' ? 'Availability + bookings' : 'Availability only'
  return s.accessLevel === 'read_write' ? 'Full access' : 'Read only'
}

async function choices(session: Session, scope: Scope, hosted: boolean, onUnavailable?: () => void) {
  const calendars: Calendar[] = []
  if (hosted) {
    const read = openHostedScope(session, 'read')
    scope.signal.addEventListener('abort', read.close)
    try {
      // Connected calendars are optional. resolve() still rejects a missing selected source.
      const result = await listSources(read).catch((error) => {
        if (!scope.signal.aborted && error instanceof HostedError && error.status === 503) onUnavailable?.()
        return undefined
      })
      read.assertCurrent()
      if (result?.enabled) for (const s of result.sources) {
        if (s.state !== 'active' || s.label === null || s.stale || !s.rights.includes('read') || !s.lastSuccess ||
            Date.parse(s.lastSuccess) + 600_000 <= Date.now() || (s.validUntil && Date.parse(s.validUntil) <= Date.now())) continue
        const write = s.rights.includes('create') && s.rights.includes('update') && s.rights.includes('delete')
        calendars.push({ source: { origin: 'hosted', uid: s.sourceId, epoch: s.epoch },
          rawName: s.label, name: (s.label || 'Calendar') + ' · Connected', writable: write, bookings: write })
      }
    } finally { read.close(); scope.signal.removeEventListener('abort', read.close) }
  }
  const eligible = new Set(await scope.control.sources())
  const { nativeSource } = await import('./native')
  scope.assertCurrent()
  for (const { uid } of useEtebaseStore.getState().collections.calendar ?? []) {
    if (!eligible.has(uid)) continue
    const collection = await nativeSource(session.account, uid, 'events', scope.assertCurrent)
    if (collection) {
      const { name: rawName, color } = collection.getMeta()
      calendars.push({ source: { origin: 'native', uid, epoch: null },
        rawName, color: normalizeCalendarColor(color), name: (rawName || 'Calendar') + ' · SilentSuite', writable: true, bookings: true })
    }
  }
  scope.assertCurrent()
  return calendars
}

function resolve(input: Selection, calendars: Calendar[]) {
  return input.sources.map((s) => {
    const calendar = calendars.find(({ source }) => sourceKey(source) === sourceKey(s) && source.epoch === s.epoch)
    if (!calendar || (input.mode === 'full' && input.accessLevel === 'read_write' && !calendar.writable) ||
      (input.destination && sourceKey(input.destination) === sourceKey(s) && !calendar.bookings)) throw new Error('Invalid calendar')
    return calendar
  })
}

async function activate(session: Session, scope: Scope, g: CalendarGrant, shareColors = false) {
  const next = g.phase === 'pending' ? g.sources : g.proposedSources
  if (!next || !['pending', 'reconfirm'].includes(g.phase)) throw new Error('Invalid share')
  const { saveApprovalV2, verifyApprovalV2 } = await import('./approval')
  scope.assertCurrent()
  const expected = { ...g, sources: next }
  const content = approvalV2(session, expected)
  if (g.phase === 'reconfirm') {
    // Recovery may follow a lost activation response, but never trust a different prior scope.
    await verifyApprovalV2(g.id, approvalV2(session, g), scope).catch(() => verifyApprovalV2(g.id, content, scope))
  }
  await saveApprovalV2(g.id, content, scope, g.phase === 'pending' ? 'create' : 'replace', shareColors)
  scope.assertCurrent()
  const api = scope.control.calendars
  const active = await api.activate(g, next).catch(async () => (await api.state(g.id)).grant)
  scope.assertCurrent()
  if (!active.active || active.id !== g.id || !sameScope(active, expected)) throw new Error('Unconfirmed share')
}

function Disclosure({ selection }: { selection: Selection }) {
  const { sources, destination, mode, accessLevel } = selection
  const native = sources.some((s) => s.origin === 'native')
  const hosted = sources.some((s) => s.origin === 'hosted')
  return <div role="note" className="space-y-2 rounded-md border border-amber-500/30 bg-amber-500/10 p-3">
    <strong>{access(selection)} · Available after sign-out</strong>
    <p>This share is not end-to-end encrypted. SilentSuite stores a readable copy until you revoke access. Recipients can keep copies.</p>
    {mode === 'full' ? <>
      <p>Event details are visible. {hosted && 'Connected calendars hide participant fields, but free text can reveal names and addresses. '}
        {native && 'SilentSuite calendars may include participant addresses.'}</p>
      {accessLevel === 'read_write' && <p>The recipient can add, change and delete events. {native && 'Offline edits wait for a signed-in publisher. Conflicts can delay sync.'}</p>}
    </> : <>
      <p>The recipient sees combined busy times without event details.</p>
      {destination && <p>The service can manage its bookings and may notify participants. Bookings block time in overlapping shares.
        {destination.origin === 'hosted' && ' The provider gets only “Booking” and its time. SilentSuite keeps submitted details, including addresses, until a day after a verified booking ends or until cancellation or revocation.'}</p>}
    </>}
  </div>
}

export function CalendarShareForm({ namesEnabled, colorsEnabled, paused, session, onBusy }: { namesEnabled: boolean; colorsEnabled: boolean; paused: boolean; session: Session; onBusy: (busy: boolean) => void }) {
  const hosted = useHostedEnabled(session)
  const [unavailable, setUnavailable] = useState(false)
  const [calendars, setCalendars] = useState<Calendar[]>()
  const [level, setLevel] = useState('availability')
  const [picked, setPicked] = useState<string[]>([])
  const [destination, setDestination] = useState('')
  const [label, setLabel] = useState('')
  const [zone, setZone] = useState(() => Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC')
  const [consent, setConsent] = useState(false)
  // Reconnects can change the disclosure. Keep any one-time password on screen.
  useEffect(() => { setConsent(false) }, [namesEnabled, colorsEnabled])
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  const [credentials, setCredentials] = useState<CredentialsV2>()
  const pending = useRef<Scope | null>(null)
  useEffect(() => { onBusy(busy || !!credentials) }, [busy, credentials, onBusy])
  const waitingForConnection = paused && !calendars
  useEffect(() => {
    if (waitingForConnection) return
    const scope = openOwnerScope(session, 'write')
    setUnavailable(false)
    setCalendars(undefined)
    setBusy(false)
    setError('')
    setConsent(false)
    setPicked([])
    setDestination('')
    void choices(session, scope, hosted, () => setUnavailable(true)).then((list) => {
      if (!scope.signal.aborted) setCalendars(list)
    }).catch(() => { if (!scope.signal.aborted) setError('Could not load calendars.') })
    return () => { scope.close(); pending.current?.close(); pending.current = null }
  }, [session, hosted, waitingForConnection])
  const scheduler = level === 'scheduler'
  const chosen = (calendars ?? []).filter(({ source }) => picked.includes(sourceKey(source)))
  const target = scheduler ? chosen.find((c) => c.bookings && sourceKey(c.source) === destination) : undefined
  const ordered = target ? [target, ...chosen.filter((c) => c !== target)] : chosen
  const selection: Selection = {
    label: label.trim(), zone: zone.trim(), durable: true, mode: scheduler || level === 'availability' ? 'scheduler' : 'full',
    accessLevel: scheduler || level === 'full' ? 'read_write' : 'read_only',
    sources: ordered.map((c) => c.source), destination: target ? { origin: target.source.origin, uid: target.source.uid } : null,
  }
  const shareColors = colorsEnabled && selection.mode === 'full' && ordered.some((c) => c.source.origin === 'native')
  const names = namesEnabled && selection.mode === 'full' ? ordered.map((c) => calendarName(c.rawName)) : undefined
  const ready = !paused && selection.label && selection.zone && chosen.length && (!scheduler || target)
  async function create() {
    if (!ready || !consent || pending.current || credentials) return
    const scope = openOwnerScope(session, 'write')
    pending.current = scope
    setBusy(true)
    setError('')
    try {
      new Intl.DateTimeFormat('en', { timeZone: selection.zone })
      const checked = resolve(selection, await choices(session, scope, hosted))
      if (checked.some((c, i) => c.rawName !== ordered[i]!.rawName)) throw new Error('Calendar changed')
      const created = await scope.control.calendars.create({
        ...selection, calendarNames: names,
        ...(shareColors ? { calendarColors: checked.map((c) => c.color ?? null) } : {}),
      })
      await activate(session, scope, created.grant, shareColors)
      scope.assertCurrent()
      setCredentials(created)
      setPicked([])
      setLabel('')
      setDestination('')
    } catch { if (pending.current === scope) setError(failure) }
    finally {
      scope.close()
      if (pending.current === scope) { pending.current = null; setBusy(false); setConsent(false) }
    }
  }

  if (credentials) return <ShareNotice password className={card}>
    <strong>{access(credentials.grant)}</strong>
    <p>Copy these credentials now. The password appears only once.</p>
    {[['CalDAV address', credentials.url], ['Username', credentials.username], ['Password', credentials.password]].map(([name, value]) =>
      <label className="block" key={name}>{name}<input readOnly autoComplete="off" className={field} value={value} onFocus={(event) => event.target.select()} /></label>)}
    <button type="button" className={primary} onClick={() => setCredentials(undefined)}>Done</button>
  </ShareNotice>
  return <div className={card}>
    {unavailable && <p role="status">Connected calendars could not be refreshed.</p>}
    <fieldset disabled={paused || busy || !calendars?.length} className="min-w-0 space-y-3" onChange={() => setConsent(false)}>
      <label className="block">Access<select className={field} value={level}
        onChange={(e) => { setLevel(e.target.value); setPicked([]); setDestination('') }}>
        <option value="availability">Availability only</option><option value="scheduler">Availability + bookings</option>
        <option value="read_only">Read only</option><option value="full">Full access</option>
      </select></label>
      <fieldset className="space-y-1"><legend>Calendars</legend>
        {calendars?.map(({ source, name, writable }) => {
          const key = sourceKey(source)
          const checked = picked.includes(key)
          return <label key={key} className="flex items-start gap-2 break-words">
            <input type="checkbox" checked={checked} disabled={(!checked && picked.length >= 8) || (level === 'full' && !writable)}
              onChange={() => {
                if (destination === key) setDestination('')
                setPicked(checked ? picked.filter((id) => id !== key) : [...picked, key])
              }} /><bdi>{name}</bdi>
          </label>
        })}
      </fieldset>
      {scheduler && <label className="block">Bookings go to<select className={field} value={destination} onChange={(e) => setDestination(e.target.value)}>
        <option value="">Choose a calendar</option>
        {chosen.filter((c) => c.bookings).map(({ source, name }) => <option key={sourceKey(source)} value={sourceKey(source)}>{name}</option>)}
      </select></label>}
      <label className="block">Recipient label<input className={field} value={label} maxLength={100} onChange={(e) => setLabel(e.target.value)} /></label>
      <label className="block">Timezone for events without a timezone<input className={field} value={zone} maxLength={100} onChange={(e) => setZone(e.target.value)} /></label>
    </fieldset>
    {calendars?.length === 0 && <p>No eligible calendars.</p>}
    {!!chosen.length && <><Disclosure selection={selection} />
      {shareColors && <CalendarColorNotice />}
      {names ? <CalendarNameNotice names={names} /> : <ol>{ordered.map((c) => <li key={sourceKey(c.source)}><bdi>{c.name}</bdi>{c === target && ' · Booking destination'}</li>)}</ol>}
    </>}
    <label className="flex gap-2"><input type="checkbox" disabled={!ready || busy} checked={consent} onChange={(e) => setConsent(e.target.checked)} />
      I confirm this recipient, access, calendars and timezone.</label>
    <button type="button" className={primary} disabled={!ready || !consent || busy} onClick={() => void create()}>Create calendar share</button>
    {error && <p role="alert">{error}</p>}
  </div>
}

export function CalendarShareList({ session, grants, canConfirm, revokeOnly = false }: { session: Session; grants: ListedGrant[]; canConfirm: boolean; revokeOnly?: boolean }) {
  const hosted = useHostedEnabled(session)
  const nativeCalendars = useEtebaseStore((s) => s.collections.calendar)
  const connected = useHostedEvents((s) => s.calendars)
  const nameOf = (source: CalendarSource) => {
    if (source.origin === 'hosted') return (hosted && connected.find((c) => c.source.sourceId === source.uid)?.name) || 'Connected calendar'
    try { return nativeCalendars?.find((c) => c.uid === source.uid)?.getMeta()?.name || 'Calendar' }
    catch { return 'Calendar' }
  }
  const [revoke, setRevoke] = useState<ListedGrant>()
  const [review, setReview] = useState<{ grant: CalendarGrant; calendars: Calendar[] }>()
  const [removed, setRemoved] = useState<string[]>([])
  const [message, setMessage] = useState('')
  const [working, setWorking] = useState(false)
  const pending = useRef<Scope | null>(null)
  useEffect(() => {
    setReview(undefined)
    setWorking(false)
    return () => { pending.current?.close(); pending.current = null }
  }, [session, hosted, canConfirm])
  async function run(write: boolean, action: (scope: Scope) => Promise<void>) {
    if (pending.current) return
    const scope = openOwnerScope(session, write ? 'write' : revokeOnly ? 'revoke' : 'manual')
    pending.current = scope
    setWorking(true)
    setMessage('')
    try { await action(scope) }
    catch { if (pending.current === scope) setMessage(failure) }
    finally {
      scope.close()
      if (pending.current === scope) { pending.current = null; setWorking(false) }
    }
  }
  return <div className="space-y-3 text-sm">
    {grants.filter((g) => !removed.includes(g.id)).map((g) => <div key={g.id} className="space-y-2 border-t border-[rgb(var(--border))] pt-3">
      <p className="break-words">{'label' in g ? <><bdi>{g.label}</bdi> · {access(g)}</> : 'Unavailable share ' + g.id.slice(0, 8)}
        {' · '}{({ pending: 'Awaiting activation', fresh: 'Published', stale: 'Out of date', reconfirm: 'Needs review', blocked: 'Blocked' })[g.phase]}
        {g.pending > 0 && ' · ' + g.pending + ' unresolved changes'}</p>
      {'sources' in g && <p className="break-words"><bdi>{g.sources.map(nameOf).join(', ')}</bdi></p>}
      <div className="flex flex-wrap gap-2">
        {canConfirm && g.phase === 'reconfirm' && g.proposedSources && <button type="button" className={button} disabled={working}
          onClick={() => void run(true, async (scope) => {
            const calendars = resolve({ ...g, sources: g.proposedSources! }, await choices(session, scope, hosted))
            setReview({ grant: g, calendars })
            setRevoke(undefined)
          })}>Review changes</button>}
        <button type="button" className={button} disabled={working} onClick={() => { setReview(undefined); setRevoke(g) }}>Revoke</button>
      </div>
      {revoke?.id === g.id && <ShareNotice className={card}>
        <p>Revoke access for <bdi>{'label' in revoke ? revoke.label : revoke.id.slice(0, 8)}</bdi>? Existing calendar events and recipient copies remain. Changes already sent may still go through.</p>
        {revoke.pending > 0 && <p role="alert">This discards {revoke.pending} unresolved changes.</p>}
        <div className="flex gap-2">
          <button type="button" className={button} disabled={working} onClick={() => setRevoke(undefined)}>Cancel</button>
          <button type="button" className={primary} disabled={working} onClick={() => void run(false, async (scope) => {
            await scope.control.calendars.revoke(revoke.id, revoke.pending > 0)
            scope.assertCurrent()
            setRemoved((ids) => [...ids, revoke.id])
            setRevoke(undefined)
            const { deleteApprovalV2 } = await import('./approval')
            scope.assertCurrent()
            await deleteApprovalV2(revoke.id, scope)
          })}>{revoke.pending ? 'Discard changes and revoke' : 'Revoke access'}</button>
        </div>
      </ShareNotice>}
    </div>)}
    {review && canConfirm && <div className={card}>
      <strong><bdi>{review.grant.label}</bdi> · {review.grant.zone}</strong>
      {review.calendars.map(({ source, name }, index) => <p key={sourceKey(source)}><bdi>{name}</bdi>
        {source.origin === 'hosted' && ' · Connection version ' + review.grant.sources[index]!.epoch + ' → ' + source.epoch}
        {index === 0 && review.grant.destination && ' · Booking destination'}</p>)}
      <Disclosure selection={review.grant} />
      <div className="flex gap-2">
        <button type="button" className={button} disabled={working} onClick={() => setReview(undefined)}>Cancel</button>
        <button type="button" className={primary} disabled={working} onClick={() => void run(true, async (scope) => {
          const g = review.grant
          const checked = resolve({ ...g, sources: g.proposedSources! }, await choices(session, scope, hosted))
          if (checked.some((c, i) => c.name !== review.calendars[i]!.name)) throw new Error('Calendar changed')
          await activate(session, scope, g)
          setReview(undefined)
          setMessage('Confirmed. Refresh the list to check publication.')
        })}>Confirm calendar access</button>
      </div>
    </div>}
    {message && <p role="status">{message}</p>}
  </div>
}
