'use client'

import { useEffect, useState } from 'react'
import { ImportGuideEntry } from '@/app/components/import-guide-entry'
import { OpeningContent } from '@/app/components/android-opening'
import { LoadedPage } from '@/app/components/android-add-intent'
import { isAndroidBundle } from '@/app/lib/android-bundle'
import dynamic from 'next/dynamic'

const CalendarWorkspace = dynamic(() => import('./calendar-workspace'), { ssr: false })

// Android has already waited for the protected shell and the calendar snapshot.
// A second Suspense fallback here delays cached events by another paint interval.
function AndroidCalendar() {
  const [Workspace, setWorkspace] = useState<typeof CalendarWorkspace | null>(null)
  useEffect(() => {
    void import('./calendar-workspace').then(
      module => setWorkspace(() => module.default),
      () => setWorkspace(() => CalendarWorkspace),
    )
  }, [])
  return Workspace ? <Workspace /> : (
    <LoadedPage.Provider value={null}><OpeningContent path="/calendar/" /></LoadedPage.Provider>
  )
}

export default function CalendarPage() {
  if (isAndroidBundle) return <AndroidCalendar />
  return <ImportGuideEntry><CalendarWorkspace /></ImportGuideEntry>
}
