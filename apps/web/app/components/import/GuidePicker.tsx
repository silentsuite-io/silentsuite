'use client'

import { createContext, useContext, type ReactNode } from 'react'
import { useTranslations } from 'next-intl'

// Null outside the guide: Settings > Import keeps its own, longer wording (ImportForms).
const PickerContext = createContext<ReturnType<typeof useTranslations<'GuidePicker'>> | null>(null)

export function GuidePicker({ children }: { children: ReactNode }) {
  const t = useTranslations('GuidePicker')
  return <PickerContext.Provider value={t}>{children}</PickerContext.Provider>
}

export function useGuidePicker() {
  return useContext(PickerContext)
}
