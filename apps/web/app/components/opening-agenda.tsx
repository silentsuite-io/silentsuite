'use client'

import { useEffect, useState } from 'react'
import { isAndroidBundle } from '@/app/lib/android-bundle'
import { connectAndroidSettings } from '@/app/lib/android-settings-channel'
import { openingCalendar } from '@/app/lib/offline-admission'
import { AgendaView } from '@/app/(app)/calendar/components/AgendaView'
import { OpeningRows } from './workspace-opening'

export function OpeningAgenda({ owner }: { owner: string }) {
  const [agenda, show] = useState<Awaited<ReturnType<typeof openingCalendar>>>(null)
  useEffect(() => {
    let revision = 0
    let timeout: ReturnType<typeof setTimeout>
    const client = connectAndroidSettings()
    const clear = () => { revision++; clearTimeout(timeout); show(null) }
    const load = async () => {
      clear()
      const request = revision
      const current = () => request === revision
      try {
        const mode = await client?.request({ operation: 'readPresentation', args: {} })
        if (!current() || (isAndroidBundle && (!mode?.calendar || mode.destination || !mode.offlineBinding))) return
        const local = await openingCalendar(owner, current, mode?.offlineBinding)
        if (!local?.current()) return
        show(local)
        timeout = setTimeout(clear, Math.min(local.expires - Date.now(), 2_147_483_647))
      } catch { /* Missing proof or an unreadable copy leaves the placeholders. */ }
    }
    void load()
    // Native focus follows the verified document commit. A tab or account
    // change invalidates both visible events and any in-flight decryptions.
    window.addEventListener('focus', load)
    window.addEventListener('storage', clear)
    window.addEventListener('pagehide', clear)
    window.addEventListener('systemsyncchange', clear)
    return () => {
      revision++
      clearTimeout(timeout)
      client?.close()
      window.removeEventListener('focus', load)
      window.removeEventListener('storage', clear)
      window.removeEventListener('pagehide', clear)
      window.removeEventListener('systemsyncchange', clear)
    }
  }, [owner])

  if (!agenda?.current()) return <OpeningRows />
  return <div data-opening-agenda inert>
    <AgendaView events={agenda.events} calendars={agenda.calendars} currentDate={new Date()} mode="upcoming" showHolidays={false} />
  </div>
}
