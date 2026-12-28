import { describe, expect, it, vi } from 'vitest'
import { fireEvent, screen } from '@testing-library/react'
import { renderWithIntl } from '@/src/__tests__/render-with-intl'
import ContactImport from '../ContactImport'
import TaskImport from '../TaskImport'
import { useAuthStore } from '@/app/stores/use-auth-store'
import { useContactListStore } from '@/app/stores/use-contact-list-store'
import { useTaskListStore } from '@/app/stores/use-task-list-store'

vi.mock('@/app/lib/config', async original => ({
  ...await original<object>(), GOOGLE_IMPORT_CLIENT_ID: 'test', MICROSOFT_IMPORT_CLIENT_ID: 'test',
}))
vi.mock('@/app/lib/google-import/experiment', () => ({ useGoogleImportExperiment: () => true }))

describe('guided picker', () => {
  const lists = [{ id: 'mine', name: 'Home', accessLevel: 1, visible: true, color: '#123456' }]
  function setup() {
    useAuthStore.setState({ user: { id: 'self-hosted', email: 'sample@example.test', isAdmin: false, planId: 'self-hosted', onboardedAt: null } })
  }

  it('shows German file and provider labels and a contact preview without platform help', async () => {
    setup()
    useContactListStore.setState({ lists })
    const { container } = renderWithIntl(<ContactImport guided onImportComplete={vi.fn()} />, { locale: 'de' })
    expect(screen.queryByText('Apple Contacts')).toBeNull()
    expect(screen.getByText('Dateien auswählen')).toBeTruthy()
    expect(screen.getByText('Aus Google importieren')).toBeTruthy()
    expect(screen.getByText('Aus Microsoft importieren')).toBeTruthy()
    expect(screen.getAllByRole('link')).toHaveLength(3)
    const file = new File(['BEGIN:VCARD\r\nVERSION:3.0\r\nFN:Sam\r\nEND:VCARD\r\n'], 'Sam.vcf')
    fireEvent.change(container.querySelector('input[type=file]')!, { target: { files: [file] } })
    expect(await screen.findByText('1 Kontakt importieren')).toBeTruthy()
    expect(screen.getByText('Abbrechen')).toBeTruthy()
  })

  it('shows the Italian task preview without platform help', async () => {
    setup()
    useTaskListStore.setState({ lists })
    const { container } = renderWithIntl(<TaskImport guided onImportComplete={vi.fn()} />, { locale: 'it' })
    expect(screen.queryByText('Apple Reminders')).toBeNull()
    expect(screen.getByText('Scegli file')).toBeTruthy()
    const file = new File(['TYPE,CONTENT\ntask,Test\n'], 'Tasks.csv')
    fireEvent.change(container.querySelector('input[type=file]')!, { target: { files: [file] } })
    expect(await screen.findByText('Importa 1 attività')).toBeTruthy()
    expect(screen.getByText('Annulla')).toBeTruthy()
  })
})
