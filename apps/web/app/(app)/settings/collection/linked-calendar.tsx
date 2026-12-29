'use client'

import { useCallback, useEffect, useRef, useState } from 'react'
import { useTranslations } from 'next-intl'
import { z } from 'zod'
import { connectAndroidSettings, type AndroidSettingsArgs, type AndroidSettingsClient } from '@/app/lib/android-settings-channel'
import { collectionHref } from '@/app/lib/collection-link'
import { Group, NoticeRow, Row, TextButton } from '../android/rows'
import { Confirm } from './confirm'

type Choice = AndroidSettingsArgs['settleLinkedCalendar']['choice']

const reading = z.object({
  name: z.string(), state: z.string(),
  changes: z.array(z.object({
    state: z.string(),
    parts: z.array(z.object({ kind: z.enum(['CREATE', 'UPDATE', 'DELETE', 'SAVED', 'PROVIDER', 'DEVICE', 'MOVED', 'TEXT']), text: z.string() })),
    choices: z.array(z.enum(['DISCARD_DRAFT', 'KEEP_PROVIDER', 'APPLY_MINE', 'CONFIRM'])),
  })),
})
type Reading = z.infer<typeof reading> & { id: string }

/** A reading comes in pieces, because one proposal can be larger than a reply. */
async function readLinkedCalendar(client: AndroidSettingsClient, uid: string): Promise<Reading> {
  const pieces: Uint8Array<ArrayBuffer>[] = []
  let id = ''
  for (let offset = 0; ;) {
    const page = await client.request({ operation: 'readLinkedCalendar', args: { uid, id, offset } })
    const piece = Uint8Array.from(atob(page.data.replace(/-/g, '+').replace(/_/g, '/')), char => char.charCodeAt(0))
    pieces.push(piece)
    id = page.id
    offset += piece.length
    if (!page.more) break
    if (!piece.length) throw new Error()
  }
  return { ...reading.parse(JSON.parse(await new Blob(pieces).text())), id }
}

const muted = 'text-[rgb(var(--muted))]'

