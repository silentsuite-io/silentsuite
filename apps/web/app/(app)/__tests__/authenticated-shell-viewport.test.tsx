import type { ReactNode } from 'react'
import { fireEvent, render } from '@testing-library/react'
import { expect, it, onTestFinished, vi } from 'vitest'
import AuthenticatedShell from '@/app/(app)/authenticated-shell'

const router = vi.hoisted(() => ({ push: vi.fn() }))
vi.mock('next/navigation', () => ({ useRouter: () => router, usePathname: () => "/calendar/" }))
const platform = vi.hoisted(() => ({ android: false }))
vi.mock('@/app/lib/android-bundle', async (original) => ({
  ...await original<typeof import('@/app/lib/android-bundle')>(),
  get isAndroidBundle() { return platform.android },
}))
vi.mock('@/app/providers/android-reminder-provider', () => ({ AndroidReminderProvider: ({ children }: { children: ReactNode }) => <>{children}</> }))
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
vi.mock('@/app/components/read-only-overlay', () => ({ ReadOnlyBanner: () => null, DegradedModeBanner: () => null }))
vi.mock('@/app/components/restore-blocked-banner', () => ({ RestoreBlockedBanner: () => null }))
vi.mock('@/app/components/partial-load-banner', () => ({ PartialLoadBanner: () => null }))
vi.mock('@/app/components/PendingSyncBanner', () => ({ PendingSyncBanner: () => null }))
vi.mock('@/app/components/EmailVerificationBanner', () => ({ EmailVerificationBanner: () => null }))
vi.mock('@/app/components/feedback-prompt', () => ({ FeedbackPrompt: () => null }))
vi.mock('@/app/components/release-notes-dialog', () => ({ ReleaseNotesDialog: () => null }))
vi.mock('@/app/components/OfflineToast', () => ({ OfflineToast: () => null }))
vi.mock('@/app/components/Toast', () => ({ ToastContainer: ({ children }: { children?: ReactNode }) => <div>{children}</div> }))

it('sizes the shell to the visible window, not the tallest the browser can be', () => {
  const { container } = render(<AuthenticatedShell><div /></AuthenticatedShell>)
  const shell = container.querySelector('a[href="#main-content"]')?.parentElement

  expect(shell).not.toBeNull()
  // 100vh is the window with the browser's toolbar hidden, so with the URL bar showing the
  // sidebar's bottom sits below the fold. dvh follows the visible window; vh stays the baseline
  // for engines without dvh, as MobileCollectionSheet does.
  expect(shell?.className).toContain('h-screen')
  expect(shell?.className).toContain('supports-[height:1dvh]:h-dvh')
})

it('gives way to an open note that is fitted above an iPhone keyboard (notes/visible-area.ts)', () => {
  const { container } = render(<AuthenticatedShell><div /></AuthenticatedShell>)
  const shell = container.querySelector('a[href="#main-content"]')?.parentElement

  // Without the variable there is no limit, so no other page and no other browser changes.
  expect(shell).toHaveClass('max-h-[var(--note-fit-height,none)]')
  expect(container.querySelector('#main-content')).toHaveClass('pb-[max(0.5rem,var(--android-bottom,env(safe-area-inset-bottom)))]', '[[data-note-fit=on]_&]:pb-2')
})

it('keeps the active Android dialog field in view when the keyboard resizes the window', () => {
  platform.android = true
  onTestFinished(() => { platform.android = false })
  const { unmount } = render(<AuthenticatedShell><div /></AuthenticatedShell>)
  const { getByRole } = render(<div role="dialog"><textarea defaultValue="Draft" /></div>)
  const field = getByRole('textbox') as HTMLTextAreaElement
  const scroll = vi.fn()
  field.scrollIntoView = scroll
  field.focus()
  field.setSelectionRange(1, 3)
  fireEvent.resize(window)
  expect(scroll).toHaveBeenCalledWith({ block: 'nearest', inline: 'nearest' })
  expect(field).toHaveFocus()
  expect([field.value, field.selectionStart, field.selectionEnd]).toEqual(['Draft', 1, 3])
  unmount()
  fireEvent.resize(window)
  expect(scroll).toHaveBeenCalledTimes(1)
})

it('keeps the scroll position on Android keyboard dismissal but reveals the field after rotation', () => {
  platform.android = true
  onTestFinished(() => { platform.android = false; vi.unstubAllGlobals() })
  vi.stubGlobal('innerWidth', 640)
  vi.stubGlobal('innerHeight', 360)
  render(<AuthenticatedShell><div role="dialog"><input defaultValue="Meeting" /></div></AuthenticatedShell>)
  const field = document.querySelector<HTMLInputElement>('[role="dialog"] input')!
  const scroll = vi.fn()
  field.scrollIntoView = scroll
  field.focus()
  field.setSelectionRange(2, 4)
  vi.stubGlobal('innerHeight', 200)
  fireEvent.resize(window)
  expect(scroll).toHaveBeenCalledTimes(1)
  // The title still has focus after the user scrolls down to the rest of the form.
  vi.stubGlobal('innerHeight', 360)
  fireEvent.resize(window)
  expect(scroll).toHaveBeenCalledTimes(1)
  vi.stubGlobal('innerWidth', 360)
  vi.stubGlobal('innerHeight', 640)
  fireEvent.resize(window)
  expect(scroll).toHaveBeenCalledTimes(2)
  expect([field.selectionStart, field.selectionEnd]).toEqual([2, 4])
})

it('handles Android status buttons only with a mounted shell and no open editor', () => {
  const request = (name: string) => window.dispatchEvent(new Event(name, { cancelable: true }))
  const browser = render(<AuthenticatedShell><div /></AuthenticatedShell>)
  expect(request('androidsyncsettings')).toBe(true)
  browser.unmount()
  platform.android = true
  onTestFinished(() => { platform.android = false })
  const app = render(<AuthenticatedShell><div /></AuthenticatedShell>)
  expect(request('androidsyncsettings')).toBe(false)
  expect(request('androidaccountsettings')).toBe(false)
  const save = vi.fn()
  app.rerender(<AuthenticatedShell><textarea aria-label="Task" onBlur={save} /></AuthenticatedShell>)
  const field = app.getByLabelText('Task')
  field.focus()
  fireEvent.change(field, { target: { value: 'Unfinished' } })
  expect(request('androidsyncsettings')).toBe(true)
  expect(field).toHaveFocus()
  expect(field).toHaveValue('Unfinished')
  field.blur()
  expect(save).toHaveBeenCalledOnce()
  app.rerender(<AuthenticatedShell><div role="dialog">Draft</div></AuthenticatedShell>)
  expect(request('androidsyncsettings')).toBe(true)
  app.unmount()
  expect(request('androidaccountsettings')).toBe(true)
  expect(router.push.mock.calls).toEqual([['/settings/android/#system-sync'], ['/settings/account/']])
})
