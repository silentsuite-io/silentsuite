import type { ReactNode } from 'react'
import { render, screen, within } from '@testing-library/react'
import { expect, it, vi } from 'vitest'
import AuthenticatedShell from '@/app/(app)/authenticated-shell'

vi.mock('next/navigation', () => ({ useRouter: () => ({ push: vi.fn() }), usePathname: () => '/calendar/' }))
vi.mock('next-intl', () => ({ useTranslations: () => (key: string) => key }))
vi.mock('@/app/stores/use-auth-store', () => ({
  useAuthStore: (selector: (state: unknown) => unknown) => selector({ user: { id: 'user-a' }, isDegraded: () => false, isReadOnly: () => false }),
}))
vi.mock('@/app/providers/sync-provider', () => ({ SyncProvider: ({ children }: { children: ReactNode }) => <>{children}</> }))
vi.mock('@/app/providers/notification-provider', () => ({ NotificationProvider: ({ children }: { children: ReactNode }) => <>{children}</> }))
vi.mock('@/app/lib/outbound-caldav/mount', () => ({ ExternalSharingPublisher: () => null }))
vi.mock('@/app/components/sidebar', () => ({ Sidebar: () => null }))
vi.mock('@/app/components/right-sidebar', () => ({ RightSidebarSlot: () => null }))
vi.mock('@/app/components/header', () => ({ Header: () => null }))
vi.mock('@/app/components/bottom-nav', () => ({ BottomNav: () => null }))
vi.mock('@/app/components/read-only-overlay', () => ({ ReadOnlyBanner: () => null, DegradedModeBanner: () => null }))
vi.mock('@/app/components/restore-blocked-banner', () => ({ RestoreBlockedBanner: () => null }))
vi.mock('@/app/components/partial-load-banner', () => ({ PartialLoadBanner: () => null }))
vi.mock('@/app/components/PendingSyncBanner', () => ({ PendingSyncBanner: () => null }))
vi.mock('@/app/components/EmailVerificationBanner', () => ({ EmailVerificationBanner: () => null }))
vi.mock('@/app/components/feedback-prompt', () => ({ FeedbackPrompt: () => null }))
vi.mock('@/app/components/release-notes-dialog', () => ({ ReleaseNotesDialog: () => null }))
vi.mock('@/app/components/OfflineToast', () => ({ OfflineToast: () => <p>offline toast</p> }))
vi.mock('@/app/components/Toast', () => ({
  ToastContainer: ({ children }: { children?: ReactNode }) => <div data-testid="toast-stack">{children}</div>,
}))

it('renders the offline toast in the one toast stack', () => {
  render(<AuthenticatedShell><div /></AuthenticatedShell>)

  expect(within(screen.getByTestId('toast-stack')).getByText('offline toast')).toBeInTheDocument()
  expect(screen.getAllByText('offline toast')).toHaveLength(1)
})
