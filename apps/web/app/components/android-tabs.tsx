'use client'

import { useTranslations } from 'next-intl'
import { RefreshCw } from 'lucide-react'
import { connectAndroidSettings } from '@/app/lib/android-settings-channel'
import { showErrorToast } from '@/app/stores/use-toast-store'
import { ThemeToggle } from './theme-toggle'

export async function openSyncOverview(unavailable: string) {
  const client = connectAndroidSettings()
  if (!client) return showErrorToast(unavailable)
  try {
    await client.request({ operation: 'openSyncOverview', args: {} })
  } catch {
    showErrorToast(unavailable)
  } finally {
    client.close()
  }
}

export function AndroidShortcuts() {
  const t = useTranslations('Navigation')
  const android = useTranslations('AndroidSettings')
  return (
    <div className="space-y-4">
      <button type="button" onClick={() => void openSyncOverview(android('controlUnavailable'))}
        className="flex min-h-12 w-full items-center gap-3 rounded-xl bg-[rgb(var(--surface))] px-4 text-left text-sm font-medium text-[rgb(var(--primary-text))]">
        <RefreshCw size={18} />{android('openSyncOverview')}
      </button>
      <div className="flex items-center justify-between px-3 text-sm">{t('webTheme')}<ThemeToggle /></div>
    </div>
  )
}
