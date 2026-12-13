import { act, fireEvent, render, screen } from '@testing-library/react'
import { NextIntlClientProvider } from 'next-intl'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { getMessagesForLocale } from '@/i18n/messages'
import { showErrorToast, useToastStore } from '@/app/stores/use-toast-store'
import { ToastContainer } from '../Toast'

function renderToasts(locale: 'en' | 'de' | 'it') {
  render(
    <NextIntlClientProvider locale={locale} messages={getMessagesForLocale(locale)}>
      <ToastContainer />
    </NextIntlClientProvider>,
  )
}

/** The stack holds only a few toasts, so a list of messages is read one at a time. */
function shownFor(message: string) {
  act(() => useToastStore.setState({ toasts: [] }))
  act(() => showErrorToast(message))
  return screen.getByRole('alert')
}

describe('ToastContainer', () => {
  afterEach(() => useToastStore.setState({ toasts: [] }))

  it('shows a known store message in the active language', () => {
    renderToasts('de')
    act(() => showErrorToast('Failed to delete task. Please try again.'))
    expect(screen.getByRole('alert')).toHaveTextContent('Die Aufgabe konnte nicht gelöscht werden. Bitte versuche es erneut.')
    expect(screen.getByRole('button', { name: 'Schließen' })).toBeInTheDocument()
  })

  it('keeps the English store message in English and passes other messages through', () => {
    renderToasts('en')
    act(() => showErrorToast('Sync failed. Check your connection.'))
    act(() => showErrorToast('Server said no.'))
    act(() => showErrorToast('constructor'))
    const alerts = screen.getAllByRole('alert')
    expect(alerts[0]).toHaveTextContent('Sync failed. Check your connection.')
    expect(alerts[1]).toHaveTextContent('Server said no.')
    expect(alerts[2]).toHaveTextContent(/^constructor$/)
  })

  it('translates collection create and delete failures, including counts', () => {
    renderToasts('de')
    expect(shownFor('Failed to create task list. Please try again.')).toHaveTextContent('Die Aufgabenliste konnte nicht erstellt werden. Bitte versuche es erneut.')
    expect(shownFor('Failed to delete address book. Please try again.')).toHaveTextContent('Das Adressbuch konnte nicht gelöscht werden. Bitte versuche es erneut.')
    expect(shownFor('Deleted 2 of 5 contacts. Please try again to delete the rest.')).toHaveTextContent('2 von 5 Kontakten gelöscht. Versuche es erneut, um den Rest zu löschen.')
    expect(shownFor('Only an admin of this shared calendar can delete it.')).toHaveTextContent('Nur Admins dieses geteilten Kalenders können ihn löschen.')
    expect(shownFor("This data hasn't finished loading yet. Retry sync, then try again.")).toHaveTextContent('Diese Daten sind noch nicht vollständig geladen.')
  })

  it('renders collection messages in Italian and reproduces the English text exactly', () => {
    renderToasts('it')
    act(() => showErrorToast('Deleted 1 of 3 notes. Please try again to delete the rest.'))
    act(() => showErrorToast('Create another notebook before deleting this one.'))
    act(() => showErrorToast('Deleted 2 of 5 contacts. Please try again to delete the rest.'))
    const itAlerts = screen.getAllByRole('alert')
    expect(itAlerts[0]).toHaveTextContent('Eliminata 1 nota su 3. Riprova per eliminare il resto.')
    expect(itAlerts[1]).toHaveTextContent('Prima di eliminarlo, crea un altro blocco appunti.')
    expect(itAlerts[2]).toHaveTextContent('Eliminati 2 contatti su 5. Riprova per eliminare il resto.')
  })

  it('keeps English collection messages identical to the store text', () => {
    renderToasts('en')
    const messages = [
      'Failed to create calendar. Please try again.',
      'Failed to delete notebook. Please try again.',
      'Create another address book before deleting this one.',
      'Only an admin of this shared task list can delete it.',
      'Deleted 4 of 9 events. Please try again to delete the rest.',
      'Failed to delete tasks. Please try again.',
      'The Birthdays calendar is managed in Settings and can\u2019t be cleared or deleted here.',
      // Near misses stay untranslated rather than being forced into a pattern.
      'Failed to create Work calendar. Please try again.',
    ]
    for (const message of messages) expect(shownFor(message).textContent).toBe(message)
  })
})

describe('ToastContainer repeats', () => {
  afterEach(() => {
    vi.useRealTimers()
    useToastStore.setState({ toasts: [] })
  })

  const wait = (ms: number) => act(() => { vi.advanceTimersByTime(ms) })

  it('restarts the timer of a toast that is raised again', () => {
    vi.useFakeTimers()
    renderToasts('en')
    act(() => showErrorToast('Server said no.'))
    wait(4000)
    act(() => showErrorToast('Server said no.'))
    expect(screen.getAllByRole('alert')).toHaveLength(1)

    wait(4600)
    expect(screen.getAllByRole('alert')).toHaveLength(1)
    expect(screen.getByRole('alert')).toHaveClass('opacity-100')
    wait(400)
    expect(screen.queryByRole('alert')).toBeNull()
  })

  it('brings back a toast that is fading out', () => {
    vi.useFakeTimers()
    renderToasts('en')
    act(() => showErrorToast('Server said no.'))
    wait(4800)
    expect(screen.getByRole('alert')).toHaveClass('opacity-0')
    act(() => showErrorToast('Server said no.'))

    expect(screen.getByRole('alert')).toHaveClass('opacity-100')
    wait(400)
    expect(screen.getByRole('alert')).toBeInTheDocument()
  })

  it('keeps a toast that is raised again while its dismiss fade runs', () => {
    vi.useFakeTimers()
    renderToasts('en')
    act(() => showErrorToast('Server said no.'))
    fireEvent.click(screen.getByRole('button', { name: 'Dismiss' }))
    wait(100)
    act(() => showErrorToast('Server said no.'))
    expect(screen.getAllByRole('alert')).toHaveLength(1)

    wait(1000)
    expect(screen.getByRole('alert')).toHaveClass('opacity-100')
  })

  it('puts up a repeat as a new element, so it is announced again', () => {
    vi.useFakeTimers()
    renderToasts('en')
    act(() => showErrorToast('Server said no.'))
    const first = screen.getByRole('alert')
    act(() => showErrorToast('Server said no.'))

    expect(screen.getByRole('alert')).not.toBe(first)
  })

  it('still dismisses on the button', () => {
    vi.useFakeTimers()
    renderToasts('en')
    act(() => showErrorToast('Server said no.'))
    fireEvent.click(screen.getByRole('button', { name: 'Dismiss' }))

    wait(300)
    expect(screen.queryByRole('alert')).toBeNull()
  })
})
