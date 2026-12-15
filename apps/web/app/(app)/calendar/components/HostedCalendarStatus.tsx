'use client'

import { hostedEvents, useHostedEvents } from '@/app/stores/hosted-events'
import { held } from '@/app/lib/hosted-events/proposals'

const status = {
  local: 'Saved on this device', queued: 'Waiting for the provider', dispatched: 'Sent to the provider',
  unknown: 'Outcome unknown. Check the provider before making another change.',
  conflict: 'The provider version changed. Review it before editing again.',
  denied: 'Permission denied', unsupported: 'Change unsupported', applied: 'Applied',
}

export function HostedCalendarStatus() {
  const { calendars, unavailable } = useHostedEvents()
  if (!calendars.length && !unavailable) return null
  return <section aria-label="Hosted calendars" className="space-y-2 px-1 text-sm">
    {unavailable && <p role="status">Could not refresh connected calendars.</p>}
    {calendars.map(({ id, name, visible, source, stale, proposals }) => (
      <div key={id} className="break-words">
        <label><input type="checkbox" className="accent-emerald-700" checked={visible}
          onChange={() => hostedEvents()?.toggle(id)} /> {name}</label>
        <span className="ml-2 text-[rgb(var(--muted))]">{source.state === 'paused' ? 'Paused'
          : source.state !== 'active' ? 'Waiting for access' : stale ? 'Out of date · View only'
          : source.rights.length <= 1 ? 'View only' : 'Connected'}
          {source.pending > 0 && ' · Pending changes (' + source.pending + ')'}</span>
        {proposals.map(p => <details key={p.body.opId} className="ml-5 mt-1">
          <summary className="cursor-pointer">{p.title} · {status[p.phase]}</summary>
          <p>{p.body.action === 'delete' ? 'Delete the entire event' : p.body.action === 'create' ? 'New event' : 'Proposed changes'}</p>
          {p.body.action === 'update' && p.body.changes.map(c => <p key={c.field}>
            {c.field} · {typeof c.after === 'string' ? c.after : c.after?.value ?? 'Remove'}
          </p>)}
          {held(p) && p.phase !== 'unknown' && <button type="button" className="underline"
            onClick={() => hostedEvents()?.dismiss(id, p)}>Discard my change</button>}
        </details>)}
      </div>
    ))}
  </section>
}
