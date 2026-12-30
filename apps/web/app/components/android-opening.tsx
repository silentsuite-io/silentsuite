'use client'

import { useContext, useEffect, useRef, useState, type ReactNode } from 'react'
import { usePathname, useRouter } from 'next/navigation'
import { useTranslations } from 'next-intl'
import { OpeningBody, OpeningStatus } from './workspace-opening'
import { Menu } from 'lucide-react'
import { createIntent, Opening, type Intent } from './android-add-intent'
import { androidBoundAccount } from '@/app/lib/android-bundle'
import { getAccountEpoch } from '@/app/lib/account-epoch'
import { useAuthStore } from '@/app/stores/use-auth-store'
import { androidNavItems } from './navigation-items'
import { MobileAddButton } from './MobileAddButton'

const pages = androidNavItems(true)

// Android opens /login/ with the account in its fragment. Keep that URL intact
// until restore has read the binding. Never route an unlock or recovery prompt.
export function AndroidOpening({ pending, children }: { pending: boolean; children: ReactNode }) {
  const path = usePathname()
  const router = useRouter()
  const signedIn = useAuthStore(s => s.isAuthenticated)
  const owner = useAuthStore(s => s.user?.id)
  const epoch = getAccountEpoch()
  const [choice, choose] = useState('/calendar/')
  const intent = useRef<Intent | null>(null)
  const [launch, setLaunch] = useState(true)
  const login = path === '/login/' || path === '/login'
  const redirect = launch && login && signedIn && typeof window !== 'undefined' && !window.location.search

  useEffect(() => {
    if (redirect) {
      // The native launch fragment is lost on navigation, even without an Add tap.
      androidBoundAccount()
      router.replace(choice)
    } else if (launch && login && !pending && !signedIn && !window.location.search && choice !== '/calendar/') {
      // Native session adoption runs on LoginPage after an empty restore.
      androidBoundAccount()
      router.replace('/login/?returnTo=' + encodeURIComponent(choice))
    }
    if (!pending && !redirect) setLaunch(false)
    if (!pending && (!signedIn || (!login && path !== intent.current?.path))) intent.current = null
  }, [pending, redirect, router, choice, signedIn, login, path, launch])

  useEffect(() => {
    if (signedIn) return () => { intent.current = null }
  }, [signedIn, owner, epoch])

  useEffect(() => {
    if (!login) return () => { intent.current = null }
  }, [path, login])

  return <Opening.Provider value={intent}>
    {pending || redirect
      ? <OpeningFrame path={login ? choice : path} navigate={login ? choose : href => router.replace(href)} />
      : children}
  </Opening.Provider>
}

export function OpeningRoute() {
  const path = usePathname()
  const router = useRouter()
  return <OpeningFrame path={path} navigate={href => router.push(href)} />
}

export function OpeningFrame({ path, navigate }: { path: string; navigate: (href: string) => void }) {
  const t = useTranslations('Navigation')
  const chrome = useTranslations('SharedChrome')
  const [open, setOpen] = useState(false)
  const page = pages.find(item => path.startsWith(item.href)) ?? pages[0]
  return <div className="min-h-dvh bg-[rgb(var(--background))] text-[rgb(var(--foreground))]">
    <header className="flex min-h-11 items-center gap-2 pl-1 pr-3">
      <button type="button" className="grid h-11 w-11 shrink-0 place-items-center" aria-label={chrome('userMenu')}
        aria-expanded={open} onClick={() => setOpen(!open)}><Menu size={19} /></button>
      <h1 className="shrink-0 text-sm font-medium">{t(page.labelKey)}</h1>
      <OpeningStatus />
    </header>
    {open ? <nav className="p-3" aria-label={t('mainNavigation')}>
      {pages.map(({ href, labelKey, icon: Icon }) => <button key={href} type="button"
        className="flex min-h-12 w-full items-center gap-3 rounded-xl px-3 text-sm font-medium hover:bg-[rgb(var(--surface))]"
        onClick={() => { setOpen(false); navigate(href) }}><Icon size={19} />{t(labelKey)}</button>)}
    </nav> : <OpeningContent key={path} path={path} />}
  </div>
}

export function OpeningContent({ path }: { path: string }) {
  const intent = useContext(Opening)
  const t = useTranslations()
  const [queued, setQueued] = useState(false)
  const label = {
    '/calendar/': t('CalendarWorkspace.newEvent'), '/tasks/': t('TasksWorkspace.newTask'),
    '/contacts/': t('ContactsWorkspace.newContact'), '/notes/': t('Notes.newNote'),
  }[path]
  return <>
    <OpeningBody calendar={path === '/calendar/'} />
    {label && intent && <MobileAddButton label={label} disabled={queued} onClick={() => {
      intent.current = createIntent(path)
      setQueued(!!intent.current)
    }} />}
  </>
}
