'use client'

import { useState, useCallback } from 'react'
import { useTranslations } from 'next-intl'
import { MobileAddButton } from '@/app/components/MobileAddButton'
import { EventDialog } from './EventDialog'
import { useAuthStore } from '@/app/stores/use-auth-store'

export function FloatingAddButton({ now: getNow = () => new Date() }: { now?: () => Date }) {
  const t = useTranslations('CalendarWorkspace')
  const [showDialog, setShowDialog] = useState(false)
  const canWrite = useAuthStore((s) => s.canWrite())

  const handleClick = useCallback(() => {
    setShowDialog(true)
  }, [])

  const handleClose = useCallback(() => {
    setShowDialog(false)
  }, [])

  // Default to current time, rounded to next 30-min slot
  const now = getNow()
  const minutes = now.getMinutes()
  const roundedMinutes = minutes < 30 ? 30 : 60
  const startDate = new Date(now)
  startDate.setMinutes(roundedMinutes, 0, 0)
  if (roundedMinutes === 60) {
    startDate.setHours(startDate.getHours())
    startDate.setMinutes(0)
  }
  const endDate = new Date(startDate)
  endDate.setMinutes(endDate.getMinutes() + 30)

  // Read-only accounts can't create events; the read-only banner explains why.
  if (!canWrite) return null

  return (
    <>
      <MobileAddButton label={t('newEvent')} onClick={handleClick} />

      {showDialog && (
        <EventDialog
          mode="create"
          startDate={startDate}
          endDate={endDate}
          onClose={handleClose}
        />
      )}
    </>
  )
}
