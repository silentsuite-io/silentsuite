import { act, fireEvent, render, screen } from '@testing-library/react'
import { NextIntlClientProvider } from 'next-intl'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { getMessagesForLocale } from '@/i18n/messages'
import { showErrorToast, showWarningToast, useToastStore } from '@/app/stores/use-toast-store'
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

  // Notes toasts name their reason. The first of each pair is what the Notes stores raise; the
  // second is what shared store code still raises for a note, shown as the same reworded text.
  const NOTE_TOASTS: Array<[english: string, de: string, it: string, legacy: string, raised?: false]> = [
    ['Note not saved. Your text is still here.', 'Notiz nicht gespeichert. Dein Text ist noch hier.', 'Nota non salvata. Il tuo testo è ancora qui.', 'Failed to save note. Please try again.'],
    ['Note not saved on this device: this browser could not keep the change here to sync it later. Your text is still here.', 'Notiz nicht auf diesem Gerät gespeichert: Dieser Browser konnte die Änderung hier nicht ablegen, um sie später zu synchronisieren. Dein Text ist noch hier.', 'Nota non salvata su questo dispositivo: questo browser non ha potuto conservare qui la modifica per sincronizzarla più tardi. Il tuo testo è ancora qui.', 'Failed to save note for offline sync. Please try again.', false],
    ['Note not deleted. It is still in your list.', 'Notiz nicht gelöscht. Sie steht weiterhin in deiner Liste.', 'Nota non eliminata. È ancora nel tuo elenco.', 'Failed to delete note. Please try again.'],
    ['Note not deleted: this browser could not keep the delete on this device to sync it later.', 'Notiz nicht gelöscht: Dieser Browser konnte das Löschen nicht auf diesem Gerät ablegen, um es später zu synchronisieren.', 'Nota non eliminata: questo browser non ha potuto conservare l’eliminazione su questo dispositivo per sincronizzarla più tardi.', 'Failed to delete note for offline sync. Please try again.', false],
    ['Note not moved. Move it again after the next sync.', 'Notiz nicht verschoben. Verschiebe sie nach der nächsten Synchronisierung erneut.', 'Nota non spostata. Spostala di nuovo dopo la prossima sincronizzazione.', 'Failed to move note. Please try again.'],
    ['Notebook not created: the server did not confirm it.', 'Notizbuch nicht erstellt: Der Server hat es nicht bestätigt.', 'Blocco appunti non creato: il server non l’ha confermato.', 'Failed to create notebook. Please try again.'],
    ['Note not moved: some of its details could not be read.', 'Notiz nicht verschoben: Einige ihrer Angaben konnten nicht gelesen werden.', 'Nota non spostata: alcuni suoi dettagli non sono leggibili.', ''],
    ['Note not moved: it changed. Move it again after the next sync.', 'Notiz nicht verschoben: Sie hat sich geändert. Verschiebe sie nach der nächsten Synchronisierung erneut.', 'Nota non spostata: è cambiata. Spostala di nuovo dopo la prossima sincronizzazione.', ''],
    ['Note not moved: another app changed it into an item that is not a note.', 'Notiz nicht verschoben: Eine andere App hat sie in ein Element umgewandelt, das keine Notiz ist.', 'Nota non spostata: un’altra app l’ha trasformata in un elemento che non è una nota.', ''],
    ['Note not moved: its latest text is not saved yet.', 'Notiz nicht verschoben: Ihr neuester Text ist noch nicht gespeichert.', 'Nota non spostata: il suo testo più recente non è ancora salvato.', ''],
    ['Note not deleted: it changed somewhere else.', 'Notiz nicht gelöscht: Sie wurde anderswo geändert.', 'Nota non eliminata: è stata modificata altrove.', ''],
    ['Note not deleted: its latest text is not saved yet.', 'Notiz nicht gelöscht: Ihr neuester Text ist noch nicht gespeichert.', 'Nota non eliminata: il suo testo più recente non è ancora salvato.', ''],
  ]

  it('shows each Notes message with its reason, in English', () => {
    renderToasts('en')
    for (const [english, , , legacy, raised] of NOTE_TOASTS) {
      // Two are raised only by shared code, in the legacy text.
      if (raised !== false) expect(shownFor(english).textContent).toBe(english)
      expect(english).not.toMatch(/try again/i)
      if (legacy) expect(shownFor(legacy).textContent).toBe(english)
    }
  })

  it.each([['de', 1], ['it', 2]] as const)('translates each Notes message into %s', (locale, column) => {
    renderToasts(locale)
    for (const row of NOTE_TOASTS) {
      if (row[4] !== false) expect(shownFor(row[0]).textContent).toBe(row[column])
      if (row[3]) expect(shownFor(row[3]).textContent).toBe(row[column])
    }
  })

  const STORE_TOASTS: Array<[english: string, de: string]> = [
    ['This task changed. Sync and try again.', 'Diese Aufgabe hat sich geändert. Synchronisiere und versuch es erneut.'],
    ['Failed to save event for offline sync. Please try again.', 'Der Termin konnte nicht für die Offline-Synchronisierung gespeichert werden. Versuch es erneut.'],
    ['Failed to delete contact for offline sync. Please try again.', 'Der Kontakt konnte nicht für die Offline-Synchronisierung gelöscht werden. Versuch es erneut.'],
    ['Failed to move task. Please try again.', 'Die Aufgabe konnte nicht verschoben werden. Versuch es erneut.'],
    ['Not deleted: this contact changed on another device.', 'Nicht gelöscht: Dieser Kontakt wurde auf einem anderen Gerät geändert.'],
    ['Failed to update address book. Please try again.', 'Das Adressbuch konnte nicht geändert werden. Versuch es erneut.'],
    ['Imported 3 of 1200 events. Please try again to import the rest.', '3 von 1200 Terminen importiert. Versuch es erneut, um den Rest zu importieren.'],
    ['Failed to import preferences. Please try again.', 'Einstellungen konnten nicht importiert werden. Versuch es erneut.'],
    ['No task was created: this task list is no longer available to this account.', 'Es wurde keine Aufgabe erstellt: Diese Aufgabenliste ist für dieses Konto nicht mehr verfügbar.'],
    ['Couldn\'t delete "Pick up "Anna"" because it changed after you deleted it. It\'s been restored.', '„Pick up "Anna"“ konnte nicht gelöscht werden, weil sich der Eintrag nach dem Löschen geändert hat. Er wurde wiederhergestellt.'],
    ['Free includes one task list. Upgrade to Premium to add another. See your plan in Settings.', 'Free enthält eine Aufgabenliste. Für weitere brauchst du Premium. Deinen Tarif siehst du in den Einstellungen.'],
    ['Some items could not be read. The list may be incomplete.', 'Einige Einträge konnten nicht gelesen werden. Die Liste ist vielleicht unvollständig.'],
  ]

  it.each([['en', 0], ['de', 1]] as const)('shows the other store messages in %s', (locale, column) => {
    renderToasts(locale)
    for (const row of STORE_TOASTS) expect(shownFor(row[0]).textContent).toBe(row[column])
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

  // A move whose source delete was not confirmed names the item and its collection type.
  const MOVE_UNCONFIRMED: Array<[english: string, de: string, it: string]> = [
    [
      'Move not confirmed: the note may be in both notebooks. Check after the next sync.',
      'Verschieben nicht bestätigt: Die Notiz ist möglicherweise in beiden Notizbüchern. Prüfe das nach der nächsten Synchronisierung.',
      'Spostamento non confermato: la nota potrebbe trovarsi in entrambi i blocchi appunti. Controlla dopo la prossima sincronizzazione.',
    ],
    [
      'Move not confirmed: the event may be in both calendars. Check after the next sync.',
      'Verschieben nicht bestätigt: Der Termin ist möglicherweise in beiden Kalendern. Prüfe das nach der nächsten Synchronisierung.',
      'Spostamento non confermato: l’evento potrebbe trovarsi in entrambi i calendari. Controlla dopo la prossima sincronizzazione.',
    ],
    [
      'Move not confirmed: the task may be in both task lists. Check after the next sync.',
      'Verschieben nicht bestätigt: Die Aufgabe ist möglicherweise in beiden Aufgabenlisten. Prüfe das nach der nächsten Synchronisierung.',
      'Spostamento non confermato: l’attività potrebbe trovarsi in entrambi gli elenchi attività. Controlla dopo la prossima sincronizzazione.',
    ],
    [
      'Move not confirmed: the contact may be in both address books. Check after the next sync.',
      'Verschieben nicht bestätigt: Der Kontakt ist möglicherweise in beiden Adressbüchern. Prüfe das nach der nächsten Synchronisierung.',
      'Spostamento non confermato: il contatto potrebbe trovarsi in entrambe le rubriche. Controlla dopo la prossima sincronizzazione.',
    ],
  ]

  it.each([['en', 0], ['de', 1], ['it', 2]] as const)('says in %s that a move was not confirmed, for each item type', (locale, column) => {
    renderToasts(locale)
    for (const row of MOVE_UNCONFIRMED) expect(shownFor(row[0]).textContent).toBe(row[column])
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

describe('a toast that stays until it is closed', () => {
  afterEach(() => {
    vi.useRealTimers()
    useToastStore.setState({ toasts: [] })
  })

  const wait = (ms: number) => act(() => { vi.advanceTimersByTime(ms) })

  it('is still shown, not faded, after a minute, and its button closes it', () => {
    vi.useFakeTimers()
    renderToasts('en')
    act(() => showWarningToast('Left out of the export.', { stay: true }))
    act(() => showErrorToast('Server said no.'))

    wait(60_000)
    // Only the other toast ran out.
    expect(screen.queryByRole('alert')).toBeNull()
    expect(screen.getByRole('status')).toHaveTextContent('Left out of the export.')
    expect(screen.getByRole('status')).toHaveClass('opacity-100')

    fireEvent.click(screen.getByRole('button', { name: 'Dismiss' }))
    wait(300)
    expect(screen.queryByRole('status')).toBeNull()
  })
})
