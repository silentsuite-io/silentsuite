'use client'

import { usePhoneLayout } from '@/app/hooks/use-match-media'
import { useState, useEffect, useRef, useCallback } from 'react'
import { useTranslations } from 'next-intl'
import { useSyncFailures } from '@/app/lib/sync-activity'
import { getAccountEpoch, isCurrentAccountEpoch } from '@/app/lib/account-epoch'
import { connectAndroidSettings } from '@/app/lib/android-settings-channel'
import { showErrorToast } from '@/app/stores/use-toast-store'
import { isAndroidBundle } from '@/app/lib/android-bundle'
import { useEtebaseStore } from '@/app/stores/use-etebase-store'
import { ACTIVITY_DOMAINS } from '@/app/lib/activity-log'
import { busyDot, useSystemSyncProgress } from './android-sync-status'
import { HOVER_TEXT_STYLE } from './hover-text'
import { ReportFailureLink } from './report-failure-link'
import { RefreshCw } from 'lucide-react'
import { useSyncStore } from '@/app/stores/use-sync-store'
import { formatTimeAgo } from '@/app/lib/format-time-ago'
import type { SyncStatus } from '@silentsuite/core'
import { usePreferencesSyncStore } from '@/app/stores/use-preferences-sync-store'

const dotStyles: Record<SyncStatus, string> = {
  synced: 'bg-success-500 shadow-[0_0_6px_rgba(16,185,129,0.5)]',
  syncing: 'bg-amber-400',
  offline: 'bg-gray-400',
  error: 'bg-red-500 shadow-[0_0_6px_rgba(239,68,68,0.5)]',
}

const ariaLabels: Record<SyncStatus, string> = {
  synced: 'statusSynced',
  syncing: 'statusSyncing',
  offline: 'statusOffline',
  error: 'statusError',
}

// The sync store and provider keep these English values as error codes (problem reports
// match them), so they are translated here, where they are shown. Other text passes through.
const ERROR_KEYS: Record<string, string> = {
  'Sync error occurred': 'errorOccurred',
  'Sync failed': 'errorFailed',
  'Sync initialization failed': 'errorInitFailed',
}

type Translate = ReturnType<typeof useTranslations>

function getTooltipText(t: Translate, status: SyncStatus, lastSyncedAt: Date | null, error: string | null, pendingCount: number, partialLoad = false, heldCount = 0): string {
  const queueSuffix = pendingCount > 0 ? ` ${t('queuedSuffix', { count: pendingCount })}` : ''
  const partialSuffix = partialLoad && status === 'synced' ? ` · ${t('partialSuffix')}` : ''
  // Kept changes wait for the user; whether any reached the server is not always known (#744).
  const heldSuffix = heldCount > 0 ? ` · ${t('heldSuffix', { count: heldCount })}` : ''
  switch (status) {
    case 'synced':
      return (lastSyncedAt ? t('syncedAgo', { time: formatTimeAgo(lastSyncedAt, t) }) : t('synced')) + queueSuffix + partialSuffix + heldSuffix
    case 'syncing':
      return t('syncing') + queueSuffix
    case 'offline':
      return t('offlineSaved') + queueSuffix
    case 'error':
      return (error ? (Object.hasOwn(ERROR_KEYS, error) ? t(ERROR_KEYS[error]) : error) : t('errorRetrying')) + queueSuffix
  }
}

