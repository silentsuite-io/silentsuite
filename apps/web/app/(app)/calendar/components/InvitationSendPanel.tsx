'use client'

import { useMemo, useRef, useState } from 'react'
import { useLocale, useTranslations } from 'next-intl'
import { Check, Download, Mail, Share2 } from 'lucide-react'
import { assertInvitationSendable, buildInvitationIcs, resolveTimeZone, MAX_INVITATION_GUESTS, type InvitationIcsInput } from '@silentsuite/core'
import { useUserTimezone } from '@/app/hooks/use-user-timezone'
import { usePreferencesStore } from '@/app/stores/use-preferences-store'
import { inclusiveAllDayEndDate } from '../lib/all-day'
import { getAccountEpoch } from '@/app/lib/account-epoch'
import { createAuthenticatedPaymentFetch } from '@/app/lib/authenticated-payment-fetch'
import { currentInvitationAccess, readEventInvitationExperiment, useInvitationAccess } from '@/app/lib/event-invitations/access'
import { canShareFile, composeHref, downloadInvitation, invitationFile, shareInvitation } from '@/app/lib/event-invitations/device'
import { hostedEventFields, sendHostedBatch, type HostedOutcome } from '@/app/lib/event-invitations/hosted'
import type { PreparedInvitations } from '@/app/lib/event-invitations/prepare'
import { useAuthStore } from '@/app/stores/use-auth-store'

type Status = 'idle' | 'sending' | HostedOutcome | 'handed'
type Method = 'hosted' | 'device'

const focusRing = 'focus:outline-none focus-visible:ring-2 focus-visible:ring-emerald-500/[var(--accent-soft-alpha)] focus-visible:ring-offset-2 focus-visible:ring-offset-[rgb(var(--background))]'
const smallButton = `inline-flex items-center gap-1 rounded-full border border-[rgb(var(--border))] px-2.5 py-1 text-xs font-medium hover:bg-[rgb(var(--surface))] disabled:opacity-50 ${focusRing}`

interface InvitationSendPanelProps {
  plan: PreparedInvitations
  /** "Send invitation" through SilentSuite: offered only when the service is on for this sender. */
  hosted: boolean
  /** "Use my email app". */
  device: boolean
  /** The dialog's account binding: nothing is sent once the account or session changed. */
  epoch: number
  onDone: () => void
}

// Send again uses the saved event, even when the editor contains unsaved changes.
function InvitationSummary({ plan }: { plan: PreparedInvitations }) {
  const t = useTranslations('EventInvitations')
  const locale = useLocale()
  const userZone = useUserTimezone()
  const timeFormat = usePreferencesStore((s) => s.timeFormat)
  const { event, recurrenceId } = plan.current
  const series = !recurrenceId && !!event.recurrenceRule
  const zone = event.allDay ? undefined : resolveTimeZone(event.timezone ?? 'UTC') ?? 'UTC'
  const formatter = new Intl.DateTimeFormat(locale, {
    dateStyle: 'medium',
    ...(zone && { timeZone: zone, timeStyle: 'short', hour12: timeFormat !== '24h' }),
  })
  // Compare canonical names so UTC and Etc/UTC don't appear as different zones.
  const showZone = zone && formatter.resolvedOptions().timeZone !== new Intl.DateTimeFormat(locale, { timeZone: userZone }).resolvedOptions().timeZone
  const end = event.allDay ? inclusiveAllDayEndDate(event.endDate) : event.endDate
  const when = end > event.startDate ? formatter.formatRange(event.startDate, end) : formatter.format(event.startDate)

  return (
    <div className="space-y-1 text-sm [overflow-wrap:anywhere]">
      <h3 id="invitation-send-title" className="text-base font-semibold"><bdi>{event.title}</bdi></h3>
      <p>{t(series ? 'wholeSeries' : 'oneDate')} · {when}{showZone && ` · ${zone}`}</p>
      <p className="text-[rgb(var(--muted))]">{t('organizer')} <bdi>{plan.organizer}</bdi></p>
    </div>
  )
}

