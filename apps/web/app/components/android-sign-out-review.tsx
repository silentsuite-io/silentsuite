'use client'

import { useLayoutEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { useTranslations } from 'next-intl'
import { ModalDialog } from './modal-dialog'
import { deviceSignOutCount, reviewDeviceSignOut, syncBeforeSignOut } from '@/app/lib/android-device-sign-out'
import { isSignOutAccountCurrent, type SignOutAccount } from '@/app/lib/local-only-changes'
import { useAndroidOverlayBack } from '@/app/lib/use-android-overlay-back'
import { useEtebaseStore } from '@/app/stores/use-etebase-store'
import { useAuthStore } from '@/app/stores/use-auth-store'

/** Both entry points review the same device copies. Only Android can confirm removal. */
export function AndroidSignOutReview({ account, onClose }: { account: SignOutAccount; onClose: () => void }) {
  const t = useTranslations('AndroidSettings')
  const signOut = useTranslations('SignOut')
  const email = useAuthStore(s => s.user?.email)
  const fingerprint = useEtebaseStore(s => s.accountFingerprint)
  const initialEmail = useRef(email)
  const [count, setCount] = useState<number | null>()
  const [stage, setStage] = useState<'review' | 'syncing' | 'opening'>('review')
  const [error, setError] = useState('')
  const open = useRef(true)
  const close = () => {
    open.current = false
    onClose()
  }
  useAndroidOverlayBack(true, close)

  useLayoutEffect(() => {
    open.current = true
    let cancelled = false
    void deviceSignOutCount(account).then(result => {
      if (!cancelled && open.current) setCount(result)
    })
    return () => {
      cancelled = true
      open.current = false
    }
  }, [account])

  // A new account must never inherit the previous account's count or confirmation.
  useLayoutEffect(() => {
    if (fingerprint !== account.accountFingerprint || email !== initialEmail.current || !isSignOutAccountCurrent(account)) {
      open.current = false
      onClose()
    }
  }, [account, email, fingerprint, onClose])

  const run = async (sync: boolean) => {
    if (!isSignOutAccountCurrent(account)) return close()
    setError('')
    if (sync) {
      setStage('syncing')
      try {
        await syncBeforeSignOut(account, true)
      } catch {
        if (open.current) setError(t('changeFailed'))
      }
      if (!open.current) return
      if (!isSignOutAccountCurrent(account)) return close()
      const left = await deviceSignOutCount(account)
      if (!open.current) return
      setCount(left)
    } else {
      setStage('opening')
      const result = await reviewDeviceSignOut(account, () => open.current)
      if (!open.current) return
      if (result === 'opened') return close()
      setError(t('controlUnavailable'))
    }
    if (!isSignOutAccountCurrent(account)) return close()
    setStage('review')
  }

  const busy = stage !== 'review' || count === undefined
  const message = stage === 'syncing' ? signOut('syncing')
    : count === undefined || stage === 'opening' ? t('checkingSignOut')
    : count === null ? signOut('confirmUnknown') : count === 0 ? t('signOutLocalCopies')
      : signOut('unsyncedCount', { count })
  const button = 'min-h-12 rounded-xl px-4 text-sm font-medium disabled:opacity-50'
  return createPortal(
    <ModalDialog title={t('reviewSignOut')} description={message} onClose={close} closeOnEscape className="rounded-3xl max-h-[90dvh] overflow-y-auto">
      <div className="mt-3 space-y-3 text-sm text-[rgb(var(--muted))]">
        {email && <p className="break-all">{email}</p>}
        <p role="status">{message}</p>
        {error && <p role="alert" className="text-[rgb(var(--danger-text))]">{error}</p>}
      </div>
      <div className="mt-5 grid gap-2">
        <button type="button" className={button + ' bg-emerald-700 text-white'} disabled={busy} onClick={() => void run(true)}>{signOut('syncNow')}</button>
        <button type="button" className={button + ' text-[rgb(var(--danger-text))]'} disabled={busy} onClick={() => void run(false)}>{t('continueSignOut')}</button>
        <button type="button" className={button} onClick={close}>{signOut('cancel')}</button>
      </div>
    </ModalDialog>,
    document.body,
  )
}
