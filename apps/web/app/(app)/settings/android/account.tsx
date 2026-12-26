'use client'

import type { ReactNode } from 'react'
import { useTranslations } from 'next-intl'
import { Group, Row } from './rows'
import { AndroidSettingsControls } from './settings-controls'

/** Settings › Account in the Android app: who is signed in, then what can be done with the account. */
export function AndroidAccount({ email, plan, createdAt, server, freePlan }: {
  email: string; plan: string; createdAt: string; server: string; freePlan: ReactNode
}) {
  const t = useTranslations('AndroidSettings')
  return (
    <div className="space-y-4">
      <Group>
        <Row label={t('email')} value={email} />
        <Row label={t('memberSince')} value={createdAt} />
        <Row label={t('server')} value={server} />
      </Group>
      {freePlan && <div className="rounded-lg border border-[rgb(var(--border))] bg-[rgb(var(--surface))] p-4">{freePlan}</div>}
      <AndroidSettingsControls topic="account" plan={plan.charAt(0).toUpperCase() + plan.slice(1)} />
    </div>
  )
}
