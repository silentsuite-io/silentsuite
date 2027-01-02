'use client'

import { useEffect, useRef, useState } from 'react'
import { useRouter } from 'next/navigation'
import { useTranslations } from 'next-intl'
import { Button, Input } from '@silentsuite/ui'
import { useAuthStore } from '@/app/stores/use-auth-store'
import { ErasureStatus } from '@/app/components/erasure-status'
import { isAccountGone, withSessionLock } from '@/app/lib/hosted-session'
import { deletionMode, type DeletionMode } from './erasure-enabled'
import { useEtebaseStore } from '@/app/stores/use-etebase-store'
import { endCloudBackup } from '@/app/lib/cloud-backup/client'
import { BILLING_API_URL } from '@/app/lib/config'
import { SignOutDialog } from '@/app/components/SignOutDialog'
import {
  captureSignOutAccount,
  isSignOutAccountCurrent,
  readLocalOnlyChanges,
  type LocalOnlyChanges,
  type SignOutAccount,
} from '@/app/lib/local-only-changes'
import { captureAccountOwner, classifyAccountMode, isAccountOwner, type AccountOwner } from './account-mode'

import { paymentRetryDate } from './hosted-erasure'
import { HostedErasure, usePaymentHoldMessage } from './hosted-erasure-section'

export function DeleteAccountSection({ mode, mfaEnabled }: { mode: 'hosted' | 'local'; mfaEnabled?: boolean }) {
  const userId = useAuthStore(s => s.user?.id)
  if (mode === 'local') return <ExistingAccountAction mode="local" />
  if (!userId) return null
  // Resolve outstanding requests before checking eligibility for new ones.
  // HostedErasure also checks on dialog close after a lost response.
  return (
    <ErasureStatus key={userId} userId={userId}>
      <HostedAccountAction userId={userId} mfaEnabled={mfaEnabled} />
    </ErasureStatus>
  )
}

function HostedAccountAction({ userId, mfaEnabled }: { userId: string; mfaEnabled?: boolean }) {
  const t = useTranslations('Erasure')
  const [mode, setMode] = useState<DeletionMode>()
  useEffect(() => {
    let current = true
    const owner = captureAccountOwner()
    void deletionMode(userId).then(result => {
      if (current) setMode(isAccountOwner(owner) && owner.user?.id === userId ? result : 'unavailable')
    })
    return () => { current = false }
  }, [userId])

  if (!mode) return <p role="status">{t('waiting')}</p>
  if (mode === 'unavailable') return <p role="status">{t('unavailable')}</p>
  if (mode === 'erasure') return <HostedErasure mfaEnabled={mfaEnabled} />
  return <ExistingAccountAction mode="hosted" />
}

