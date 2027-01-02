import { useEffect, useRef, useState } from 'react'
import { invitationsAvailable, takeSignupInvite } from '@/app/lib/hosted-referrals'

import { useInvitationCode } from '@/app/lib/invitation-field'

export function useSignupReferral(hostedForm: boolean, creator?: string) {
  const [enabled, setEnabled] = useState<boolean | null>(false)
  const [attempt, setAttempt] = useState(0)
  const [code, setCode] = useState('')
  const [declined, setDeclined] = useState(false)
  const [checking, setChecking] = useState(true)
  const handoffRead = useRef(false)
  useEffect(() => {
    if (!handoffRead.current) {
      handoffRead.current = true
      const invite = takeSignupInvite()
      if (hostedForm) setCode(invite)
    }
    if (!hostedForm) {
      setEnabled(false)
      setCode('')
      return
    }
    let current = true
    setChecking(true)
    // Navigation restores an email or payment checkpoint in its first effect.
    // Let that render retire this read before contacting Billing.
    void Promise.resolve().then(() => current && invitationsAvailable()).then(available => {
      if (!current) return
      setEnabled(available)
      if (available === false) setCode('')
      setChecking(false)
    })
    return () => { current = false }
  }, [hostedForm, attempt])

  // The existing creator route remains available while invitation admission is unknown.
  const linked = !declined && !code ? creator : undefined
  const shown = code || (enabled && linked ? linked.toUpperCase() : '')
  const check = useInvitationCode(shown, enabled === true && hostedForm, true)
  const readFailed = !!code && !checking && enabled === null
  return { check, enabled: enabled === true && hostedForm, code: shown, linked, setCode, readFailed,
    edit: (value: string) => { setDeclined(true); setCode(value) },
    retry: () => setAttempt(n => n + 1), waitingForInvite: (!!code && (checking || readFailed)) || check.waiting }
}
