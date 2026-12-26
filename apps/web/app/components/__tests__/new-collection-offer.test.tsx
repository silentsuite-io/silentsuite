import { act, fireEvent, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { renderWithIntl as render } from '@/src/__tests__/render-with-intl'
import { useAuthStore } from '@/app/stores/use-auth-store'
import { useEtebaseStore } from '@/app/stores/use-etebase-store'
import { usePremiumStore } from '@/app/stores/use-premium-store'
import { CalendarListPanel } from '../CalendarListPanel'
import { ContactListPanel } from '../ContactListPanel'
import { NotebookListPanel } from '../NotebookListPanel'
import { PremiumDialog } from '../premium-offer'
import { TaskListPanel } from '../TaskListPanel'

vi.mock('@/app/lib/billing-v2', () => ({ fetchAuthenticatedAccountOffer: vi.fn(async () => { throw new Error('offline') }) }))

const PANELS = [
  ['calendar', CalendarListPanel, 'Add calendar', 'Add another calendar with Premium'],
  ['tasks', TaskListPanel, 'Add task list', 'Add another task list with Premium'],
  ['contacts', ContactListPanel, 'Add address book', 'Add another address book with Premium'],
  ['notes', NotebookListPanel, 'Add notebook', 'Add another notebook with Premium'],
] as const

function own(type: string, count: number) {
  const { collections } = useEtebaseStore.getState()
  const rows = Array.from({ length: count }, (_, i) => ({ uid: `${type}-${i}`, accessLevel: 1 }))
  useEtebaseStore.setState({ collections: { ...collections, [type]: rows } } as never)
}

beforeEach(() => { act(() => useAuthStore.setState({ hostedPlan: 'free' })) })
afterEach(() => {
  act(() => {
    useAuthStore.setState(useAuthStore.getInitialState())
    useEtebaseStore.setState(useEtebaseStore.getInitialState())
    usePremiumStore.setState({ feature: null, checkoutRequested: false })
  })
})

describe('"+" on a Free account at its limit', () => {
  it.each(PANELS)('offers Premium for %s before a name is typed, and only once', async (type, Panel, add, title) => {
    own(type, 1)
    render(<><Panel /><PremiumDialog /></>)
    const plus = screen.getByRole('button', { name: add })
    plus.focus()
    fireEvent.click(plus)
    expect(screen.getByRole('dialog', { name: title })).toBeInTheDocument()
    expect(screen.queryByRole('textbox')).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: 'Not now' }))
    await waitFor(() => expect(plus).toHaveFocus())
    act(() => plus.blur())
    expect(screen.queryByRole('dialog')).toBeNull()
  })

  it('opens the name field when Free still has room or the plan is Premium', () => {
    const free = render(<><CalendarListPanel /><PremiumDialog /></>)
    fireEvent.click(screen.getByRole('button', { name: 'Add calendar' }))
    expect(screen.getByRole('textbox')).toBeInTheDocument()
    free.unmount()
    act(() => useAuthStore.setState({ hostedPlan: 'premium' }))
    own('calendar', 1)
    render(<><CalendarListPanel /><PremiumDialog /></>)
    fireEvent.click(screen.getByRole('button', { name: 'Add calendar' }))
    expect(screen.getByRole('textbox')).toBeInTheDocument()
    expect(screen.queryByRole('dialog')).toBeNull()
  })
})
