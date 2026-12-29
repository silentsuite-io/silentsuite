'use client'

import { useLayoutEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { useTranslations } from 'next-intl'
import { ModalDialog } from './modal-dialog'
import { reviewDeviceSignOut } from '@/app/lib/android-device-sign-out'
import { isSignOutAccountCurrent, type SignOutAccount } from '@/app/lib/local-only-changes'
import { useAndroidOverlayBack } from '@/app/lib/use-android-overlay-back'
import { useEtebaseStore } from '@/app/stores/use-etebase-store'
import { useAuthStore } from '@/app/stores/use-auth-store'

/**
 * Both entry points end in Android's question. Only Android can count the phone's copies and confirm removal,
 * so a question here would ask the same thing twice. This only bridges the moment until Android shows it.
 */
export function AndroidSignOutReview({ account, onClose }: { account: SignOutAccount; onClose: () => void }) {
  const t = useTranslations('AndroidSettings')
  const signOut = useTranslations('SignOut')
  const email = useAuthStore(s => s.user?.email)
  const fingerprint = useEtebaseStore(s => s.accountFingerprint)
  const initialEmail = useRef(email)
  const [failed, setFailed] = useState(false)
  const [attempt, setAttempt] = useState(0)
  const open = useRef(true)
  const closeRef = useRef(onClose)
  closeRef.current = onClose
  const close = () => {
    open.current = false
    onClose()
  }
  useAndroidOverlayBack(true, close)

  useLayoutEffect(() => {
    open.current = true
    let cancelled = false
    const active = () => !cancelled && open.current
    void reviewDeviceSignOut(account, active).then(result => {
      if (!active()) return
      if (result === 'opened') closeRef.current()
      else setFailed(true)
    })
    return () => {
      cancelled = true
      open.current = false
    }
  }, [account, attempt])

  // A new account must never inherit the previous account's count or confirmation.
  useLayoutEffect(() => {
    if (fingerprint !== account.accountFingerprint || email !== initialEmail.current || !isSignOutAccountCurrent(account)) {
      open.current = false
      closeRef.current()
    }
  }, [account, email, fingerprint])

  const message = failed ? t('controlUnavailable') : t('checkingSignOut')
  const button = 'min-h-12 rounded-xl px-4 text-sm font-medium'
  return createPortal(
    <ModalDialog title={t('signOut')} description={message} onClose={close} closeOnEscape className="rounded-3xl max-h-[90dvh] overflow-y-auto">
      <p role={failed ? 'alert' : 'status'} className="mt-3 text-sm text-[rgb(var(--muted))]">{message}</p>
      <div className="mt-5 grid gap-2">
        {failed && <button type="button" className={button + ' bg-emerald-700 text-white'} onClick={() => {
          setFailed(false)
          setAttempt(value => value + 1)
        }}>{t('retry')}</button>}
        <button type="button" className={button} onClick={close}>{signOut('cancel')}</button>
      </div>
    </ModalDialog>,
    document.body,
  )
}
