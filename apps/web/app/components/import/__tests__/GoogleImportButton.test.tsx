import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, fireEvent, screen, waitFor } from '@testing-library/react'

const config = vi.hoisted(() => ({ GOOGLE_IMPORT_CLIENT_ID: '' }))
vi.mock('@/app/lib/config', () => config)

const importer = vi.hoisted(() => ({
  evaluated: vi.fn(),
  loadGoogleCalendars: vi.fn(),
  loadGoogleContacts: vi.fn(),
  cancelGoogleImport: vi.fn(),
}))
vi.mock('@/app/lib/google-import/importer', () => {
  importer.evaluated()
  return importer
})

import { GoogleImportSetting } from '@/app/(app)/settings/experimental/google-import-setting'
import { writeGoogleImportExperiment } from '@/app/lib/google-import/experiment'
import { renderWithIntl } from '@/src/__tests__/render-with-intl'
import GoogleImportButton from '../GoogleImportButton'
import browserPaths from '@/app/lib/desktop-browser-paths.json'

describe('Import from Google button', () => {
  const popup = { sessionStorage: { clear: vi.fn() }, close: vi.fn(), closed: false }
  beforeEach(() => {
    config.GOOGLE_IMPORT_CLIENT_ID = 'client-1.apps.googleusercontent.com'
    writeGoogleImportExperiment(true)
    vi.spyOn(window, 'open').mockReturnValue(popup as unknown as Window)
    importer.loadGoogleCalendars.mockReset()
    importer.cancelGoogleImport.mockReset()
  })
  afterEach(() => {
    vi.restoreAllMocks()
    vi.unstubAllEnvs()
    localStorage.removeItem('silentsuite-experimental-google-tasks-v1')
    localStorage.removeItem('silentsuite-experimental-google-import-v1')
  })

  it('requires an opt-in even with a client ID and hides the button again on opt-out', () => {
    writeGoogleImportExperiment(false)
    renderWithIntl(<><GoogleImportSetting /><GoogleImportButton kind="calendar" onLoaded={vi.fn()} onError={vi.fn()} /></>)
    const toggle = screen.getByRole('switch', { name: 'Import from Google' })
    expect(toggle).not.toBeChecked()
    expect(screen.queryByRole('button')).toBeNull()
    fireEvent.click(toggle)
    expect(screen.getByRole('button', { name: 'Import from Google' })).toBeInTheDocument()
    fireEvent.click(toggle)
    expect(screen.queryByRole('button')).toBeNull()
  })

  it('hides Tasks on standard builds even with both browser preferences saved', () => {
    vi.stubEnv('NEXT_PUBLIC_GOOGLE_TASKS_IMPORT', undefined)
    writeGoogleImportExperiment(true, 'tasks')
    renderWithIntl(<><GoogleImportSetting /><GoogleImportButton kind="tasks" onStart={vi.fn()} onLoaded={vi.fn()} onError={vi.fn()} /></>)
    expect(screen.getByRole('switch', { name: 'Import from Google' })).toBeChecked()
    expect(screen.queryByRole('switch', { name: 'Import Google Tasks' })).toBeNull()
    expect(screen.queryByRole('button')).toBeNull()
    expect(window.open).not.toHaveBeenCalled()
  })

  it('is hidden when no Google client ID is configured', () => {
    config.GOOGLE_IMPORT_CLIENT_ID = ''
    const { container } = renderWithIntl(<><GoogleImportSetting /><GoogleImportButton kind="calendar" onLoaded={vi.fn()} onError={vi.fn()} /></>)
    expect(container).toBeEmptyDOMElement()
  })

  it('says no access is kept and links to where the Google permission is removed', () => {
    renderWithIntl(<GoogleImportButton kind="contacts" onLoaded={vi.fn()} onError={vi.fn()} />)
    expect(screen.getByText(/After the import, SilentSuite keeps no access to your Google account\./)).toBeInTheDocument()
    const link = screen.getByRole('link', { name: 'third-party connections' })
    expect(link).toHaveAttribute('href', 'https://myaccount.google.com/connections')
    // The desktop app opens only listed addresses.
    expect(browserPaths.downloadUrls).toContain((link as HTMLAnchorElement).href)
    expect(link).toHaveAttribute('rel', 'noopener noreferrer')
  })

  it('loads the importer only when clicked, opening the popup inside the click', async () => {
    const onLoaded = vi.fn()
    const result = { calendars: [], unreadable: 0 }
    importer.loadGoogleCalendars.mockResolvedValue(result)
    renderWithIntl(<GoogleImportButton kind="calendar" onLoaded={onLoaded} onError={vi.fn()} />)
    expect(importer.evaluated).not.toHaveBeenCalled()

    fireEvent.click(screen.getByRole('button', { name: 'Import from Google' }))
    expect(window.open).toHaveBeenCalledWith('about:blank', 'silentsuite-google-import-calendar', 'popup,width=520,height=680')
    expect(popup.sessionStorage.clear).toHaveBeenCalled()
    await waitFor(() => expect(onLoaded).toHaveBeenCalledWith(result))
    expect(importer.evaluated).toHaveBeenCalledTimes(1)
    expect(importer.loadGoogleCalendars).toHaveBeenCalledWith(expect.objectContaining({ clientId: 'client-1.apps.googleusercontent.com', popup }))
  })

  it('calendar and contacts runs use different popup windows', () => {
    importer.loadGoogleCalendars.mockReturnValue(new Promise(() => undefined))
    importer.loadGoogleContacts.mockReturnValue(new Promise(() => undefined))
    renderWithIntl(<><GoogleImportButton kind="calendar" onLoaded={vi.fn()} onError={vi.fn()} /><GoogleImportButton kind="contacts" onLoaded={vi.fn()} onError={vi.fn()} /></>)
    for (const button of screen.getAllByRole('button', { name: 'Import from Google' })) fireEvent.click(button)
    const names = vi.mocked(window.open).mock.calls.map((call) => call[1])
    expect(names).toEqual(['silentsuite-google-import-calendar', 'silentsuite-google-import-contacts'])
  })

  it('replaces a popup left on the sign-in page by an earlier run, in the same click', async () => {
    const stale = {
      get sessionStorage(): Storage { throw new DOMException('Blocked a cross-origin frame', 'SecurityError') },
      close: vi.fn(),
    }
    vi.mocked(window.open).mockReturnValueOnce(stale as unknown as Window)
    const onLoaded = vi.fn()
    const onError = vi.fn()
    importer.loadGoogleCalendars.mockResolvedValue({ calendars: [], unreadable: 0 })
    popup.sessionStorage.clear.mockClear()
    renderWithIntl(<GoogleImportButton kind="calendar" onLoaded={onLoaded} onError={onError} />)

    fireEvent.click(screen.getByRole('button', { name: 'Import from Google' }))
    expect(stale.close).toHaveBeenCalledTimes(1)
    expect(popup.sessionStorage.clear).toHaveBeenCalledTimes(1)
    await waitFor(() => expect(onLoaded).toHaveBeenCalled())
    expect(importer.loadGoogleCalendars).toHaveBeenCalledWith(expect.objectContaining({ popup }))
    expect(onError).not.toHaveBeenCalled()
  })

  it('opens no sign-in when the new popup cannot be cleared either', () => {
    const blocked = {
      get sessionStorage(): Storage { throw new DOMException('Denied', 'SecurityError') },
      close: vi.fn(),
    }
    vi.mocked(window.open).mockReturnValue(blocked as unknown as Window)
    const onError = vi.fn()
    renderWithIntl(<GoogleImportButton kind="calendar" onLoaded={vi.fn()} onError={onError} />)
    fireEvent.click(screen.getByRole('button', { name: 'Import from Google' }))
    expect(window.open).toHaveBeenCalledTimes(2)
    expect(blocked.close).toHaveBeenCalledTimes(2)
    expect(onError).toHaveBeenCalledExactlyOnceWith('The Google import failed. Please try again.')
    expect(importer.loadGoogleCalendars).not.toHaveBeenCalled()
  })

  it('cancel and leaving the page end the run and drop the token', async () => {
    importer.loadGoogleCalendars.mockReturnValue(new Promise(() => undefined))
    const onError = vi.fn()
    const view = renderWithIntl(<GoogleImportButton kind="calendar" onLoaded={vi.fn()} onError={onError} />)
    fireEvent.click(screen.getByRole('button', { name: 'Import from Google' }))
    await waitFor(() => expect(importer.loadGoogleCalendars).toHaveBeenCalled())
    const signal = importer.loadGoogleCalendars.mock.calls[0]![0].signal as AbortSignal
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }))
    expect(signal.aborted).toBe(true)
    expect(importer.cancelGoogleImport).toHaveBeenCalledTimes(1)

    fireEvent.click(screen.getByRole('button', { name: 'Import from Google' }))
    await waitFor(() => expect(importer.loadGoogleCalendars).toHaveBeenCalledTimes(2))
    view.unmount()
    expect(importer.cancelGoogleImport).toHaveBeenCalledTimes(2)
    expect(onError).not.toHaveBeenCalled()
  })

  it('shows only fixed messages for failures', async () => {
    importer.loadGoogleCalendars.mockRejectedValue(new Error('ya29.secret in some library message'))
    const onError = vi.fn()
    renderWithIntl(<GoogleImportButton kind="calendar" onLoaded={vi.fn()} onError={onError} />)
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Import from Google' })) })
    await waitFor(() => expect(onError).toHaveBeenCalledWith('The Google import failed. Please try again.'))
    expect(popup.close).toHaveBeenCalled()
  })
})
