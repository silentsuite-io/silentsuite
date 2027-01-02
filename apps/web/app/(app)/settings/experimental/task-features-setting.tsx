'use client'

import { useState } from 'react'
import { useTranslations } from 'next-intl'
import { useTaskFeatures } from '@/app/hooks/use-task-features'
import { useEtebaseStore } from '@/app/stores/use-etebase-store'
import { useExperimentalStore } from '@/app/stores/use-experimental-store'

export function TaskFeaturesSetting() {
  const t = useTranslations('Experiments')
  const account = useEtebaseStore((s) => s.accountFingerprint)
  const { subtasks, timeTracking } = useTaskFeatures()
  const [failed, setFailed] = useState(false)
  if (!account) return null
  const change = (save: () => void) => {
    try {
      save()
      setFailed(false)
    } catch { setFailed(true) }
  }
  const store = useExperimentalStore.getState
  return (
    <div className="space-y-4 rounded-lg border border-[rgb(var(--border))] bg-[rgb(var(--surface))] p-4">
      {[
        { label: t('subtasks'), on: subtasks, save: () => store().setSubtasksEnabled(account, !subtasks) },
        { label: t('timeTracking'), on: timeTracking, save: () => store().setTimeTrackingEnabled(account, !timeTracking) },
      ].map(({ label, on, save }) => (
        <label key={label} className="flex items-center justify-between gap-4 font-medium">
          {label}
          <input type="checkbox" role="switch" checked={on} onChange={() => change(save)} className="h-5 w-5 shrink-0 accent-emerald-600" />
        </label>
      ))}
      {failed && <p role="alert">{t('iosFilesFailed')}</p>}
    </div>
  )
}
