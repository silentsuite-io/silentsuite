import { useEffect, useState } from 'react'
import { ChevronRight } from 'lucide-react'
import { useTranslations } from 'next-intl'
import { Input } from '@silentsuite/ui'
import { BILLING_API_URL } from './config'

/** A failed check blocks nothing: Billing checks again when the code is used. */
export function useInvitationCode(code: string, enabled: boolean) {
  const [checked, setChecked] = useState<{ code: string; message: 'bonus' | 'valid' | 'unknown' | 'failed'; creator?: boolean }>()
  // A friend's code, a creator's code or the name from a creator's link.
  const valid = /^[A-Z0-9-]{1,64}$/.test(code)
  useEffect(() => {
    setChecked(undefined)
    if (!enabled || !valid) return
    const controller = new AbortController()
    // Names have any length, so wait for a pause in typing.
    const timer = setTimeout(async () => {
      try {
        const response = await fetch(BILLING_API_URL + '/referrals/check', {
          method: 'POST', credentials: 'omit', cache: 'no-store', redirect: 'error', referrerPolicy: 'no-referrer',
          headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ code }), signal: controller.signal,
        })
        const offer = response.ok ? await response.json() : null
        if (!controller.signal.aborted) setChecked({ code, creator: offer?.creator === true,
          message: response.status === 404 ? 'unknown' : offer?.months === 3 ? 'bonus' : offer?.months === 0 ? 'valid' : 'failed' })
      } catch {
        if (!controller.signal.aborted) setChecked({ code, message: 'failed' })
      }
    }, 600)
    return () => { clearTimeout(timer); controller.abort() }
  }, [code, enabled, valid])
  const current = checked?.code === code ? checked : undefined
  const message = current?.message
  return { message, creator: current?.creator === true, invalid: !!code && (!valid || message === 'unknown'),
    waiting: !!code && valid && !message }
}

export function CodeRow({ open, children }: { open?: boolean; children: React.ReactNode }) {
  const t = useTranslations('InvitationCode')
  const [expanded, setExpanded] = useState(false)
  return <details className="group" open={expanded || open} onToggle={event => setExpanded(event.currentTarget.open)}>
    <summary className="flex cursor-pointer items-center gap-2 text-xs text-[rgb(var(--muted))] hover:text-[rgb(var(--foreground))] transition-colors">
      <ChevronRight className="h-3 w-3 transition-transform group-open:rotate-90" />
      {t('open')}
    </summary>
    <div className="mt-3">{children}</div>
  </details>
}

export function InvitationField({ code, setCode, check, disabled, error, action, focus }: {
  code: string; setCode: (code: string) => void; check: ReturnType<typeof useInvitationCode>
  disabled?: boolean; error?: string; action?: React.ReactNode
  /** Opens the row with the cursor in the field. */
  focus?: boolean
}) {
  const t = useTranslations('InvitationCode')
  const problem = error ?? (check.invalid ? t('unknown') : check.message === 'failed' ? t('failed') : undefined)
  return <CodeRow open={focus || !!code}>
    <div className="flex gap-2">
      <Input autoFocus={focus} id="invitation-code" autoComplete="off" autoCapitalize="characters" spellCheck={false} disabled={disabled}
        className="bg-[rgb(var(--surface))] text-[rgb(var(--foreground))] border-[rgb(var(--border))]"
        value={code} onChange={event => setCode(event.target.value.trim().toUpperCase())}
        aria-label={t('label')} aria-invalid={!!problem} aria-describedby="invitation-code-help" />
      {action}
    </div>
    {/* The line keeps its height, so the form below never moves. */}
    <p id="invitation-code-help" role="status"
      className={'mt-1.5 min-h-4 text-xs ' + (problem ? 'text-red-600 dark:text-red-400' : 'text-[rgb(var(--muted))]')}>
      {problem ?? (check.message ? t(check.message) : check.waiting ? t('checking') : '')}
    </p>
  </CodeRow>
}