/** Shown only after the change was acknowledged by the server: who gets what, and how. */
export function InvitationSendPanel({ plan, hosted: hostedAvailable, device: deviceAvailable, epoch, onDone }: InvitationSendPanelProps) {
  const t = useTranslations('EventInvitations')
  const locale = useLocale()
  // Premium or the switch can end while this is open: the controls go with it.
  const access = useInvitationAccess()
  // A series the hosted service cannot express (an unusual repeat rule) is offered only by email
  // app, and one no invitation file can carry by neither.
  const sendable = useMemo(() => {
    const every = (check: (input: InvitationIcsInput) => unknown) => plan.deliveries.every((d) => {
      try {
        check(d.build(false))
        return true
      } catch {
        return false
      }
    })
    return { hosted: every(hostedEventFields), device: every(assertInvitationSendable) }
  }, [plan])
  const hosted = hostedAvailable && sendable.hosted && access.kind === 'on' && access.hosted
  const device = deviceAvailable && sendable.device && access.kind === 'on' && access.device
  const [chosen, setMethod] = useState<Method>(hosted ? 'hosted' : 'device')
  const method: Method = !hosted ? 'device' : !device ? 'hosted' : chosen
  /** Asked again on every action: the same account, still allowed to send this way. */
  const mayUse = (way: Method) => {
    const now = currentInvitationAccess()
    return getAccountEpoch() === epoch && now.kind === 'on' && now[way]
  }
  const [includeDescription, setIncludeDescription] = useState(false)
  const [status, setStatus] = useState<Record<string, Status>>(() => Object.fromEntries(plan.deliveries.map((d) => [d.id, 'idle'])))
  // A message, once built, stays exactly as it was for every retry (same request ID, same content).
  const frozen = useRef(new Map<string, InvitationIcsInput>())
  const account = useRef(useAuthStore.getState().user?.id ?? null).current
  const attempted = Object.values(status).some((s) => s !== 'idle')
  const busy = Object.values(status).includes('sending')
  const requestCount = plan.deliveries.filter((d) => d.method === 'REQUEST').length

  const messageFor = (id: string): InvitationIcsInput => {
    let input = frozen.current.get(id)
    if (!input) {
      input = plan.deliveries.find((d) => d.id === id)!.build(includeDescription)
      frozen.current.set(id, input)
    }
    return input
  }

  const sendHosted = async (ids: string[]) => {
    if (ids.length === 0 || !mayUse('hosted')) return
    setStatus((s) => ({ ...s, ...Object.fromEntries(ids.map((id) => [id, 'sending'])) }))
    // One request per method and identical event fields, at most ten recipients each: cancelling a
    // series also tells the guests of its single dates, which can be more.
    const batches = new Map<string, { input: InvitationIcsInput; ids: string[] }>()
    for (const id of ids) {
      const input = messageFor(id)
      // The event fields carry no recipient; per-guest occurrences (overrides) differ and split batches.
      const key = JSON.stringify([input.method, hostedEventFields(input)])
      const batch = batches.get(key) ?? { input, ids: [] }
      batch.ids.push(id)
      batches.set(key, batch)
    }
    const fetcher = createAuthenticatedPaymentFetch(account, epoch, readEventInvitationExperiment)
    const language = ['en', 'it', 'de'].includes(locale) ? locale : 'en'
    const requests = [...batches.values()].flatMap(({ input, ids: all }) =>
      Array.from({ length: Math.ceil(all.length / MAX_INVITATION_GUESTS) }, (_, i) => (
        { input, ids: all.slice(i * MAX_INVITATION_GUESTS, (i + 1) * MAX_INVITATION_GUESTS) }
      )))
    for (const { input, ids: batchIds } of requests) {
      if (getAccountEpoch() !== epoch) return
      if (!mayUse('hosted')) {
        // Not sent, and it can be tried again should access return.
        setStatus((s) => ({ ...s, ...Object.fromEntries(batchIds.map((id) => [id, 'failed'])) }))
        continue
      }
      const outcomes = await sendHostedBatch(fetcher, {
        method: input.method,
        locale: language,
        organizer: plan.organizer,
        recipients: batchIds.map((id) => ({ email: messageFor(id).guest, requestId: id })),
        event: hostedEventFields(input),
      })
      if (getAccountEpoch() !== epoch) return
      setStatus((s) => ({ ...s, ...Object.fromEntries(batchIds.map((id) => [id, outcomes.get(id) ?? 'unknown'])) }))
    }
  }

  const handOver = async (id: string, share: boolean) => {
    if (!mayUse('device')) return
    const input = messageFor(id)
    const file = invitationFile(buildInvitationIcs(input), input.method)
    if (share) {
      const result = await shareInvitation(file)
      if (result === 'failed') {
        // Access can change while the system share sheet is open.
        if (!mayUse('device')) return
        downloadInvitation(file)
      }
      if (result === 'cancelled') return
    } else {
      downloadInvitation(file)
    }
    setStatus((s) => ({ ...s, [id]: 'handed' }))
  }

  const canShare = useMemo(() => {
    try {
      return canShareFile(invitationFile('', 'REQUEST'))
    } catch {
      return false
    }
  }, [])

  const pending = plan.deliveries.filter((d) => status[d.id] === 'idle').map((d) => d.id)

  // Neither way is open (access ended, the event cannot be carried, or the hosted service is
  // unavailable and the app may not hand files to a mail app): say so, and offer no controls.
  if (!hosted && !device) {
    return (
      <section className="space-y-4" aria-labelledby="invitation-send-title" data-testid="invitation-send">
        <h3 id="invitation-send-title" className="text-base font-semibold">{t('sendTitle')}</h3>
        <p className="text-sm text-[rgb(var(--muted))]">{t('unavailable')}</p>
        <div className="flex justify-end">
          <button type="button" onClick={onDone} className={`rounded-full px-4 py-2 text-sm font-medium text-[rgb(var(--muted))] hover:bg-[rgb(var(--surface))] ${focusRing}`}>
            {t('done')}
          </button>
        </div>
      </section>
    )
  }

  return (
    <section className="space-y-4" aria-labelledby="invitation-send-title" data-testid="invitation-send">
      <InvitationSummary plan={plan} />

      {hosted && device && (
        <fieldset className="space-y-2">
          <legend className="sr-only">{t('sendTitle')}</legend>
          <label className="flex items-start gap-2 text-sm">
            <input type="radio" name="invitation-method" checked={method === 'hosted'} onChange={() => setMethod('hosted')} className="mt-0.5 accent-emerald-600" />
            <span>
              {t('sendInvitation')}
              <span className="block text-xs text-[rgb(var(--muted))]">{t('notEncrypted')}</span>
            </span>
          </label>
          <label className="flex items-center gap-2 text-sm">
            <input type="radio" name="invitation-method" checked={method === 'device'} onChange={() => setMethod('device')} className="accent-emerald-600" />
            {t('useEmailApp')}
          </label>
        </fieldset>
      )}
      {hosted && !device && <p className="text-xs text-[rgb(var(--muted))]">{t('notEncrypted')}</p>}

      {plan.hasDescription && (
        <label className="flex items-center gap-2 text-sm">
          <input
            type="checkbox"
            checked={includeDescription}
            disabled={attempted}
            onChange={(e) => setIncludeDescription(e.target.checked)}
            className="accent-emerald-600"
          />
          {t('includeDescription')}
        </label>
      )}

      {method === 'device' && <p className="text-xs text-[rgb(var(--muted))]">{t('attachFile')}</p>}

      <ul className="space-y-2">
        {plan.deliveries.map((delivery) => {
          const state = status[delivery.id]
          return (
            <li key={delivery.id} className="flex flex-wrap items-center gap-2 text-sm">
              <span className="min-w-0 flex-1 truncate">{delivery.guest}</span>
              {delivery.method === 'CANCEL' && <span className="text-xs text-[rgb(var(--muted))]">{t('cancellation')}</span>}
              {state === 'sent' && <span className="text-xs text-emerald-700 dark:text-emerald-400">{t('sent')}</span>}
              {state === 'failed' && <span className="text-xs text-red-600">{t('failed')}</span>}
              {state === 'unknown' && <span className="text-xs text-amber-700 dark:text-amber-400">{t('unknown')}</span>}
              {state === 'sending' && <span className="text-xs text-[rgb(var(--muted))]">{t('sending')}</span>}
              {state === 'handed' && <Check className="h-4 w-4 text-emerald-600" aria-label={t('handedOver')} />}
              {method === 'hosted' && (state === 'failed' || state === 'unknown') && (
                <button type="button" className={smallButton} disabled={busy} onClick={() => void sendHosted([delivery.id])}>{t('retry')}</button>
              )}
              {method === 'device' && state !== 'sent' && state !== 'sending' && (
                <>
                  <button type="button" className={smallButton} onClick={() => void handOver(delivery.id, canShare)}>
                    {canShare ? <Share2 className="h-3.5 w-3.5" /> : <Download className="h-3.5 w-3.5" />}
                    {canShare ? t('share') : t('download')}
                  </button>
                  <a
                    className={smallButton}
                    onClick={(event) => { if (!mayUse('device')) event.preventDefault() }}
                    href={composeHref(delivery.guest, t(delivery.method === 'CANCEL' ? 'subjectCancel' : 'subjectRequest'))}
                  >
                    <Mail className="h-3.5 w-3.5" />
                    {t('compose')}
                  </a>
                </>
              )}
            </li>
          )
        })}
      </ul>

      <div className="flex justify-end gap-2">
        <button type="button" onClick={onDone} className={`rounded-full px-4 py-2 text-sm font-medium text-[rgb(var(--muted))] hover:bg-[rgb(var(--surface))] ${focusRing}`}>
          {attempted ? t('done') : t('notNow')}
        </button>
        {method === 'hosted' && pending.length > 0 && (
          <button
            type="button"
            disabled={busy}
            onClick={() => void sendHosted(pending)}
            className={`rounded-full bg-emerald-700 px-4 py-2 text-sm font-semibold text-white hover:bg-emerald-800 disabled:opacity-50 ${focusRing}`}
          >
            {requestCount > 0 ? t('sendInvitation') : t('send')} ({pending.length})
          </button>
        )}
      </div>
    </section>
  )
}
