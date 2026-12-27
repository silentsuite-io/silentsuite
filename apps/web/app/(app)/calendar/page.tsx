'use client'

import { ImportGuideEntry } from '@/app/components/import-guide-entry'
import dynamic from 'next/dynamic'

const CalendarWorkspace = dynamic(() => import('./calendar-workspace'), { ssr: false })

export default function CalendarPage() {
  return <ImportGuideEntry><CalendarWorkspace /></ImportGuideEntry>
}
