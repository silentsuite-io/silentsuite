'use client'

import { createContext, useContext, type ReactNode } from 'react'
import { useTranslations } from 'next-intl'

// Standalone import controls also render outside an intl provider.
const PickerContext = createContext<ReturnType<typeof useTranslations<'GuidePicker'>> | null>(null)

export function GuidePicker({ children }: { children: ReactNode }) {
  const t = useTranslations('GuidePicker')
  return <PickerContext.Provider value={t}>{children}</PickerContext.Provider>
}

export function useGuidePicker() {
  return useContext(PickerContext)
}
