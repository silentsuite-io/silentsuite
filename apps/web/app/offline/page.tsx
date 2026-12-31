'use client'

import { useTranslations } from 'next-intl'
import { useEffect } from 'react'
import { WifiOff } from 'lucide-react'

export default function OfflinePage() {
  const t = useTranslations('OfflinePage')
  // This fallback holds no drafts, so it alone reloads once the connection returns.
  useEffect(() => {
    const reload = () => window.location.reload()
    window.addEventListener('online', reload)
    return () => window.removeEventListener('online', reload)
  }, [])

  return (
    <div className="flex min-h-screen flex-col items-center justify-center bg-[rgb(var(--background))] px-4 text-center">
      <div className="mb-6 flex h-16 w-16 items-center justify-center rounded-full bg-gray-800/50">
        <WifiOff className="h-8 w-8 text-gray-400" />
      </div>

      <h1 className="mb-2 text-xl font-semibold text-[rgb(var(--foreground))]">
        {t('title')}
      </h1>

      <p className="mb-8 max-w-sm text-sm text-[rgb(var(--muted))]">
        {t('text')}
      </p>

      <div className="flex items-center gap-2 text-xs text-[rgb(var(--muted))]">
        <div className="h-2 w-2 rounded-full bg-gray-400" />
        <span>{t('saved')}</span>
      </div>

      <button
        onClick={() => window.location.reload()}
        className="mt-6 rounded-lg bg-emerald-700 px-4 py-2 text-sm font-medium text-white transition-colors hover:bg-emerald-800"
      >
        {t('again')}
      </button>
    </div>
  )
}
