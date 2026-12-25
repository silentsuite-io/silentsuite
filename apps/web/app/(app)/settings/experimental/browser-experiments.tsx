'use client'

import { isDesktopBundle } from '@/app/lib/desktop-bundle'
import { isIOSStore } from '@/app/lib/ios-store'
import { OfflineCopySetting } from './offline-copy-setting'
import { useState } from 'react'
import { useEtebaseStore } from '@/app/stores/use-etebase-store'
import { useExperimentalStore } from '@/app/stores/use-experimental-store'

export function BrowserExperiments() {
  return (
    <>
      <OfflineCopySetting />
      {!isIOSStore && !isDesktopBundle && <LiveCalendarSetting />}
    </>
  )
}

function LiveCalendarSetting() {
  const fingerprint = useEtebaseStore((state) => state.accountFingerprint)
  const hydrated = useExperimentalStore((state) => state.hydrated)
  const enabled = useExperimentalStore((state) => !!fingerprint && state.liveCalendarAccounts.includes(fingerprint))
  const connected = useExperimentalStore((state) => state.liveCalendarConnected === fingerprint)
  const unsupported = useExperimentalStore((state) => state.liveCalendarUnsupported === fingerprint)
  const [failed, setFailed] = useState(false)
  return (
    <div className="space-y-3 rounded-lg border border-[rgb(var(--border))] bg-[rgb(var(--surface))] p-4">
      <div className="flex items-center justify-between gap-4">
        <label htmlFor="live-calendar" className="font-medium text-[rgb(var(--foreground))]">Live calendar updates</label>
        <input
          id="live-calendar"
          type="checkbox"
          role="switch"
          checked={enabled}
          disabled={!hydrated || !fingerprint}
          aria-describedby="live-calendar-description"
          className="h-5 w-5 shrink-0 accent-emerald-600 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-emerald-500"
          onChange={() => {
            if (!fingerprint || fingerprint !== useEtebaseStore.getState().accountFingerprint) return
            try {
              useExperimentalStore.getState().setLiveCalendarEnabled(fingerprint, !enabled)
              setFailed(false)
            } catch {
              setFailed(true)
            }
          }}
        />
      </div>
      <p id="live-calendar-description" className="text-sm text-[rgb(var(--muted))]">
        Check for changes sooner on your default calendar while this tab is visible.
        This works with standard SilentSuite calendars you can edit. The setting applies only to this account in this browser.
        Regular sync continues even if live updates are unavailable.
      </p>
      {enabled && <p role="status" className="text-sm text-[rgb(var(--muted))]">
        {connected ? "Connected for live updates." : unsupported ? "This server has no live updates." : "Using regular sync until live updates connect."}
      </p>}
      {failed && <p role="alert">Could not save this setting. Check that browser storage is available and try again.</p>}
    </div>
  )
}
