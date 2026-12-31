'use client'

import { useTranslations } from 'next-intl'
import { DesktopBrowserLink } from '@/app/components/desktop-browser-link'
import { ExternalLink, ShieldCheck } from 'lucide-react'

const RELEASES_URL = 'https://github.com/silentsuite-io/silentsuite/releases/latest'
const DOCS_URL = 'https://docs.silentsuite.io/user-guide/apps/dav-bridge'

export default function DesktopSettingsPage() {
  const t = useTranslations('DesktopPage')
  return (
    <div className="space-y-6">
      <div className="space-y-2">
        <h2 className="text-base font-semibold text-[rgb(var(--foreground))]">
          {t('title')}
        </h2>
        <p className="text-sm text-[rgb(var(--muted))]">
          {t('intro')}
        </p>
      </div>

      {/* Download + docs */}
      <div className="rounded-lg border border-[rgb(var(--border))] bg-[rgb(var(--surface))] p-4 space-y-3">
        <p className="text-sm font-medium text-[rgb(var(--foreground))]">
          {t('download')}
        </p>
        <div className="flex flex-col gap-2">
          <a
            href={RELEASES_URL}
            target="_blank"
            rel="noopener noreferrer"
            className="flex items-center justify-center gap-2 rounded-lg bg-[rgb(var(--primary-strong))] px-4 py-2.5 text-sm font-medium text-white hover:bg-[rgb(var(--primary-strong-hover))] transition-colors"
          >
            <ExternalLink className="h-4 w-4" />
            {t('release')}
          </a>
          <DesktopBrowserLink
            href={DOCS_URL}
            target="_blank"
            rel="noopener noreferrer"
            className="flex items-center justify-center gap-2 rounded-lg border border-[rgb(var(--border))] px-4 py-2.5 text-sm font-medium text-[rgb(var(--foreground))] hover:bg-[rgb(var(--surface))] transition-colors"
          >
            {t('docs')}
          </DesktopBrowserLink>
        </div>
      </div>

      {/* Privacy note */}
      <div className="rounded-lg border border-[rgb(var(--border))] bg-[rgb(var(--surface))] p-4">
        <div className="flex items-start gap-3">
          <ShieldCheck className="h-5 w-5 text-[rgb(var(--primary-text))] mt-0.5 flex-shrink-0" />
          <div className="space-y-1">
            <p className="text-sm font-medium text-[rgb(var(--foreground))]">
              {t('encrypted')}
            </p>
            <p className="text-xs text-[rgb(var(--muted))]">
              {t.rich('details', {
                code: (text) => <code className="font-mono text-[rgb(var(--foreground))]">{text}</code>,
              })}
            </p>
          </div>
        </div>
      </div>
    </div>
  )
}
