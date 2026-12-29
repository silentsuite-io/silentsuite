'use client'

import { useState } from 'react'
import { useTranslations } from 'next-intl'
import { GOOGLE_IMPORT_CLIENT_ID } from '@/app/lib/config'
import { googleTasksAvailable, useGoogleImportExperiment, writeGoogleImportExperiment } from '@/app/lib/google-import/experiment'
import { providerImportEnabled } from '@/app/components/import/ProviderImportButton'

export function GoogleImportSetting() {
  const t = useTranslations('Experiments')
  const enabled = useGoogleImportExperiment()
  const tasks = useGoogleImportExperiment('tasks')
  const [failed, setFailed] = useState(false)
  if (!providerImportEnabled(GOOGLE_IMPORT_CLIENT_ID)) return null

  const toggle = (kind?: 'tasks') => {
    try {
      writeGoogleImportExperiment(kind ? !tasks : !enabled, kind)
      setFailed(false)
    } catch {
      setFailed(true)
    }
  }

  return (
    <div className="space-y-3 rounded-lg border border-[rgb(var(--border))] bg-[rgb(var(--surface))] p-4">
      <div className="flex items-center justify-between gap-4">
        <label htmlFor="enable-google-import" className="font-medium text-[rgb(var(--foreground))]">{t('googleImport')}</label>
        <input
          id="enable-google-import"
          type="checkbox"
          role="switch"
          checked={enabled}
          onChange={() => toggle()}
          className="h-5 w-5 shrink-0 accent-emerald-600 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[rgb(var(--focus-ring))]"
        />
      </div>
      {enabled && googleTasksAvailable() && (
        <label className="flex items-center justify-between gap-4">
          {t('googleTasks')}
          <input type="checkbox" role="switch" checked={tasks} onChange={() => toggle('tasks')}
            className="h-5 w-5 shrink-0 accent-emerald-600 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[rgb(var(--focus-ring))]" />
        </label>
      )}
      {failed && <p role="alert" className="text-sm text-[rgb(var(--foreground))]">{t('iosFilesFailed')}</p>}
    </div>
  )
}
