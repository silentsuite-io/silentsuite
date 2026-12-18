import type { ReactNode } from 'react'
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { getAccountEpoch } from '@/app/lib/account-epoch'
import AuthenticatedShell from '@/app/(app)/authenticated-shell'
import { useAuthStore } from '@/app/stores/use-auth-store'

const fixture = vi.hoisted(() => ({ mounts: 0, unmounts: 0 }))

const push = vi.hoisted(() => vi.fn())
vi.mock('next/navigation', () => ({ useRouter: () => ({ push }), usePathname: () => '/' }))
vi.mock('@/app/components/release-notes-dialog', () => ({ ReleaseNotesDialog: () => <div>Release notes</div> }))
vi.mock('next-intl', () => ({ useTranslations: () => (key: string) => key }))
vi.mock('@/app/stores/use-auth-store', async () => {
  const { create } = await import('zustand')
  const useAuthStore = create(() => ({
    user: { id: 'user-a' } as { id: string } | null,
    isDegraded: () => false,
    isReadOnly: () => false,
  }))
  return { useAuthStore }
})
// SyncProvider initializes the account once per mount; count mounts here.
vi.mock('@/app/providers/sync-provider', async () => {
  const { useEffect } = await import('react')
  return {
    SyncProvider: ({ children }: { children: ReactNode }) => {
      useEffect(() => {
        fixture.mounts += 1
        return () => { fixture.unmounts += 1 }
      }, [])
      return <>{children}</>
    },
  }
})
vi.mock('@/app/providers/notification-provider', () => ({ NotificationProvider: ({ children }: { children: ReactNode }) => <>{children}</> }))
vi.mock('@/app/components/sidebar', () => ({ Sidebar: () => null }))
vi.mock('@/app/components/header', () => ({ Header: () => null }))
vi.mock('@/app/components/bottom-nav', () => ({ BottomNav: () => null }))
vi.mock('@/app/components/read-only-overlay', () => ({ ReadOnlyBanner: () => null, DegradedModeBanner: () => null }))
vi.mock('@/app/components/restore-blocked-banner', () => ({ RestoreBlockedBanner: () => null }))
vi.mock('@/app/components/partial-load-banner', () => ({ PartialLoadBanner: () => null }))
vi.mock('@/app/components/PendingSyncBanner', () => ({ PendingSyncBanner: () => null }))
vi.mock('@/app/components/OfflineToast', () => ({ OfflineToast: () => null }))
vi.mock('@/app/components/Toast', () => ({ ToastContainer: () => null }))
vi.mock('@/app/components/EmailVerificationBanner', () => ({ EmailVerificationBanner: () => null }))

beforeEach(() => {
  push.mockClear()
  useAuthStore.setState({ user: { id: 'user-a' }, freeWelcome: null, hostedPlan: null })
})

afterEach(() => {
  cleanup()
  fixture.mounts = 0
  fixture.unmounts = 0
})

it('restarts sync when the signed-in account changes without leaving the shell', () => {
  render(<AuthenticatedShell><div /></AuthenticatedShell>)
  expect(fixture.mounts).toBe(1)

  // A session refresh that returns another account resets every store in place.
  act(() => { useAuthStore.setState({ user: { id: 'user-b' } }) })

  expect(fixture.unmounts).toBe(1)
  expect(fixture.mounts).toBe(2)
})

it('keeps the running sync when a refresh confirms the same account', () => {
  render(<AuthenticatedShell><div /></AuthenticatedShell>)

  act(() => { useAuthStore.setState({ user: { id: 'user-a' } }) })

  expect(fixture.mounts).toBe(1)
  expect(fixture.unmounts).toBe(0)
})

function welcome() {
  useAuthStore.setState({ hostedPlan: 'free', freeWelcome: { userId: 'user-a', epoch: getAccountEpoch(), step: 'compare' } })
  render(<AuthenticatedShell><div /></AuthenticatedShell>)
}

it.each(['Close', 'Escape', 'Continue for free', 'Continue with Premium'])('handles welcome choice %s once', choice => {
  welcome()
  expect(screen.getByRole('dialog')).toHaveTextContent('10 notes')
  expect(screen.queryByText('Release notes')).toBeNull()
  if (choice === 'Escape') fireEvent.keyDown(document, { key: 'Escape' })
  else fireEvent.click(screen.getByRole('button', { name: choice }))
  expect(screen.queryByRole('dialog')).toBeNull()
  expect(screen.queryByText('Release notes')).toBeNull()
  expect(useAuthStore.getState().hostedPlan).toBe('free')
  if (choice === 'Continue with Premium') expect(push).toHaveBeenCalledWith('/settings/subscription')
  else expect(push).not.toHaveBeenCalled()
})

it('does not present a stale offer after switching accounts', () => {
  welcome()
  act(() => { useAuthStore.setState({ user: { id: 'user-b' } }) })
  expect(screen.queryByRole('dialog')).toBeNull()
  expect(screen.getByText('Release notes')).toBeInTheDocument()
})
