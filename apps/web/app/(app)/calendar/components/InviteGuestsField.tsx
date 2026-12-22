'use client'

import { useState } from 'react'
import { useTranslations } from 'next-intl'
import { Users, X } from 'lucide-react'
import { mailboxKey, MAX_INVITATION_GUESTS, normalizeMailbox } from '@silentsuite/core'
import { PremiumPrompt } from '@/app/components/premium-prompt'

const focusRing = 'focus:outline-none focus:ring-2 focus:ring-emerald-500/[var(--accent-soft-alpha)] focus:ring-offset-2 focus:ring-offset-[rgb(var(--background))]'
// Buttons ring for keyboard focus only; the text box keeps its ring on any focus.
const buttonFocusRing = 'focus:outline-none focus-visible:ring-2 focus-visible:ring-emerald-500/[var(--accent-soft-alpha)] focus-visible:ring-offset-2 focus-visible:ring-offset-[rgb(var(--background))]'

interface InviteGuestsFieldProps {
  guests: string[]
  onChange: (guests: string[]) => void
  /** Hosted Free: the control carries a Premium tag and takes no guests. */
  premium?: boolean
  disabled?: boolean
  /** The organizer, never added as a guest. */
  organizer?: string | null
  /** Shown under the field (an event that cannot be sent as it is, a missing organizer). */
  notice?: string | null
  /** An invited, saved event with nothing changed: send its current invitation again. */
  onSendAgain?: () => void
}

/** "Invite people" below Location: guest addresses as removable chips. */
export function InviteGuestsField({ guests, onChange, premium, disabled, organizer, notice, onSendAgain }: InviteGuestsFieldProps) {
  const t = useTranslations('EventInvitations')
  const [input, setInput] = useState('')
  const [error, setError] = useState<string | null>(null)

  const add = (raw: string): boolean => {
    const parts = raw.split(/[\s,;]+/).filter(Boolean)
    if (parts.length === 0) return true
    const next = [...guests]
    for (const part of parts) {
      const mailbox = normalizeMailbox(part)
      if (!mailbox) {
        setError(t('invalidAddress'))
        return false
      }
      if (organizer && mailboxKey(mailbox) === mailboxKey(organizer)) continue
      if (next.some((guest) => mailboxKey(guest) === mailboxKey(mailbox))) continue
      if (next.length >= MAX_INVITATION_GUESTS) {
        setError(t('guestLimit', { count: MAX_INVITATION_GUESTS }))
        return false
      }
      next.push(mailbox)
    }
    setError(null)
    onChange(next)
    return true
  }

  const commit = () => {
    if (add(input)) setInput('')
  }

  return (
    <div className="space-y-2 rounded-xl border border-[rgb(var(--border))] bg-[rgb(var(--background))]/60 px-3 py-2.5" data-testid="invite-guests">
      <div className="flex items-center gap-2">
        <Users className="h-4 w-4 shrink-0 text-emerald-600 dark:text-emerald-400" />
        <span className="text-sm font-medium text-[rgb(var(--foreground))]">{t('invitePeople')}</span>
        {premium && (
          <span className="rounded-full bg-emerald-500/10 px-2 py-0.5 text-xs font-medium text-emerald-700 dark:text-emerald-400">{t('premium')}</span>
        )}
        {onSendAgain && !premium && (
          <button
            type="button"
            onClick={onSendAgain}
            disabled={disabled}
            className={`ml-auto rounded-full px-3 py-1 text-xs font-medium text-emerald-700 hover:bg-emerald-500/10 disabled:opacity-50 dark:text-emerald-400 ${buttonFocusRing}`}
          >
            {t('sendAgain')}
          </button>
        )}
      </div>
      {premium ? (
        <PremiumPrompt>{t('premiumPrompt')}</PremiumPrompt>
      ) : (
        <>
          {guests.length > 0 && (
            <ul className="flex flex-wrap gap-1.5" aria-label={t('invitePeople')}>
              {guests.map((guest) => (
                <li key={mailboxKey(guest)} className="flex max-w-full items-center gap-1 rounded-full border border-[rgb(var(--border))] bg-[rgb(var(--surface))] py-0.5 pl-2.5 pr-1 text-sm">
                  <span className="truncate">{guest}</span>
                  <button
                    type="button"
                    onClick={() => onChange(guests.filter((g) => g !== guest))}
                    disabled={disabled}
                    aria-label={t('removeGuest', { address: guest })}
                    className={`rounded-full p-0.5 text-[rgb(var(--muted))] hover:text-[rgb(var(--foreground))] disabled:opacity-50 ${buttonFocusRing}`}
                  >
                    <X className="h-3.5 w-3.5" />
                  </button>
                </li>
              ))}
            </ul>
          )}
          {guests.length < MAX_INVITATION_GUESTS && (
            <input
              type="email"
              inputMode="email"
              autoComplete="off"
              value={input}
              disabled={disabled}
              onChange={(e) => {
                setInput(e.target.value)
                setError(null)
              }}
              onKeyDown={(e) => {
                if (e.key === 'Enter' || e.key === ',' || e.key === ';') {
                  e.preventDefault()
                  commit()
                } else if (e.key === 'Backspace' && input === '' && guests.length > 0) {
                  onChange(guests.slice(0, -1))
                }
              }}
              onBlur={commit}
              placeholder={t('guestPlaceholder')}
              aria-label={t('guestPlaceholder')}
              aria-invalid={error ? true : undefined}
              className={`w-full bg-transparent text-sm text-[rgb(var(--foreground))] placeholder:text-[rgb(var(--muted))] ${focusRing}`}
            />
          )}
          {(error || notice) && (
            <p role={error ? 'alert' : undefined} className="text-xs text-[rgb(var(--muted))]">{error ?? notice}</p>
          )}
        </>
      )}
    </div>
  )
}
