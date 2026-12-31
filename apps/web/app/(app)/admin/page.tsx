'use client'

import { useLocale, useTranslations } from 'next-intl'
import { useCallback, useEffect, useState } from 'react'
import { Activity, ExternalLink, RefreshCw, Shield, Users } from 'lucide-react'
import { ETEBASE_SERVER_URL } from '@/app/lib/config'
import { formatLocale } from '@/app/lib/date'
import { isSelfHosted } from '@/app/lib/self-hosted'

const PRIVATE_ADMIN_URL = 'https://silentsuite.io/admin'
const ADMIN_GUIDE_URL = 'https://docs.silentsuite.io/self-hosting/admin-dashboard'

export default function AdminPage() {
  if (!isSelfHosted) return <PrivateAdminRedirect />
  return <SelfHostedAdmin />
}

function PrivateAdminRedirect() {
  const t = useTranslations('ServerAdmin')
  useEffect(() => {
    window.location.replace(PRIVATE_ADMIN_URL)
  }, [])

  return (
    <div className="flex min-h-[50vh] items-center justify-center">
      <div className="rounded-lg border border-[rgb(var(--border))] bg-[rgb(var(--surface))] p-6 text-center">
        <Shield className="mx-auto h-8 w-8 text-[rgb(var(--primary-text))]" />
        <p className="mt-3 text-sm font-medium text-[rgb(var(--foreground))]">{t('opening')}</p>
        <a href={PRIVATE_ADMIN_URL} className="mt-2 inline-flex text-xs font-medium text-[rgb(var(--primary-text))] hover:underline">
          {t('manually')}
        </a>
      </div>
    </div>
  )
}

function SelfHostedAdmin() {
  const t = useTranslations('ServerAdmin')
  const region = formatLocale(useLocale())
  const [status, setStatus] = useState<'checking' | 'ok' | 'error'>('checking')
  const [lastCheck, setLastCheck] = useState<string | null>(null)
  const etebaseAdminUrl = `${ETEBASE_SERVER_URL}/admin/`

  const checkEtebase = useCallback(async () => {
    setStatus('checking')
    try {
      const res = await fetch(ETEBASE_SERVER_URL, { method: 'GET', mode: 'no-cors' })
      setStatus(res.ok || res.type === 'opaque' ? 'ok' : 'error')
    } catch {
      setStatus('error')
    }
    setLastCheck(new Date().toLocaleTimeString(region))
  }, [region])

  useEffect(() => { checkEtebase() }, [checkEtebase])

  const ok = status === 'ok'

  return (
    <div className="mx-auto max-w-4xl space-y-6">
      <div>
        <h1 className="text-lg font-semibold text-[rgb(var(--foreground))]">{t('title')}</h1>
      </div>

      <div className="flex flex-col gap-3 rounded-lg border border-[rgb(var(--border))] bg-[rgb(var(--surface))] p-4 sm:flex-row sm:items-center sm:justify-between">
        <div className="flex flex-wrap items-center gap-x-5 gap-y-2 text-sm">
          <div className="flex items-center gap-2">
            <span className={`h-2.5 w-2.5 rounded-full ${ok ? 'bg-success-500' : status === 'checking' ? 'animate-pulse bg-[rgb(var(--muted))]' : 'bg-red-400'}`} />
            <span className={`text-xs font-medium ${ok ? 'text-success-500' : status === 'checking' ? 'text-[rgb(var(--muted))]' : 'text-red-400'}`}>
              {t(ok ? 'responded' : status === 'checking' ? 'checking' : 'unreachable')}
            </span>
          </div>
          <span className="inline-flex items-center gap-1 text-xs text-[rgb(var(--muted))]">
            <Activity className="h-3 w-3" /> {t('lastCheck', { time: lastCheck ?? '-' })}
          </span>
        </div>
        <button
          onClick={checkEtebase}
          className="flex items-center gap-1.5 self-start rounded-md border border-[rgb(var(--border))] px-3 py-1.5 text-xs text-[rgb(var(--muted))] transition-colors hover:border-[rgb(var(--primary))] hover:text-[rgb(var(--foreground))] sm:self-auto"
        >
          <RefreshCw className={`h-3 w-3 ${status === 'checking' ? 'animate-spin' : ''}`} /> {t('recheck')}
        </button>
      </div>

      <div className="rounded-lg border border-[rgb(var(--border))] bg-[rgb(var(--surface))] p-5">
        <div className="mb-4 flex items-center gap-3">
          <div className="flex h-10 w-10 items-center justify-center rounded-lg bg-[rgb(var(--primary))]/10">
            <Users className="h-5 w-5 text-[rgb(var(--primary-text))]" />
          </div>
          <div>
            <p className="text-sm font-medium text-[rgb(var(--foreground))]">{t('users')}</p>
          </div>
        </div>

        <p className="text-sm leading-relaxed text-[rgb(var(--foreground))]">
          {t('usersText')}
        </p>

        <div className="mt-4 flex flex-wrap items-center gap-3">
          <a
            href={etebaseAdminUrl}
            target="_blank"
            rel="noopener noreferrer"
            className="inline-flex items-center gap-2 rounded-lg bg-[rgb(var(--primary-strong))] px-4 py-2 text-sm font-medium text-white transition-colors hover:bg-[rgb(var(--primary-strong-hover))]"
          >
            <ExternalLink className="h-4 w-4" /> {t('open')}
          </a>
          <a href={ADMIN_GUIDE_URL} target="_blank" rel="noopener noreferrer" className="text-sm font-medium text-[rgb(var(--primary-text))] hover:underline">
            {t('guide')}
          </a>
        </div>
      </div>
    </div>
  )
}
