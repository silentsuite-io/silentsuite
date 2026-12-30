'use client'

import dynamic from 'next/dynamic'
import { WorkspaceOpening } from '@/app/components/workspace-opening'
import { OpeningRoute } from '@/app/components/android-opening'
import { ProtectedRoute } from '@/app/components/protected-route'
import { AndroidDomainRoute, AndroidHomePolicy, AndroidPageReady } from '@/app/components/android-home-policy'
import { isAndroidBundle } from '@/app/lib/android-bundle'

const AuthenticatedShell = dynamic(() => import('./authenticated-shell'), {
  ssr: false,
  loading: () => isAndroidBundle ? <OpeningRoute /> : <WorkspaceOpening />,
})

export default function AppLayout({ children }: { children: React.ReactNode }) {
  return (
    <ProtectedRoute>
      {isAndroidBundle
        ? (
          <AndroidHomePolicy>
            <AuthenticatedShell>
              <AndroidDomainRoute>
                <AndroidPageReady>{children}</AndroidPageReady>
              </AndroidDomainRoute>
            </AuthenticatedShell>
          </AndroidHomePolicy>
        )
        : <AuthenticatedShell>{children}</AuthenticatedShell>}
    </ProtectedRoute>
  )
}
