'use client'

import { useRef } from 'react'
import { createPortal } from 'react-dom'
import { useTranslations } from 'next-intl'
import { getAccountEpoch } from '@/app/lib/account-epoch'
import { closeInvitationFollowUp, useInvitationFollowUp } from '@/app/lib/event-invitations/follow-up'
import { useFocusTrap } from '@/app/lib/use-focus-trap'
import { InvitationSendPanel } from './InvitationSendPanel'

/** The send step of a change whose editor has closed (a deleted event's cancellations). */
export function InvitationFollowUpDialog() {
  const t = useTranslations('EventInvitations')
  const followUp = useInvitationFollowUp((s) => s.current)
  const dialogRef = useRef<HTMLDivElement>(null)
  const open = !!followUp && followUp.epoch === getAccountEpoch()
  useFocusTrap(dialogRef, open)
  if (!open || typeof document === 'undefined') return null

  return createPortal(
    <>
      <div className="fixed inset-0 z-[200] bg-slate-950/55 backdrop-blur-sm dark:bg-black/75" aria-hidden="true" />
      <div className="fixed inset-0 z-[201] flex items-end justify-center p-0 sm:items-center sm:p-6">
        <div
          ref={dialogRef}
          role="dialog"
          aria-modal="true"
          aria-label={t('sendTitle')}
          tabIndex={-1}
          className="max-h-[90dvh] w-full overflow-y-auto bg-[rgb(var(--background))] px-4 py-5 pb-[max(1.25rem,var(--android-bottom,env(safe-area-inset-bottom)))] text-[rgb(var(--foreground))] shadow-2xl shadow-black/25 focus:outline-none sm:max-w-2xl sm:rounded-3xl sm:border sm:border-[rgb(var(--border))] sm:px-6 sm:py-6"
        >
          <InvitationSendPanel
            key={followUp.plan.deliveries[0]?.id}
            plan={followUp.plan}
            hosted={followUp.hosted}
            device={followUp.device}
            epoch={followUp.epoch}
            onDone={closeInvitationFollowUp}
          />
        </div>
      </div>
    </>,
    document.body,
  )
}
