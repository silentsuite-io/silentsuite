'use client'

import { usePathname } from 'next/navigation'
import { AuthProvider } from '@/app/providers/auth-provider'
import { MfaSignInPrompt } from '@/app/components/mfa-sign-in-prompt'
import { isAndroidBundle } from '@/app/lib/android-bundle'

// The Android first-open choice runs before any web session exists and must work offline.
// Session restore, the subscription read and the 2FA prompt would delay or cover it.
export const ANDROID_SETUP_PATH = '/setup/'

export function RootAuth({ children }: { children: React.ReactNode }) {
  const path = usePathname()
  if (isAndroidBundle && path?.replace(/\/?$/, '/') === ANDROID_SETUP_PATH) return <>{children}</>
  return (
    <AuthProvider>
      {children}
      <MfaSignInPrompt />
    </AuthProvider>
  )
}
