import { saveGuide, readGuide } from '@/app/lib/import-guide'
import { renderWithIntl as render } from '@/src/__tests__/render-with-intl'
import { recordImport } from '@/app/lib/onboarding-import'
import { act, fireEvent, screen, waitFor } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'

const state = vi.hoisted(() => ({
  events: [] as unknown[],
  contacts: [] as unknown[],
  tasks: [] as unknown[],
  readOnly: false,
  wide: false,
  accountFingerprint: 'sample-a' as string | null,
  epoch: 1,
  listeners: new Set<() => void>(),
}))

vi.mock('@/app/lib/account-epoch', () => ({
  isCurrentAccountEpoch: (epoch: number) => epoch === state.epoch,
}))
vi.mock('@/app/stores/use-etebase-store', () => ({
  useEtebaseStore: Object.assign((select: (s: typeof state) => unknown) => select(state), { getState: () => state }),
}))
vi.mock('@/app/stores/use-calendar-store', () => ({
  useCalendarStore: (selector: (value: { events: unknown[] }) => unknown) => selector({ events: state.events }),
}))
vi.mock('@/app/stores/use-contact-store', () => ({
  useContactStore: (selector: (value: { contacts: unknown[] }) => unknown) => selector({ contacts: state.contacts }),
}))
vi.mock('@/app/stores/use-task-store', () => ({
  useTaskStore: (selector: (value: { tasks: unknown[] }) => unknown) => selector({ tasks: state.tasks }),
}))
vi.mock('@/app/stores/use-auth-store', () => ({
  useAuthStore: (selector: (value: { isReadOnly: () => boolean }) => unknown) => selector({ isReadOnly: () => state.readOnly }),
}))

import { OnboardingChecklist, OnboardingChecklistAt } from '../OnboardingChecklist'

describe('OnboardingChecklist', () => {
  beforeEach(() => {
    localStorage.clear()
    state.accountFingerprint = 'sample-a'
    state.epoch = 1
    state.events = []
    state.contacts = []
    state.tasks = []
    state.readOnly = false
  })

  it('resumes outstanding imports and closes only this account’s guide', () => {
    saveGuide('sample-a', 'pending')
    saveGuide('sample-b', 'pending')
    render(<OnboardingChecklist />)
    act(() => recordImport(1, 'calendar', 1))
    expect(screen.queryByText('Import your calendar')).toBeNull()
    expect(screen.getByText('Import your tasks')).toHaveAttribute('href', '/settings/import#guide-tasks')
    fireEvent.click(screen.getByRole('button', { name: 'Close guide' }))
    expect(readGuide('sample-a')).toBe('closed')
    expect(readGuide('sample-b')).toBe('pending')
  })

  it('keeps optional mobile setup out of onboarding completion', () => {
    render(<OnboardingChecklist />)

    expect(screen.getByText('0/3')).toBeInTheDocument()
    expect(screen.getByRole('link', { name: 'Connect your phone or computer' })).toHaveAttribute('href', '/settings/mobile')
  })

  it('keeps checklist controls as separate interactive elements', () => {
    render(<OnboardingChecklist />)

    for (const button of screen.getAllByRole('button')) {
      expect(button.querySelector('button')).toBeNull()
    }
  })

  it('ignores legacy mobile completion values', () => {
    localStorage.setItem(
      'silentsuite-onboarding-checklist',
      JSON.stringify({ dismissed: false, completed: ['download-app'] }),
    )

    render(<OnboardingChecklist />)

    expect(screen.getByText('0/3')).toBeInTheDocument()
    expect(screen.queryByText('Get the mobile app')).not.toBeInTheDocument()
  })

  it('ignores manual entries, legacy guesses and zero imports, and persists successful imports', () => {
    localStorage.setItem('silentsuite-onboarding-checklist', JSON.stringify({ completed: ['import-calendar'] }))
    state.events = [{}]
    state.contacts = [{}]
    state.tasks = [{}]
    const view = render(<OnboardingChecklist />)
    act(() => recordImport(1, 'tasks', 0))
    expect(screen.getByText('0/3')).toBeVisible()
    act(() => recordImport(1, 'contacts', 1))
    expect(screen.getByText('1/3')).toBeVisible()
    view.unmount()
    render(<OnboardingChecklist />)
    expect(screen.getByText('1/3')).toBeVisible()
  })

  it('carries forward older checklist progress only for its owner', () => {
    localStorage.setItem('silentsuite-onboarding-imports', JSON.stringify({ owner: 'sample-a', completed: ['import-calendar'] }))
    state.accountFingerprint = 'sample-b'
    const view = render(<OnboardingChecklist />)
    expect(screen.getByText('0/3')).toBeVisible()
    act(() => recordImport(1, 'tasks', 1))
    state.accountFingerprint = 'sample-a'
    state.epoch++
    view.rerender(<OnboardingChecklist />)
    expect(screen.getByText('Import your calendar')).toHaveClass('line-through')
    act(() => recordImport(2, 'contacts', 1))
    expect(screen.getByText('2/3')).toBeVisible()
    expect(screen.getByText('Import your tasks')).not.toHaveClass('line-through')
  })

  it('isolates imports on logout and rejects callbacks from a previous account', () => {
    recordImport(1, 'contacts', 1)
    const view = render(<OnboardingChecklist />)
    expect(screen.getByText('1/3')).toBeVisible()
    state.epoch++
    state.accountFingerprint = null
    view.rerender(<OnboardingChecklist />)
    expect(screen.getByText('0/3')).toBeVisible()
    state.accountFingerprint = 'sample-b'
    view.rerender(<OnboardingChecklist />)
    act(() => recordImport(1, 'calendar', 1))
    expect(screen.getByText('0/3')).toBeVisible()
    act(() => recordImport(2, 'tasks', 1))
    expect(screen.getByText('1/3')).toBeVisible()
    expect(screen.getByText('Import your tasks')).toHaveClass('line-through')
    state.epoch++
    state.accountFingerprint = 'sample-a'
    view.rerender(<OnboardingChecklist />)
    expect(screen.getByText('1/3')).toBeVisible()
    expect(screen.getByText('Import your tasks')).not.toHaveClass('line-through')
    expect(screen.getByText('Import your contacts')).toHaveClass('line-through')
  })

  it('stays hidden while the account is read-only, without dismissing it', () => {
    state.readOnly = true
    const rendered = render(<OnboardingChecklist />)

    expect(screen.queryByText('Get started')).not.toBeInTheDocument()
    expect(screen.queryByText('Import your calendar')).not.toBeInTheDocument()
    expect(localStorage.getItem('silentsuite-onboarding-checklist')).toBeNull()

    state.readOnly = false
    rendered.rerender(<OnboardingChecklist />)
    expect(screen.getByText('Get started')).toBeInTheDocument()
  })
})

