'use client'

import { createContext, useContext, lazy, Suspense } from 'react'
import { usePathname } from 'next/navigation'
import { useTranslations } from 'next-intl'
import { browserDataNavItems, settingsNavItem } from './navigation-items'

export const OpeningOwner = createContext<string | null>(null)
const Agenda = lazy(() => import('./opening-agenda').then(module => ({ default: module.OpeningAgenda })))

export function OpeningBody({ calendar }: { calendar: boolean }) {
  const owner = useContext(OpeningOwner)
  if (!owner || !calendar) return <OpeningRows />
  return <Suspense fallback={<OpeningRows />}><Agenda key={owner} owner={owner} /></Suspense>
}

export function OpeningStatus() {
  const t = useTranslations('SharedChrome')
  return <span role="status" className="workspace-status min-w-0 text-xs leading-4 text-[rgb(var(--muted))] [overflow-wrap:anywhere]">
    {t('decryptingWorkspace')}
  </span>
}

export function OpeningRows() {
  return <div data-opening aria-hidden="true" className="mx-4 mt-5 max-w-xl space-y-6">
    {['w-4/5', 'w-2/3', 'w-3/4', 'w-1/2'].map(width => (
      <div key={width} className={width}>
        <div className="h-3 rounded bg-[rgb(var(--border))]/50" />
        <div className="mt-2 h-2 w-1/2 rounded bg-[rgb(var(--border))]/40" />
      </div>
    ))}
  </div>
}

const pages = [...browserDataNavItems, settingsNavItem]

export function WorkspaceOpening() {
  const path = usePathname()
  const t = useTranslations('Navigation')
  const page = pages.find(({ href }) => path === href || path?.startsWith(href + '/'))
  return <div className="min-h-dvh bg-[rgb(var(--background))] text-[rgb(var(--foreground))]">
    <header className="flex min-h-12 items-center gap-3 px-4">
      <h1 className="shrink-0 text-sm font-semibold">{page ? t(page.labelKey) : 'SilentSuite'}</h1>
      <OpeningStatus />
    </header>
    <OpeningBody calendar={page?.href === '/calendar'} />
  </div>
}
