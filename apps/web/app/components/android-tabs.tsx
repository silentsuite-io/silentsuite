'use client'

import { useTranslations } from 'next-intl'
import { connectAndroidSettings } from '@/app/lib/android-settings-channel'
import { showErrorToast } from '@/app/stores/use-toast-store'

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
