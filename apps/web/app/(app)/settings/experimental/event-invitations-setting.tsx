'use client'

import { useState } from 'react'
import { useTranslations } from 'next-intl'
import { isAndroidBundle } from '@/app/lib/android-bundle'
import { useEventInvitationsEnabled, writeEventInvitationExperiment } from '@/app/lib/event-invitations/access'

/** Switch for "Invite people" in the event editor. Off by default, per browser. */
export function EventInvitationsSetting() {
  const t = useTranslations('Experiments')
  const enabled = useEventInvitationsEnabled()
  const [failed, setFailed] = useState(false)

  const toggle = () => {
    try {
      writeEventInvitationExperiment(!enabled)
      setFailed(false)
    } catch {
      setFailed(true)
    }
  }

  return (
    <div className="space-y-3 rounded-lg border border-[rgb(var(--border))] bg-[rgb(var(--surface))] p-4">
      <div className="flex items-center justify-between gap-4">
        <label htmlFor="enable-event-invitations" className="font-medium text-[rgb(var(--foreground))]">{t('eventInvitationsTitle')}</label>
        <input
          id="enable-event-invitations"
          type="checkbox"
          role="switch"
          checked={enabled}
          onChange={toggle}
          aria-describedby="event-invitations-experiment-description"
          className="h-5 w-5 shrink-0 accent-emerald-600 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[rgb(var(--focus-ring))]"
        />
      </div>
      <p id="event-invitations-experiment-description" className="text-sm text-[rgb(var(--muted))]">{t(isAndroidBundle ? 'eventInvitationsApp' : 'eventInvitations')}</p>
      {failed && <p role="alert" className="text-sm text-[rgb(var(--foreground))]">{t('iosFilesFailed')}</p>}
    </div>
  )
}
