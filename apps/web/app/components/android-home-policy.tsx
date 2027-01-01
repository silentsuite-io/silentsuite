'use client'

import { useTranslations } from 'next-intl'
import { useContext, useEffect, useRef, useState, type ReactNode } from 'react'
import { applyPhonePalette } from '@/app/lib/android-accent'
import { acceptGuideOffer } from '@/app/lib/android-guide-offer'
import { usePathname, useRouter } from 'next/navigation'
import { AndroidOfflineAccount } from './protected-route'
import { LoadedPage, Opening } from './android-add-intent'
import { OpeningContent, OpeningFrame } from './android-opening'
import { isSnapshotApplied, useDomainSnapshotStore } from '@/app/stores/use-domain-snapshot-store'
import { AndroidSystemSync } from './system-sync-page'
import { publishAndroidCalendars } from '@/app/lib/hosted-caldav/android'
import { connectAndroidSettings } from '@/app/lib/android-settings-channel'
import { androidNotesPresentationVersion, androidPageDomain, androidPresentationRevision, changeAndroidIntegration, publishAndroidNotesOwner, publishAndroidOfflineBinding, publishAndroidPresentation, publishAndroidUnsyncedNotes, setAndroidNotesUnverified, useAndroidNotesVisible, useAndroidPresentation } from '@/app/lib/android-presentation'
import { allowsAndroidQueueReplay, androidBoundAccount, checkAndroidSession, isAndroidAppPage } from '@/app/lib/android-bundle'
import { hasOpenEditor } from '@/app/lib/open-editor'
import { offerNoteTarget } from '@/app/lib/android-note-target'
import { showWarningToast } from '@/app/stores/use-toast-store'
import { useAuthStore } from '@/app/stores/use-auth-store'
import { useEtebaseStore } from '@/app/stores/use-etebase-store'
import { useSyncStore } from '@/app/stores/use-sync-store'
import { countNoteTextOnlyInPage, settleNoteTextForCount } from '@/app/stores/use-note-store'
import { logger } from '@/app/lib/logger'
import { getSafeErrorDetails } from '@/app/lib/privacy-safe-errors'
import { getAccountEpoch, isCurrentAccountEpoch } from '@/app/lib/account-epoch'

