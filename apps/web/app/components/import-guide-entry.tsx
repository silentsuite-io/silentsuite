'use client'

import { lazy, Suspense, useEffect, useState, type ReactNode } from 'react'
import { useTranslations } from 'next-intl'
import { useEtebaseStore } from '@/app/stores/use-etebase-store'
import { useAuthStore } from '@/app/stores/use-auth-store'
import { getAccountEpoch, isCurrentAccountEpoch } from '@/app/lib/account-epoch'
import { claimNewSignup, readGuide, saveGuide } from '@/app/lib/import-guide'
import { isAndroidBundle } from '@/app/lib/android-bundle'
import { isDesktopBundle } from '@/app/lib/desktop-bundle'
import { isSelfHosted } from '@/app/lib/self-hosted'
import { isIOSStore } from '@/app/lib/ios-store'
import type { GuideStep } from './import-guide'

const FirstCalendar = lazy(() => import('./first-calendar'))
const Guide = lazy(() => import('./import-guide').then(({ ImportGuide }) => ({ default: ImportGuide })))
type Props = { manual?: boolean; children: ReactNode }

export function ImportGuideEntry(props: Props) {
  const owner = useEtebaseStore(s => s.accountFingerprint)
  if (!owner || isAndroidBundle || isIOSStore || (isDesktopBundle && props.manual)) return props.children
  return <Entry key={owner} owner={owner} {...props} />
}

function Entry({ owner, manual, children }: Props & { owner: string }) {
  const t = useTranslations('ImportGuide')
  const user = useAuthStore(s => s.user?.id)
  const writable = useAuthStore(s => s.canWrite())
  const loaded = useEtebaseStore(s => s.isInitialized && s.domainLoadState.calendar === 'loaded'
    && s.domainLoadState.contacts === 'loaded' && s.domainLoadState.tasks === 'loaded'
    && s.domainLoadState.notes === 'loaded')
  const items = useEtebaseStore(s => s.itemTypeMap)
  const [fromDesktop, setFromDesktop] = useState(false)
  const [step, setStep] = useState<GuideStep | null>(null)

  useEffect(() => {
    if (!step || isSelfHosted || user === 'self-hosted') return
    const account = useAuthStore.getState()
    if (account.user?.id === user && !account.hostedPlan && !account.legacyPlanConfirmed) {
      void account.fetchSubscription()
    }
  }, [step, user])

  useEffect(() => {
    if (!user || !writable) return
    function open(target: GuideStep) {
      saveGuide(owner, 'pending')
      setStep(target)
    }
    if (!manual) {
      if (loaded && isCurrentAccountEpoch(getAccountEpoch()) && claimNewSignup(user, getAccountEpoch(), () => setFromDesktop(true)) && !readGuide(owner)
        && !Array.from(items.values()).some(type => type !== 'preferences')) open('source')
      return
    }
    function resume() {
      if (readGuide(owner) !== 'pending') return
      const target = location.hash.slice(7)
      if (location.hash.startsWith('#guide-') && (target === 'source' || target === 'contacts' || target === 'tasks' || target === 'apps')) {
        history.replaceState(history.state, '', location.pathname + location.search)
        open(target)
      }
    }
    resume()
    window.addEventListener('hashchange', resume)
    return () => window.removeEventListener('hashchange', resume)
  }, [user, writable, manual, loaded, items, owner])

  if (!writable || !user) return children
  if (step) return (
    <div className="h-full min-h-0 overflow-y-auto p-3 md:p-6">
      <Suspense fallback={<p role="status">{t('title')}</p>}>
        {!manual ? <FirstCalendar fromDesktop={fromDesktop} close={() => { saveGuide(owner, 'closed'); setStep(null) }} /> :
        <Guide key={step} initial={step} onExit={status => { saveGuide(owner, status); setStep(null) }} />}
      </Suspense>
    </div>
  )
  if (!manual) return children
  return <>
    <button type="button" className="mb-4 min-h-11 rounded-lg border border-[rgb(var(--border))] px-4 font-medium text-[rgb(var(--primary-text))]"
      onClick={() => { saveGuide(owner, 'pending'); setStep('source') }}>{t('start')}</button>
    {children}
  </>
}
