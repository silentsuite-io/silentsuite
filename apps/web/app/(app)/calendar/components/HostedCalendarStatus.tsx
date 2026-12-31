'use client'

import { useTranslations } from 'next-intl'
import { hostedEvents, useHostedEvents } from '@/app/stores/hosted-events'
import { held } from '@/app/lib/hosted-events/proposals'

export function HostedCalendarStatus() {
  const t = useTranslations('ConnectedStatus')
  const { calendars, unavailable } = useHostedEvents()
  if (!calendars.length && !unavailable) return null
  return <section aria-label={t('calendars')} className="space-y-2 px-1 text-sm">
    {unavailable && <p role="status">{t('refreshFailed')}</p>}
    {calendars.map(({ id, name, visible, source, stale, proposals }) => (
      <div key={id} className="break-words">
        <label><input type="checkbox" className="accent-emerald-700" checked={visible}
          onChange={() => hostedEvents()?.toggle(id)} /> {name}</label>
        <span className="ml-2 text-[rgb(var(--muted))]">{source.state === 'paused' ? t('pausedSource')
          : source.state !== 'active' ? t('waiting') : stale ? t('stale')
          : source.rights.length <= 1 ? t('view') : t('connected')}
          {source.pending > 0 && ` · ${t('pending', { count: source.pending })}`}</span>
        {proposals.map(p => <details key={p.body.opId} className="ml-5 mt-1">
          <summary className="cursor-pointer">{p.title} · {t(p.phase)}</summary>
          <p>{t(p.body.action)}</p>
          {p.body.action === 'update' && p.body.changes.map(c => <p key={c.field}>
            {t('field', { field: c.field })} · {typeof c.after === 'string' ? c.after : c.after?.value ?? t('remove')}
          </p>)}
          {held(p) && p.phase !== 'unknown' && <button type="button" className="underline"
            onClick={() => hostedEvents()?.dismiss(id, p)}>{t('discard')}</button>}
        </details>)}
      </div>
    ))}
  </section>
}
