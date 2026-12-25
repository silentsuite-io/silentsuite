'use client'

import { useEffect, useState } from 'react'
import Link from 'next/link'
import { usePathname } from 'next/navigation'
import { useTranslations } from 'next-intl'
import { TriangleAlert, X } from 'lucide-react'
import { appPageHref } from '@/app/lib/android-bundle'
import { useHydratedNativeAccount } from '@/app/lib/calendar-session'
import { readCloudBackup } from '@/app/lib/cloud-backup/client'
import { backupProblem, readBackupMarker, writeBackupMarker } from '@/app/lib/cloud-backup/notice'
import { useEtebaseStore } from '@/app/stores/use-etebase-store'

/** Backups run while every device is off, so a failure shows here once the app is open again. */
export function CloudBackupNotice() {
  const t = useTranslations('CloudBackup')
  const account = useHydratedNativeAccount()
  const fingerprint = useEtebaseStore((s) => s.accountFingerprint)
  // The card itself shows the problem there. Leaving the page asks again, since it may be solved.
  const onCard = usePathname()?.startsWith('/settings/experimental') ?? false
  const [problem, setProblem] = useState<string | null>(null)

  useEffect(() => {
    setProblem(null)
    if (onCard || !account?.authToken || !fingerprint || readBackupMarker(fingerprint) === null) return
    let current = true
    void readCloudBackup(account).then(({ config }) => {
      if (!current) return
      if (!config) return writeBackupMarker(fingerprint, null)
      const found = backupProblem(config)
      if (found !== readBackupMarker(fingerprint)) setProblem(found)
    }, () => undefined)
    return () => { current = false }
  }, [account, fingerprint, onCard])

  if (!problem || !fingerprint) return null
  return (
    <div role="status" className="mx-3 mt-2 flex items-center gap-2 rounded-lg border border-amber-500/30 bg-amber-500/10 px-3 py-2 text-sm text-amber-800 dark:text-amber-100 md:mx-4">
      <TriangleAlert className="h-4 w-4 flex-none text-amber-600 dark:text-amber-300" aria-hidden="true" />
      <Link href={appPageHref('/settings/experimental')} className="min-w-0 flex-1 underline underline-offset-4">{t('notice')}</Link>
      <button type="button" aria-label={t('dismiss')} onClick={() => { writeBackupMarker(fingerprint, problem); setProblem(null) }}
        className="grid h-8 w-8 flex-none place-items-center rounded-md max-md:h-11 max-md:w-11">
        <X className="h-4 w-4" aria-hidden="true" />
      </button>
    </div>
  )
}
