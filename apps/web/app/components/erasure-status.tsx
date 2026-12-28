'use client'

import { useEffect, useState, type ReactNode } from 'react'
import { useTranslations } from 'next-intl'
import { Button } from '@silentsuite/ui'
import { erasureStatus, forgetErasure, readErasure } from '@/app/lib/erasure-receipt'
import { useAuthStore } from '@/app/stores/use-auth-store'

export function ErasureStatus({ userId, children }: { userId?: string; children?: ReactNode }) {
  const t = useTranslations('Erasure')
  const accepted = useAuthStore(s => s.deletionAccepted)
  const [status, setStatus] = useState<'pending' | 'erased' | 'unknown' | 'waiting' | null>(null)
  const [attempt, setAttempt] = useState(0)

  useEffect(() => {
    const receipt = readErasure(userId)
    if (!receipt) {
      setStatus(null)
      return
    }
    let current = true
    setStatus('waiting')
    void erasureStatus(receipt.operationId).then(result => {
      if (!current || useAuthStore.getState().user?.id !== userId
        || readErasure()?.operationId !== receipt.operationId) return
      setStatus(result)
      if (result === 'erased') {
        forgetErasure(receipt.operationId)
        if (!userId) useAuthStore.setState({ deletionAccepted: false })
      }
    })
    return () => { current = false }
  }, [attempt, userId])

  const message = !userId && accepted && status !== 'erased' ? 'pending' : status
  if (!message) return children ?? null
  return (
    <div className="space-y-2 text-sm">
      <p role="status">{t(message)}</p>
      {status && status !== 'erased' && status !== 'waiting' && (
        <Button size="sm" variant="outline" onClick={() => setAttempt(n => n + 1)}>{t('check')}</Button>
      )}
    </div>
  )
}