export function SyncIndicator() {
  const phone = usePhoneLayout()
  const compact = phone || isAndroidBundle
  const t = useTranslations('SharedSync')
  const android = useTranslations('AndroidSettings')
  const syncStatus = useSyncStore((s) => s.syncStatus)
  const lastSyncedAt = useSyncStore((s) => s.lastSyncedAt)
  const error = useSyncStore((s) => s.error)
  const simulateSyncCycle = useSyncStore((s) => s.simulateSyncCycle)
  const pendingQueueCount = useSyncStore((s) => s.pendingQueueCount)
  const heldQueueCount = useSyncStore((s) => s.heldQueueCount)
  const partialLoad = useSyncStore((s) => s.partialLoad)
  const preferenceIntegrity = usePreferencesSyncStore((s) => s.integrity)
  const systemProgress = useSystemSyncProgress()
  const system = useTranslations('SystemSync')
  const [showTooltip, setShowTooltip] = useState(false)
  const [tooltipText, setTooltipText] = useState('')
  const intervalRef = useRef<ReturnType<typeof setInterval> | null>(null)

  const online = useSyncStore(s => s.isOnline)
  const repeatedFailure = useSyncFailures(s => s.epoch === getAccountEpoch() && s.count >= 2)
  const domainBanner = useEtebaseStore(s => !s.restoreBlocked && ACTIVITY_DOMAINS.some(domain => s.domainLoadState[domain] === 'failed'))
  const hasLocalCopy = useEtebaseStore(s => s.offlineReplayBlocked !== undefined)
  const isSyncing = syncStatus === 'syncing'
  const isOffline = syncStatus === 'offline'
  const isError = syncStatus === 'error'
  const needsAttention = syncStatus === 'synced' && heldQueueCount > 0
  const syncedWarning = syncStatus === 'synced' && (partialLoad || needsAttention)
  // Keep the live text stable through polling so TalkBack doesn't repeat a standing warning.
  const announceWarning = syncedWarning || (isSyncing && (partialLoad || heldQueueCount > 0))
  const [turning, setTurning] = useState(false)
  // Keep the status dot independent of manual sync feedback.
  // The app's own problem stays visible meanwhile.
  const pulsing = compact && !isOffline && !isError && !syncedWarning && (isSyncing || !!systemProgress)
  const statusLabel = pulsing ? t('statusSyncing') : needsAttention ? t('statusNeedsAttention') : syncedWarning ? t('statusSyncedWarning') : t(ariaLabels[syncStatus])
  const handleSync = useCallback(async () => {
    if (isSyncing || isOffline) return
    if (compact && !window.matchMedia?.('(prefers-reduced-motion: reduce)').matches) setTurning(true)
    simulateSyncCycle()
    if (!isAndroidBundle) return
    const epoch = getAccountEpoch()
    const client = connectAndroidSettings()
    if (!client) return showErrorToast(android('controlUnavailable'))
    try {
      await client.request({ operation: 'syncAll', args: {} })
    } catch {
      if (isCurrentAccountEpoch(epoch)) showErrorToast(android('controlUnavailable'))
    } finally {
      client.close()
    }
  }, [isSyncing, isOffline, simulateSyncCycle, android, compact])

  useEffect(() => {
    if (!isAndroidBundle || isSyncing || isOffline) return
    const main = document.getElementById('main-content')
    if (!main) return
    let start: Touch | undefined
    let distance = 0
    function cancel() {
      start = undefined
      distance = 0
    }
    function begin(event: TouchEvent) {
      cancel()
      if (event.touches.length !== 1 || !(event.target instanceof Element) ||
        event.target.closest('input, textarea, select, [contenteditable], [role="dialog"]')) return
      // Lists inside the shell often own their own scroll position.
      for (let node: Element | null = event.target; node; node = node.parentElement) {
        if (node.scrollTop > 0) return
        if (node === main) break
      }
      start = event.touches[0]
    }
    function move(event: TouchEvent) {
      if (document.body.classList.contains('is-drag-moving')) return cancel()
      const touch = event.touches[0]
      if (!start || !touch || event.touches.length !== 1 || event.defaultPrevented) return cancel()
      distance = touch.clientY - start.clientY
      if (distance < 0 || Math.abs(touch.clientX - start.clientX) > distance) return cancel()
      if (event.cancelable) event.preventDefault()
    }
    function end() {
      // Match the web gesture's 80px threshold after 50% resistance.
      if (distance >= 160) void handleSync()
      cancel()
    }
    main.addEventListener('touchstart', begin, { passive: true })
    main.addEventListener('touchmove', move, { passive: false })
    main.addEventListener('touchend', end)
    main.addEventListener('touchcancel', cancel)
    return () => {
      main.removeEventListener('touchstart', begin)
      main.removeEventListener('touchmove', move)
      main.removeEventListener('touchend', end)
      main.removeEventListener('touchcancel', cancel)
    }
  }, [handleSync, isSyncing, isOffline])

  // Update tooltip text on an interval while visible so relative times stay fresh
  useEffect(() => {
    if (showTooltip) {
      const update = () => {
        const lastSuccess = hasLocalCopy && lastSyncedAt && (isOffline || isError)
          ? ' · ' + t('syncedAgo', { time: formatTimeAgo(lastSyncedAt, t) }) : ''
        setTooltipText(getTooltipText(t, syncStatus, lastSyncedAt, error, pendingQueueCount, partialLoad, heldQueueCount) + lastSuccess)
      }
      update()
      intervalRef.current = setInterval(update, 1000)
    }
    return () => {
      if (intervalRef.current) clearInterval(intervalRef.current)
    }
  }, [t, showTooltip, hasLocalCopy, isOffline, isError, syncStatus, lastSyncedAt, error, pendingQueueCount, partialLoad, heldQueueCount])

  return (
    <div
      className="relative max-md:static flex items-center gap-1.5"
      onMouseEnter={() => setShowTooltip(true)}
      onMouseLeave={() => setShowTooltip(false)}
      onFocus={(event) => { if (event.target.matches(':focus-visible')) setShowTooltip(true) }}
      onBlur={() => setShowTooltip(false)}
    >
      {/* Status dot with smooth transition */}
      <div className="relative">
        <div
          className={`h-2 w-2 rounded-full transition-all duration-300 ${pulsing ? busyDot : syncedWarning ? 'bg-amber-400 shadow-[0_0_6px_rgba(251,191,36,0.45)]' : dotStyles[syncStatus]}`}
          role={isAndroidBundle ? 'img' : 'status'}
          aria-label={statusLabel}
        />
        {isAndroidBundle && <span role="status" className="sr-only">
          {isError || isOffline ? statusLabel
            : announceWarning ? t(heldQueueCount > 0 ? 'statusNeedsAttention' : 'statusSyncedWarning')
              : systemProgress && system(`status.${systemProgress}`)}
        </span>}
        {pendingQueueCount > 0 && (
          <span className="absolute -top-1.5 -right-1.5 flex h-3.5 w-3.5 items-center justify-center rounded-full bg-amber-500 text-[8px] font-bold leading-none text-white">
            {pendingQueueCount > 9 ? '9+' : pendingQueueCount}
          </span>
        )}
      </div>

      {!isAndroidBundle && repeatedFailure && online && !isOffline && !(partialLoad && domainBanner) && <ReportFailureLink reason="sync" />}
      {/* Error label */}
      {preferenceIntegrity === 'failed' && (
        <span
          role="status"
          aria-label={t('preferencesUnverified')}
          className="text-xs text-amber-400"
        >
          <span aria-hidden="true" className="[@container(min-width:46rem)]:hidden">!</span>
          <span className="sr-only [@container(min-width:46rem)]:not-sr-only">{t('preferencesNeedSync')}</span>
        </span>
      )}
      {isError && (
        <button
          onClick={handleSync}
          className="hidden text-xs text-rose-400 hover:text-rose-300 [@container(min-width:46rem)]:inline"
        >
          {t('syncError')}
        </button>
      )}
      {/* Pending count label */}
      {!isError && pendingQueueCount > 0 && (
        <span className="hidden text-xs text-amber-400 [@container(min-width:46rem)]:inline">
          {t('pendingCount', { count: pendingQueueCount })}
        </span>
      )}

      {!isError && heldQueueCount > 0 && (
        <span className="hidden text-xs text-amber-400 [@container(min-width:46rem)]:inline">
          {t('needAttentionCount', { count: heldQueueCount })}
        </span>
      )}

      {/* Sync button */}
      <button
        onClick={handleSync}
        disabled={isSyncing || isOffline}
        className="rounded-md p-1.5 min-h-[44px] min-w-[44px] md:min-h-0 md:min-w-0 flex items-center justify-center text-[rgb(var(--muted))] transition-colors hover:bg-[rgb(var(--surface))] hover:text-[rgb(var(--foreground))] disabled:cursor-not-allowed disabled:opacity-40 focus:outline-none focus-visible:ring-2 focus-visible:ring-emerald-500"
        aria-label={t('syncNow')}
        // The status below says it instead, in one text.
        data-hover-text=""
      >
        <RefreshCw
          className={`h-3.5 w-3.5 transition-transform duration-300 ${compact ? (turning ? 'android-sync-turn' : '') : isSyncing ? 'animate-spin' : ''}`}
          onAnimationIteration={() => {
            // Finish a full turn even when the request completes immediately.
            if (!isSyncing && !systemProgress) setTurning(false)
          }}
        />
      </button>

      {showTooltip && (
        <div className={`${HOVER_TEXT_STYLE} absolute right-0 top-full z-50 mt-1.5 max-md:max-w-full`}>
          {!isSyncing && !isOffline && <div>{t('syncNow')}</div>}
          <div>{tooltipText}</div>
        </div>
      )}
    </div>
  )
}
