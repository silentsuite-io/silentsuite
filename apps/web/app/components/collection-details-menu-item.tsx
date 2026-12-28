'use client'

import { createContext, useContext } from 'react'
import { useRouter } from 'next/navigation'
import { useTranslations } from 'next-intl'
import { Info } from 'lucide-react'
import { collectionHref } from '@/app/lib/collection-link'
import type { EntryType } from '@/app/lib/collection-entries'

/** Set inside the phone sheet, which must leave the Android history before another page opens. */
export const LeaveSheetContext = createContext<((path: string) => void) | null>(null)

export function CollectionDetailsMenuItem({ type, uid, choose }: {
  type: EntryType; uid: string; choose: (action: () => void) => void
}) {
  const t = useTranslations('CollectionDetails')
  const router = useRouter()
  const leave = useContext(LeaveSheetContext)
  return (
    <button
      type="button"
      role="menuitem"
      onClick={() => choose(() => (leave ?? router.push)(collectionHref({ type, uid })))}
      className="flex w-full items-center gap-2 px-3 py-1.5 max-md:min-h-[44px] text-left text-xs text-[rgb(var(--foreground))] hover:bg-[rgb(var(--surface))] focus:bg-[rgb(var(--surface))] focus-visible:outline focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-[rgb(var(--focus-ring))]"
    >
      <Info className="h-3.5 w-3.5 text-[rgb(var(--muted))]" />
      {t('title')}
    </button>
  )
}