/** What a calendar app on this phone changed in a linked calendar, also after access to it ended. Android holds it. */
export function LinkedCalendar({ uid }: { uid: string }) {
  const t = useTranslations('CollectionDetails')
  const connected = useTranslations('CalendarViewsConnected')
  const android = useTranslations('AndroidSettings')
  const guide = useTranslations('AndroidImportGuide')
  const [shown, setShown] = useState<Reading | 'loading' | 'failed'>('loading')
  const [busy, setBusy] = useState(false)
  const [stale, setStale] = useState(false)
  const [asking, setAsking] = useState<{ id: string; line: number; choice: Choice } | null>(null)
  const client = useRef<AndroidSettingsClient | null>(null)
  const sequence = useRef(0)
  // Android answers one reading or choice at a time, so a return to the app never interrupts one.
  const working = useRef(false)

  const read = useCallback(async () => {
    const current = ++sequence.current
    working.current = true
    setAsking(null)
    try {
      if (!client.current) throw new Error()
      const next = await readLinkedCalendar(client.current, uid)
      if (current === sequence.current) setShown(next)
    } catch {
      if (current === sequence.current) setShown('failed')
    } finally {
      if (current === sequence.current) working.current = false
    }
  }, [uid])

  useEffect(() => {
    client.current = connectAndroidSettings()
    void read()
    const refresh = () => { if (!working.current) void read() }
    window.addEventListener('focus', refresh)
    return () => {
      window.removeEventListener('focus', refresh)
      sequence.current++
      client.current?.close()
      client.current = null
    }
  }, [read])

  if (shown === 'loading') return <p role="status" className={`px-4 ${muted}`}>{guide('loading')}</p>
  if (shown === 'failed') return (
    <Group><NoticeRow action={<TextButton onClick={() => void read()}>{android('retry')}</TextButton>}>
      <span role="alert">{t('loadFailed')}</span>
    </NoticeRow></Group>
  )

  const settle = async (id: string, line: number, choice: Choice) => {
    if (working.current) return
    working.current = true
    setAsking(null)
    setBusy(true)
    setStale(false)
    try {
      await client.current?.request({ operation: 'settleLinkedCalendar', args: { uid, id, line, choice } })
    } catch {
      setStale(true)
    }
    await read()
    setBusy(false)
  }
  const states: Record<string, string> = {
    active: t('linked.active'), removed: t('linked.removed'), superseded: t('linked.previous'), moved: t('linked.moved'),
    'provider-pending': connected('states.queued'), 'device-pending': connected('savedOnDevice'), 'confirm-requested': connected('savedOnDevice'),
    conflict: connected('states.conflict'), denied: connected('states.denied'), unsupported: connected('states.unsupported'),
    'needs-confirmation': connected('states.needsConfirmation'), confirmed: connected('states.applied'), 'no-change': connected('states.applied'),
  }
  const stateOf = (state: string) => states[state] ?? connected('paused')
  const kinds = {
    CREATE: connected('actions.create'), UPDATE: connected('actions.update'), DELETE: connected('actions.delete'),
    SAVED: t('linked.saved'), PROVIDER: t('linked.provider'), DEVICE: t('linked.device'), MOVED: t('linked.movedDetail'), TEXT: '',
  }
  const choices: Record<Choice, string> = {
    DISCARD_DRAFT: t('linked.discard'), KEEP_PROVIDER: connected('keepProvider'), APPLY_MINE: connected('applyMine'), CONFIRM: t('linked.confirm'),
  }
  return (
    <div className="space-y-4">
      <Group>
        <div className="px-4 py-3 text-sm [overflow-wrap:anywhere]">
          {shown.name && <bdi className="block font-medium">{shown.name}</bdi>}
          <span className={`block text-xs ${muted}`}>{stateOf(shown.state)}</span>
        </div>
      </Group>
      {stale && <p role="alert" className="px-4 text-sm">{t('linked.stale')}</p>}
      {shown.changes.map((change, line) => (
        <Group key={line} label={stateOf(change.state)}>
          <div className="space-y-2 px-4 py-3 text-sm [overflow-wrap:anywhere]">
            {change.parts.map((part, index) => (
              <div key={index}>
                {kinds[part.kind] && <span className={`block ${part.text ? `text-xs ${muted}` : ''}`}>{kinds[part.kind]}</span>}
                {part.text && <bdi className="block whitespace-pre-wrap">{part.text}</bdi>}
              </div>
            ))}
          </div>
          {/* Both of these give up the version on this phone, so they ask first. */}
          {change.choices.map(choice => (
            <Row key={choice} danger={choice === 'DISCARD_DRAFT'} disabled={busy} label={choices[choice]}
              onClick={() => choice === 'DISCARD_DRAFT' || choice === 'KEEP_PROVIDER'
                ? setAsking({ id: shown.id, line, choice }) : void settle(shown.id, line, choice)} />
          ))}
        </Group>
      ))}
      {asking && <Confirm title={choices[asking.choice]} message={t('linked.discardMessage')} confirmLabel={choices[asking.choice]}
        onCancel={() => setAsking(null)} onConfirm={() => void settle(asking.id, asking.line, asking.choice)} />}
    </div>
  )
}

/** Linked calendars whose access ended. No list shows them any more, but Android may still hold a draft. */
export function RemovedCalendars() {
  const connected = useTranslations('CalendarViewsConnected')
  const lists = useTranslations('SystemSync')
  const [uids, setUids] = useState<string[]>([])
  useEffect(() => {
    const client = connectAndroidSettings()
    let active = true
    client?.request({ operation: 'readRemovedCalendars', args: {} })
      .then(result => { if (active) setUids(result.uids) }, () => {})
    return () => { active = false; client?.close() }
  }, [])
  return uids.map(uid => <Row key={uid} label={connected('label')} value={lists('removed')} href={collectionHref({ type: 'calendar', uid })} />)
}
