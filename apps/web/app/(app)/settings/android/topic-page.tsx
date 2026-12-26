'use client'

import { useEffect } from 'react'
import { useRouter } from 'next/navigation'
import { AndroidExtras } from '../extras/android-extras'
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
    if (!androidSettingsTopic(current)) router.replace(current === '#account' ? '/settings/account/' : '/settings/')
    else if (current === '#contacts-sync') document.getElementById('contacts-sync')?.scrollIntoView?.({ block: 'center' })
  }, [hash, router])
  if (!topic) return null
  if (topic === 'calendar') return <CalendarSettings />
  if (topic === 'date-time') return <DateTimeSettings />
  if (topic === 'extras') return (
    <div className="space-y-4">
      <ContactsMapRows />
      <AndroidSettingsControls topic="extras" />
      <AndroidExtras />
    </div>
  )
  return <AndroidSettingsControls key={topic} topic={topic} />
}
