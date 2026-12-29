'use client'

import { useEffect } from 'react'
import { useRouter } from 'next/navigation'
import { collectionHref, parseCollectionHash } from '@/app/lib/collection-link'
import { SharedExtras } from '../extras/shared-extras'
import { CalendarSettings, ContactsMapRows, DateTimeSettings } from './calendar-contacts'
import { AndroidSettingsControls } from './settings-controls'
import { androidSettingsTopic, useAndroidSettingsHash } from './settings-list'

export function AndroidSettingsTopicPage() {
  const router = useRouter()
  const hash = useAndroidSettingsHash()
  const topic = androidSettingsTopic(hash)
  useEffect(() => {
    // The router writes the address after the first render, so read it here instead of using `topic`.
    // Links from before the settings were merged: the whole page is now the list, Account its own page.
    // On the way to another page its address can arrive before this page is gone.
    if (!window.location.pathname.startsWith('/settings/android')) return
    const current = window.location.hash
    // Android's own screens name a collection here (#collection/<type>/<uid>); its details have their own page.
    const collection = current.startsWith('#collection/') ? parseCollectionHash(current.slice('#collection/'.length)) : null
    if (collection) router.replace(collectionHref(collection))
    else if (!androidSettingsTopic(current)) router.replace(current === '#account' ? '/settings/account/' : '/settings/')
    else if (/^#(calendar|contacts|tasks)-sync$/.test(current)) document.getElementById(current.slice(1))?.scrollIntoView?.({ block: 'center' })
  }, [hash, router])
  if (!topic) return null
  if (topic === 'calendar') return <CalendarSettings />
  if (topic === 'date-time') return <DateTimeSettings />
  if (topic === 'extras') return (
    <SharedExtras>
      <ContactsMapRows />
      <AndroidSettingsControls topic="extras" />
    </SharedExtras>
  )
  return <AndroidSettingsControls key={topic} topic={topic} />
}