export function AndroidHomePolicy({ children }: { children: ReactNode }) {
  const t = useTranslations('AndroidSettings')
  const router = useRouter()
  const opening = useContext(Opening)
  const offline = useContext(AndroidOfflineAccount)
  const path = usePathname()
  const [openingGuide, setOpeningGuide] = useState(false)
  useEffect(() => {
    if (path?.replace(/\/$/, '') === '/settings/android') setOpeningGuide(false)
  }, [path, openingGuide])
  const [ready, setReady] = useState(false)
  const [retry, setRetry] = useState(0)
  const [failed, setFailed] = useState(false)
  const visible = useAndroidPresentation()
  const notesVisible = useAndroidNotesVisible()
  const previousNotesVisible = useRef(false)
  const previous = useRef<typeof visible | null>(null)
  const refreshAfterInitialization = useRef(false)
  const initialized = useEtebaseStore(state => state.isInitialized)
  const fingerprint = useEtebaseStore(state => state.accountFingerprint)
  const accountEpoch = getAccountEpoch()

  useEffect(() => {
    const client = connectAndroidSettings()
    const boundAccount = androidBoundAccount()
    let admittedFingerprint: string | null = null
    let profileChanged = false
    const readFingerprint = () => {
      const { isAuthenticated, user } = useAuthStore.getState()
      const state = useEtebaseStore.getState()
      if (profileChanged || !isCurrentAccountEpoch(accountEpoch) || !isAuthenticated || !boundAccount ||
          androidBoundAccount() !== boundAccount || checkAndroidSession(user?.email || offline?.email, boundAccount) !== 'allowed' ||
          (offline && (!offline.sessionCurrent() || (state.accountFingerprint && state.accountFingerprint !== offline.fingerprint))) ||
          (admittedFingerprint !== null && state.accountFingerprint !== admittedFingerprint)) {
        profileChanged = true
        return null
      }
      if (!state.account || !state.accountFingerprint || !allowsAndroidQueueReplay(accountEpoch, state.accountFingerprint)) return null
      admittedFingerprint = state.accountFingerprint
      return admittedFingerprint
    }
    const revokeNotes = () => publishAndroidNotesOwner('native', readFingerprint)
    if (!client) {
      // The debug asset-only entry intentionally has no native channel.
      publishAndroidOfflineBinding(undefined, readFingerprint)
      revokeNotes()
      if (offline) { setReady(false); setFailed(true); return }
      publishAndroidPresentation({ calendar: true, tasks: true, contacts: true })
      setReady(true)
      return
    }
    let active = true
    let read = 0
    // A notification, widget or Android settings asked for a page of exactly this account.
    const openDestination = async () => {
      const allowed = () => {
        readFingerprint()
        return active && !profileChanged
      }
      if (!allowed()) return
      const { path } = await client.request({ operation: 'takeDestination', args: {} }).catch(() => ({ path: null }))
      if (!path || !allowed() || !isAndroidAppPage(path.split('#')[0])) return
      // Leave an open editor and its draft alone.
      if (hasOpenEditor()) showWarningToast(t('finishEditing'))
      else router.push(offerNoteTarget(path) ? '/notes/' : path)
    }
    const refresh = async () => {
      const reading = ++read
      const revision = androidPresentationRevision()
      const notesVersion = androidNotesPresentationVersion()
      const currentRead = () => active && reading === read && isCurrentAccountEpoch(accountEpoch)
        && notesVersion === androidNotesPresentationVersion()
      const drainNotes = async () => {
        setAndroidNotesUnverified(true)
        await changeAndroidIntegration('notes', settleNoteTextForCount)
        return currentRead() && countNoteTextOnlyInPage() === 0
      }
      readFingerprint()
      try {
        // Only the authenticated shell may confirm a matching restored session to the launcher.
        // The earlier offline admission probe sends no confirmation.
        const auth = useAuthStore.getState()
        const restored = !offline && auth.isAuthenticated && boundAccount && androidBoundAccount() === boundAccount &&
          checkAndroidSession(auth.user?.email, boundAccount) === 'allowed'
        const presentation = await client.request({ operation: 'readPresentation', args: restored ? { restored: true } : {} })
        if (restored && presentation.guidePending) return
        // Focus and startup can read concurrently. The earlier reply may own the one-shot offer.
        if (presentation.guideOffer && restored && active && !profileChanged && androidBoundAccount() === boundAccount &&
            acceptGuideOffer(accountEpoch)) {
          setOpeningGuide(true)
          router.push('/settings/android/#transfers')
        }
        if (!currentRead()) return
        if (presentation.phonePalette) applyPhonePalette(presentation.phonePalette)
        if (offline && (!offline.current() || presentation.offlineBinding !== offline.binding)) {
          publishAndroidOfflineBinding(undefined, readFingerprint)
          publishAndroidCalendars()
          revokeNotes()
          setReady(false)
          setFailed(true)
          return
        }
        publishAndroidCalendars(readFingerprint)
        if (presentation.notesEditor === 'web') {
          setAndroidNotesUnverified(false)
          publishAndroidNotesOwner('web', readFingerprint, notesVersion)
        } else if (countNoteTextOnlyInPage() === 0 || await drainNotes()) {
          publishAndroidNotesOwner(presentation.notesEditor, readFingerprint, notesVersion)
        }
        if (!currentRead()) return
        publishAndroidOfflineBinding(presentation.offlineBinding, readFingerprint)
        publishAndroidPresentation(presentation, revision)
        publishAndroidUnsyncedNotes(!!presentation.unsyncedNotes)
        setReady(true)
        setFailed(false)
        if (presentation.destination) await openDestination()
      } catch {
        if (!currentRead()) return
        publishAndroidOfflineBinding(undefined, readFingerprint)
        publishAndroidCalendars()
        setFailed(true)
        try {
          if (await drainNotes()) publishAndroidNotesOwner('native', readFingerprint, notesVersion)
        } catch {
          // A draft may still be held in this page. Keep the editor mounted with writes paused.
        }
      }
    }
    void refresh()
    window.addEventListener('focus', refresh)
    const pauseNotes = () => setAndroidNotesUnverified(true)
    window.addEventListener('pagehide', pauseNotes)
    window.addEventListener('pageshow', refresh)
    return () => {
      active = false
      publishAndroidOfflineBinding(undefined, readFingerprint)
      publishAndroidCalendars()
      revokeNotes()
      client.close()
      window.removeEventListener('focus', refresh)
      window.removeEventListener('pagehide', pauseNotes)
      window.removeEventListener('pageshow', refresh)
    }
  }, [retry, accountEpoch, offline, router])

  useEffect(() => {
    if (!ready) return
    const before = previous.current
    previous.current = visible
    if ((before && (Object.keys(visible) as (keyof typeof visible)[]).some(type => !before[type] && visible[type]))
      || (initialized && !previousNotesVisible.current && notesVisible)) {
      refreshAfterInitialization.current = true
    }
    previousNotesVisible.current = notesVisible
    if (!initialized) return
    const restored = useEtebaseStore.getState().updateAndroidDomainTracking()
    if (!refreshAfterInitialization.current && restored.length === 0) return
    refreshAfterInitialization.current = false
    const epoch = getAccountEpoch()
    // Replayed writes stay fenced by the current web account and type visibility.
    void useSyncStore.getState().replayOfflineQueue()
      .catch(error => logger.warn('[android-home] Could not replay pending changes', getSafeErrorDetails(error)))
      .then(() => {
        if (isCurrentAccountEpoch(epoch)) useSyncStore.getState().simulateSyncCycle()
      })
  }, [ready, visible, initialized, notesVisible, fingerprint])

  if (opening && !ready && !failed && !openingGuide) return <OpeningFrame path={path} navigate={href => router.push(href)} />
  if (!ready || (openingGuide && !failed)) return (
    <div className="p-6 text-sm text-[rgb(var(--foreground))]">
      <p role="status">{failed ? t('settingsLoadFailed') : t('loadingSettings')}</p>
      {failed && <button type="button" className="mt-3 min-h-11 rounded-lg border px-4" onClick={() => setRetry(value => value + 1)}>{t('retry')}</button>}
    </div>
  )
  return children
}

export function AndroidDomainRoute({ children }: { children: ReactNode }) {
  const visible = useAndroidPresentation()
  const path = usePathname()
  const domain = androidPageDomain(path)
  // Keep the tab, but never mount the web editor or grant its data store access in system mode.
  if (domain && !visible[domain]) return <AndroidSystemSync key={`${getAccountEpoch()}-${domain}`} type={domain} />
  return children
}

export function AndroidPageReady({ children }: { children: ReactNode }) {
  const path = usePathname()
  const domain = androidPageDomain(path)
  const page = path.replace(/\/$/, '') === '/notes' ? 'notes' : domain
  const applied = useDomainSnapshotStore(s => !!page && isSnapshotApplied(s.appliedEpoch, page))
  const loading = useEtebaseStore(s => page && !s.isInitialized && !s.restoreBlocked && s.domainLoadState[page] !== 'failed')
  const loaded = useEtebaseStore(s => page && s.domainLoadState[page] === 'loaded')

  if (loading && !applied) return <OpeningContent key={path} path={path} />
  return <LoadedPage.Provider value={loaded && applied ? path : null}>{children}</LoadedPage.Provider>
}
