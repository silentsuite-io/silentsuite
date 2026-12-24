'use client'

import { useEffect, useState } from 'react'
import { useTranslations } from 'next-intl'
import { ReportFailureLink } from '@/app/components/report-failure-link'
import { isAndroidBundle } from '@/app/lib/android-bundle'
import { isIOSStore } from '@/app/lib/ios-store'
import { ensureFirstNotebook, type SetupResult } from '@/app/lib/first-notebook'
import { useAuthStore } from '@/app/stores/use-auth-store'
import { useEtebaseStore } from '@/app/stores/use-etebase-store'
import { useSyncStore } from '@/app/stores/use-sync-store'

type Failure = Extract<SetupResult, 'failed' | 'list-failed'>
const failureOf = (result: SetupResult): Failure | null => result === 'failed' || result === 'list-failed' ? result : null

export function FirstNotebookSetup({ fingerprint }: { fingerprint: string }) {
  const t = useTranslations('AndroidNotes')
  const firstNotebookName = useTranslations('Notes')('firstNotebookName')
  const needsNotebook = useEtebaseStore(state => state.isInitialized && !state.restoreBlocked &&
    state.domainLoadState.notes === 'loaded' && state.collections.notes.length === 0)
  const canWrite = useAuthStore(state => state.canWrite())
  const online = useSyncStore(state => state.isOnline)
  const accessUnanswered = useAuthStore(state => state.subscriptionStatus === 'billing_unavailable')
  const [failure, setFailure] = useState<Failure | null>(null)
  const [retrying, setRetrying] = useState(false)
  // Counts answered retries: it keys the alert, so a repeated failure is a new element and is announced again.
  const [retries, setRetries] = useState(0)

  // In browsers the first notebook is made only when Notes opens with none. Once this page has shown a notebook,
  // the count dropping to zero (deleted on another device, or access ended) creates nothing, so open tabs cannot
  // each make one; opening Notes again does. The Android app keeps creating it whenever there is none.
  // A listed notebook counts even when its items failed to load.
  const hasNotebook = useEtebaseStore(state => state.isInitialized && state.collections.notes.length > 0)
  const [sawNotebook, setSawNotebook] = useState(false)
  useEffect(() => { if (hasNotebook) setSawNotebook(true) }, [hasNotebook])
  const openOnly = !isAndroidBundle && sawNotebook

  useEffect(() => {
    if (!needsNotebook || openOnly || !canWrite || !online) return
    let active = true
    void ensureFirstNotebook(fingerprint, false, firstNotebookName).then(result => {
      if (active) setFailure(failureOf(result))
    })
    return () => { active = false }
  }, [fingerprint, needsNotebook, openOnly, canWrite, online, firstNotebookName])

  if (!needsNotebook || openOnly) return null
  // The iPhone build reopens offline as read-only before any access check has answered, so it asks for the
  // connection first. An account a check found read-only in this app run keeps the read-only line below.
  if (isIOSStore && !online && accessUnanswered) return <p role="status">{t('setupOffline')}</p>
  // The Android app keeps showing nothing here: released builds show Notes read-only, so the promise in this line
  // would not hold there.
  if (!canWrite) return isAndroidBundle ? null : <p role="status">{t('setupReadOnly')}</p>
  if (!online) return <p role="status">{t('setupOffline')}</p>
  if (!failure) return null
  // Browsers name what failed; the Android app keeps its line.
  const message = isAndroidBundle ? 'setupFailed' : failure === 'list-failed' ? 'setupListFailed' : 'setupNotConfirmed'
  const retry = () => {
    if (retrying) return
    // The Android app hides the line while the attempt runs. Browsers keep it and the button, so focus stays.
    if (isAndroidBundle) setFailure(null)
    else setRetrying(true)
    void ensureFirstNotebook(fingerprint, true, firstNotebookName).then(result => {
      setFailure(failureOf(result))
      setRetrying(false)
      setRetries(count => count + 1)
    })
  }
  return (
    <div>
      <p key={retries} role="alert">{t(message)}</p>
      <ReportFailureLink code="notebook_setup_failed" />
      <button type="button" className="touch-target underline aria-disabled:cursor-default aria-disabled:opacity-50"
        aria-disabled={retrying || undefined} onClick={retry}>{t('retry')}</button>
    </div>
  )
}
