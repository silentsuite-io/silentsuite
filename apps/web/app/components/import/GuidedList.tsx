'use client'

import { useEffect, useRef, useState, type ReactNode } from 'react'
import { useTranslations } from 'next-intl'
import { useAuthStore } from '@/app/stores/use-auth-store'
import { getAccountEpoch, isCurrentAccountEpoch } from '@/app/lib/account-epoch'
import { currentUsage, useFreeSelection } from '@/app/lib/hosted-plan'
import { isSelfHosted } from '@/app/lib/self-hosted'

type List = { id: string; name: string; accessLevel?: number }
export type Destination = { id: string; current: () => boolean; selector: ReactNode }

function plan(account: ReturnType<typeof useAuthStore.getState>) {
  if (!account.user || !account.canWrite()) return null
  if (isSelfHosted || account.user.id === 'self-hosted') return 'self-hosted'
  return account.subscriptionStatus === 'billing_unavailable' ? null : account.hostedPlan ?? (account.legacyPlanConfirmed ? 'legacy' : null)
}

function eligible(lists: List[], tier: ReturnType<typeof plan>) {
  if (!tier) return []
  const usage = currentUsage()
  // Aliases can resolve to the first list, including a writable incoming share.
  const owned = lists.filter(list => list.accessLevel === 1 && list.id && list.id !== 'default' && list.id !== 'all')
  if (!usage) return tier === 'free' ? [] : owned
  if (tier === 'free' && usage.storagePercent === null) return []
  const editable = owned.filter(({ id }) => usage.ownedCollections.includes(id)
    && usage.editableCollections.includes(id) && !usage.incomingCollections.includes(id))
  return tier === 'free' && editable.length !== 1 ? [] : editable
}

export function GuidedList({ lists, readLists, children }: {
  lists: List[]
  readLists: () => List[]
  children: (destination: Destination) => ReactNode
}) {
  const t = useTranslations('GuideLists')
  const owner = useAuthStore(s => s.user?.id)
  const tier = useAuthStore(plan)
  useFreeSelection(s => s.usage)
  const epoch = getAccountEpoch()
  const choices = eligible(lists, tier)
  const [selected, select] = useState<string>()
  const id = choices.find(list => list.id === selected)?.id ?? choices[0]?.id
  const mounted = useRef(true)
  useEffect(() => {
    mounted.current = true
    return () => { mounted.current = false }
  }, [])

  if (!id) {
    return <p role="status">{t('unavailable')}</p>
  }
  const current = () => {
    const account = useAuthStore.getState()
    return mounted.current && isCurrentAccountEpoch(epoch) && account.user?.id === owner
      && plan(account) === tier && eligible(readLists(), tier).some(list => list.id === id)
  }
  const selector = (
    <label className="block text-sm">
      {t('destination')}
      <select className="mt-1 block w-full rounded-md bg-[rgb(var(--surface))] p-2"
        value={id} onChange={event => select(event.target.value)}>
        {choices.map(list => <option key={list.id} value={list.id}>{list.name}</option>)}
      </select>
    </label>
  )
  // Discard the previous preview when a different account, plan or destination takes over.
  return <div key={JSON.stringify([epoch, owner, tier, id])}>{children({ id, current, selector })}</div>
}