function ExistingAccountAction({ mode }: { mode: 'hosted' | 'local' }) {
  const router = useRouter()
  const t = useTranslations('CloudBackup')
  const paymentHoldMessage = usePaymentHoldMessage()
  const erasure = useTranslations('Erasure')
  const d = useTranslations('DeleteAccount')
  const { logout } = useAuthStore()
  const [dialogOpen, setDialogOpen] = useState(false)
  const [confirmText, setConfirmText] = useState('')
  const [deleting, setDeleting] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const ownerRef = useRef<AccountOwner | null>(null)
  // A deletion was sent for this account. Its answer can get lost, or come after a later try.
  const sentFor = useRef<string | null>(null)
  // Leaving Security while Sync disconnects must stop the later Billing request.
  useEffect(() => () => { ownerRef.current = null }, [])
  // A device sign-out deletes this device's offline changes and held note text, so it counts
  // them first, as the header's Log out does (#1113 D1).
  const [signOutCheck, setSignOutCheck] = useState<{ account: SignOutAccount; changes: LocalOnlyChanges | null } | null>(null)
  // Self-hosted accounts cannot be erased from here; the action only signs out.
  const isLocal = mode === 'local'
  const confirmToken = isLocal ? 'SIGNOUT' : 'DELETE'

  // logout() clears the user before it yields, so a signed-in user after it
  // returns is a newer account that must not be redirected.
  const signOutAndLeave = async () => {
    await logout()
    if (useAuthStore.getState().user === null) router.push('/')
  }

  const handleDelete = async () => {
    // The dialog was opened for one account; act only if it is still current
    // and still classified the same way.
    const owner = ownerRef.current
    if (!owner || !isAccountOwner(owner) || classifyAccountMode(owner.user) !== mode) {
      setError(d('changed'))
      return
    }

    let backupsOff = false
    setDeleting(true)
    setError(null)

    try {
      if (isLocal) {
        const account = captureSignOutAccount()
        const changes = await readLocalOnlyChanges(account)
        if (!isSignOutAccountCurrent(account) || !isAccountOwner(owner)) {
          setDeleting(false)
          return
        }
        // Changes only on this device, or a count that failed: the same dialog as Log out decides.
        if (changes?.count !== 0) {
          setDialogOpen(false)
          setConfirmText('')
          setDeleting(false)
          setSignOutCheck({ account, changes })
          return
        }
        await signOutAndLeave()
        return
      }

      const requireLegacy = async () => {
        const result = await deletionMode(owner.user?.id)
        if (result !== 'legacy' || ownerRef.current !== owner || !isAccountOwner(owner)
          || classifyAccountMode(owner.user) !== 'hosted') throw new Error(erasure('unavailable'))
      }
      await requireLegacy()
      // Billing's deletion leaves the sync account, whose backups would go on with the stored cloud login.
      try {
        backupsOff = await endCloudBackup(useEtebaseStore.getState().account as Parameters<typeof endCloudBackup>[0])
      } catch {
        setError(t('deletionBlocked'))
        setDeleting(false)
        return
      }
      if (ownerRef.current !== owner || !isAccountOwner(owner)) {
        setDeleting(false)
        return
      }

      const res = await withSessionLock(async () => {
        await requireLegacy()
        sentFor.current = owner.user?.id ?? null
        return fetch(`${BILLING_API_URL}/account`, {
          method: 'DELETE',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ confirmation: confirmText }),
          credentials: 'include',
        }).catch(() => null)
      })

      if (!res?.ok) {
        const body = await res?.json().catch(() => null)
        // No answer, or the browser sent the request again after a dropped connection (401).
        if (!res || res.status === 401 || (res.status >= 500 && !body)) throw new Error(d('unconfirmed'))
        if (res.status === 503 && body?.type === 'https://api.silentsuite.io/errors/account-deletion-incomplete') {
          const retry = paymentRetryDate(body.retryAt)
          if (retry) throw new Error(paymentHoldMessage(retry))
        }
        throw new Error(body?.detail ?? d('failed'))
      }

      // The DELETE already went out with the session it was sent under; never
      // sign out an account that became current while it was pending. Clear
      // the pending state so a still-mounted dialog can be used again.
      if (!isAccountOwner(owner)) {
        setDeleting(false)
        return
      }

      // Clear local auth state
      await signOutAndLeave()
    } catch (err) {
      if (sentFor.current && sentFor.current === owner.user?.id && isAccountOwner(owner)
        && await isAccountGone() && isAccountOwner(owner)) {
        await signOutAndLeave()
        return
      }
      const message = err instanceof Error ? err.message : d('wrong')
      setError(backupsOff ? `${t('backupsOff')} ${message}` : message)
      setDeleting(false)
    }
  }

  return (
    <>
      <section className="rounded-lg border border-red-500/30 bg-red-500/5 p-4 space-y-3">
        <h2 className="text-sm font-semibold text-red-400">{d('title')}</h2>
        <p className="text-xs text-[rgb(var(--muted))]">
          {d(isLocal ? 'local' : 'hosted')}
        </p>
        <Button
          variant="destructive"
          size="sm" className="max-md:min-h-[44px]"
          onClick={() => {
            ownerRef.current = captureAccountOwner()
            setDialogOpen(true)
          }}
        >
          {isLocal ? d('signOutDevice') : d('delete')}
        </Button>
      </section>

      {dialogOpen && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4">
          <div className="w-full max-w-sm rounded-lg border border-[rgb(var(--border))] bg-[rgb(var(--background))] p-6 shadow-xl space-y-4">
            <h3 className="text-sm font-semibold text-[rgb(var(--foreground))]">
              {isLocal ? d('confirmSignOut') : d('confirmDelete')}
            </h3>
            <p className="text-xs text-[rgb(var(--muted))]">
              {d.rich('type', { token: confirmToken, b: (text) => <span className="font-mono font-semibold text-red-400">{text}</span> })}
            </p>

            <Input
              value={confirmText}
              onChange={(e) => setConfirmText(e.target.value)}
              placeholder={d('placeholder', { token: confirmToken })}
              autoFocus
            />

            {error && <p className="text-xs text-red-400">{error}</p>}

            <div className="flex justify-end gap-2">
              <Button
                variant="ghost"
                disabled={!isLocal && deleting}
                size="sm" className="max-md:min-h-[44px]"
                onClick={() => {
                  setDialogOpen(false)
                  setConfirmText('')
                  setError(null)
                }}
              >
                {d('cancel')}
              </Button>
              <Button
                variant="destructive"
                size="sm" className="max-md:min-h-[44px]"
                disabled={confirmText !== confirmToken || deleting}
                onClick={handleDelete}
              >
                {isLocal
                  ? (deleting ? d('signingOut') : d('signOut'))
                  : (deleting ? d('deleting') : d('confirm'))}
              </Button>
            </div>
          </div>
        </div>
      )}
      {signOutCheck && (
        <SignOutDialog
          account={signOutCheck.account}
          changes={signOutCheck.changes}
          onLogout={signOutAndLeave}
          onClose={() => setSignOutCheck(null)}
        />
      )}
    </>
  )
}