describe('OnboardingChecklistAt', () => {
  const stored = () => JSON.parse(localStorage.getItem('silentsuite-onboarding-checklist') ?? '{}')
  function setWide(wide: boolean) {
    state.wide = wide
    state.listeners.forEach((listener) => listener())
  }
  // Both copies, as the app has them: the sidebar's (md and up) and the phone settings one.
  function renderBoth() {
    return render(
      <>
        <div data-testid="sidebar"><OnboardingChecklistAt width="md-up" /></div>
        <div data-testid="phone"><OnboardingChecklistAt width="below-md" /></div>
      </>,
    )
  }

  beforeEach(() => {
    localStorage.clear()
    state.accountFingerprint = 'sample-a'
    state.epoch = 1
    state.events = []
    state.contacts = []
    state.tasks = []
    state.readOnly = false
    state.wide = false
    state.listeners.clear()
    window.matchMedia = vi.fn((query: string) => ({
      get matches() {
        return query === '(min-width: 768px)' && state.wide
      },
      media: query,
      addEventListener: (_: string, listener: () => void) => state.listeners.add(listener),
      removeEventListener: (_: string, listener: () => void) => state.listeners.delete(listener),
    })) as unknown as typeof window.matchMedia
  })

  it('mounts only the copy for the current width, never both', () => {
    const view = renderBoth()
    expect(screen.getAllByText('Get started')).toHaveLength(1)
    expect(screen.getByTestId('phone')).toHaveTextContent('Get started')
    expect(screen.getByTestId('sidebar')).toBeEmptyDOMElement()

    act(() => setWide(true))
    expect(screen.getAllByText('Get started')).toHaveLength(1)
    expect(screen.getByTestId('sidebar')).toHaveTextContent('Get started')
    expect(screen.getByTestId('phone')).toBeEmptyDOMElement()

    view.unmount()
    expect(state.listeners.size).toBe(0)
  })

  it('keeps a phone dismissal when the other copy mounts and data arrives', () => {
    const view = renderBoth()
    fireEvent.click(screen.getByRole('button', { name: 'Dismiss checklist' }))
    expect(screen.queryByText('Get started')).not.toBeInTheDocument()
    expect(stored().dismissed).toBe(true)

    act(() => setWide(true))
    expect(screen.queryByText('Get started')).not.toBeInTheDocument()
    state.events = [{}]
    view.rerender(
      <>
        <div data-testid="sidebar"><OnboardingChecklistAt width="md-up" /></div>
        <div data-testid="phone"><OnboardingChecklistAt width="below-md" /></div>
      </>,
    )
    expect(stored().dismissed).toBe(true)
    view.unmount()

    renderBoth()
    expect(screen.queryByText('Get started')).not.toBeInTheDocument()
  })

  it('disappears on the phone once every step is done', async () => {
    recordImport(1, 'calendar', 1)
    recordImport(1, 'tasks', 1)
    recordImport(1, 'contacts', 1)
    renderBoth()

    await waitFor(() => {
      expect(screen.queryByText('Get started')).not.toBeInTheDocument()
    })
  })
})
