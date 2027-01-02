'use client'

import { usePhoneLayout } from '@/app/hooks/use-match-media'
import { useRouter } from 'next/navigation'
import { useEffect } from 'react'
import { FreePlanSync } from '@/app/components/free-plan'
import { useTranslations } from 'next-intl'
import { Sidebar } from '@/app/components/sidebar'
import { RightSidebarSlot } from '@/app/components/right-sidebar'
import { Header } from '@/app/components/header'
import { ReadOnlyBanner, DegradedModeBanner } from '@/app/components/read-only-overlay'
import { RestoreBlockedBanner } from '@/app/components/restore-blocked-banner'
import { PartialLoadBanner } from '@/app/components/partial-load-banner'
import { PendingSyncBanner } from '@/app/components/PendingSyncBanner'
import { CloudBackupNotice } from '@/app/components/cloud-backup-notice'
import { OfflineToast } from '@/app/components/OfflineToast'
import { NowFreeDialog } from '@/app/components/now-free-dialog'
import { PremiumDialog } from '@/app/components/premium-offer'
import { ReleaseNotesDialog } from '@/app/components/release-notes-dialog'
import { ToastContainer } from '@/app/components/Toast'
import { FeedbackPrompt } from '@/app/components/feedback-prompt'
import { EmailVerificationBanner } from '@/app/components/EmailVerificationBanner'
import { SyncProvider } from '@/app/providers/sync-provider'
import { AndroidReminderProvider } from '@/app/providers/android-reminder-provider'
import { isIOSStore } from '@/app/lib/ios-store'
import { IOSReminders } from '@/app/providers/ios-reminders'
import { NotificationProvider } from '@/app/providers/notification-provider'
import { useAuthStore } from '@/app/stores/use-auth-store'
import { isDesktopBundle } from '@/app/lib/desktop-bundle'
import { isAndroidBundle } from '@/app/lib/android-bundle'
import { hasOpenEditor } from '@/app/lib/open-editor'
import { isSelfHosted } from '@/app/lib/self-hosted'
import { ExternalSharingPublisher } from '@/app/lib/outbound-caldav/mount'

export default function AuthenticatedShell({ children }: { children: React.ReactNode }) {
  const router = useRouter()
  useEffect(() => {
    if (!isAndroidBundle) return
    function openSettings(event: Event) {
      // Leave an open editor intact. The host can still show repairs over the draft.
      if (hasOpenEditor()) return
      event.preventDefault()
      router.push(event.type === 'androidsyncsettings' ? '/settings/android/#system-sync' : '/settings/account/')
    }
    window.addEventListener('androidsyncsettings', openSettings)
    window.addEventListener('androidaccountsettings', openSettings)
    return () => {
      window.removeEventListener('androidsyncsettings', openSettings)
      window.removeEventListener('androidaccountsettings', openSettings)
    }
  }, [router])

  // Older hosts keep their native padding. Only this shell handles overlapping system bars.
  useEffect(() => {
    if (!isAndroidBundle) return
    const root = document.documentElement
    root.dataset.androidInsets = '1'
    let width = window.innerWidth
    let height = window.innerHeight
    // Rotating with the keyboard open can leave the caret outside a dialog's scroll area.
    function revealEditor() {
      // Dismissing the keyboard adds room. Don't scroll back to a field the user scrolled past.
      const gainedHeight = window.innerWidth === width && window.innerHeight > height
      width = window.innerWidth
      height = window.innerHeight
      if (gainedHeight) return
      const field = document.activeElement
      if (field?.matches('[role="dialog"] textarea, [role="dialog"] input')) {
        field.scrollIntoView({ block: 'nearest', inline: 'nearest' })
      }
    }
    window.addEventListener('resize', revealEditor)
    return () => {
      window.removeEventListener('resize', revealEditor)
      delete root.dataset.androidInsets
    }
  }, [])

  const phone = usePhoneLayout()
  const Delivery = isAndroidBundle ? AndroidReminderProvider : NotificationProvider
  const t = useTranslations('Navigation')
  const readOnly = useAuthStore((s) => s.isReadOnly())
  const degraded = useAuthStore((s) => s.isDegraded())
  // SyncProvider initializes one account per mount. A session refresh that
  // returns another account resets the stores without leaving this shell, so
  // remount the provider for the new account instead of leaving it empty.
  const userId = useAuthStore((s) => s.user?.id)

  return (
      <SyncProvider key={userId}>
        <Delivery>
          <FreePlanSync />
          {isIOSStore && <IOSReminders />}
          {!isAndroidBundle && <ExternalSharingPublisher />}
          {/* dvh follows the visible window; vh (the window with the URL bar hidden) stays the baseline for engines without dvh.
              An open note limits the height to what is left above an iPhone's keyboard (notes/visible-area.ts). */}
          <div className="app-viewport flex h-screen max-h-[var(--note-fit-height,none)] supports-[height:1dvh]:h-dvh bg-[rgb(var(--background))]">
            {/* Skip navigation link for keyboard/screen reader users */}
            <a
              href="#main-content"
              className="sr-only focus:not-sr-only focus:fixed focus:top-2 focus:left-2 focus:z-[200] focus:rounded-lg focus:bg-[rgb(var(--primary-strong))] focus:px-4 focus:py-2 focus:text-sm focus:font-medium focus:text-white focus:shadow-lg"
            >
              {t('skipToContent')}
            </a>
            <Sidebar />
            <div className="flex flex-1 flex-col min-w-0">
              <Header />
              {!isDesktopBundle && <EmailVerificationBanner />}
              <RestoreBlockedBanner />
              <PartialLoadBanner />
              {!isSelfHosted && degraded && <DegradedModeBanner />}
              {!isSelfHosted && readOnly && <ReadOnlyBanner />}
              <PendingSyncBanner />
              <CloudBackupNotice />
              <main id="main-content" data-android-shell={isAndroidBundle || phone || undefined} className="relative z-0 flex-1 overflow-auto page-transition p-2 pb-[max(0.5rem,var(--android-bottom,env(safe-area-inset-bottom)))] md:p-4 [[data-note-fit=on]_&]:pb-2">
                {children}
              </main>
            </div>
            <RightSidebarSlot />
            <FeedbackPrompt />
            <ToastContainer>
              <OfflineToast />
            </ToastContainer>
            <NowFreeDialog />
            <ReleaseNotesDialog />
            <PremiumDialog />
          </div>
        </Delivery>
      </SyncProvider>
  )
}
