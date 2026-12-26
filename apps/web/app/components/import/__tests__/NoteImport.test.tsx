import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, screen } from '@testing-library/react'
import { renderWithIntl } from '@/src/__tests__/render-with-intl'
import { useEtebaseStore } from '@/app/stores/use-etebase-store'
import { useExperimentalStore } from '@/app/stores/use-experimental-store'
import { useNotebookStore } from '@/app/stores/use-notebook-store'
import NoteImport from '../NoteImport'
import { NoteImportSetting } from '../NoteImportSetting'

const run = vi.hoisted(() => vi.fn())
const inspect = vi.hoisted(() => vi.fn())
const start = vi.hoisted(() => vi.fn())
vi.mock('../note-import', async original => ({
  ...await original<object>(), notebookImport: () => ({ inspect, start }),
}))

beforeEach(() => {
  vi.clearAllMocks()
  useNotebookStore.setState({ lists: [{ id: 'n', name: 'Plans', visible: true, color: '', accessLevel: 1 }] })
  useEtebaseStore.setState({ accountFingerprint: 'one' })
  start.mockReturnValue(run)
})
afterEach(cleanup)

it('requires a separate opt-in for each account', () => {
  const view = renderWithIntl(<NoteImportSetting />)
  const toggle = screen.getByRole('switch', { name: 'Import Markdown notes' })
  expect(toggle).not.toBeChecked()
  fireEvent.click(toggle)
  expect(toggle).toBeChecked()
  view.unmount()
  useEtebaseStore.setState({ accountFingerprint: 'two' })
  renderWithIntl(<NoteImportSetting />)
  expect(screen.getByRole('switch')).not.toBeChecked()
  useExperimentalStore.getState().setNoteImportEnabled('one', false)
})

async function choose() {
  const { container } = renderWithIntl(<NoteImport />)
  const file = Object.assign(new File(['hello'], 'Trip.md'), { arrayBuffer: async () => new TextEncoder().encode('hello').buffer })
  fireEvent.change(container.querySelector('input[type=file]')!, { target: { files: [file] } })
  fireEvent.click(await screen.findByRole('button', { name: 'Import notes' }))
}

it('checks the Free allowance after asking about copies and resets Skip on each attempt', async () => {
  inspect.mockResolvedValue({ existing: new Map([['Trip', [{ uid: 'old', etag: 'r' }]]]), available: 0 })
  await choose()
  expect(await screen.findByRole('radio', { name: /^Skip/ })).toBeChecked()
  fireEvent.click(screen.getByRole('radio', { name: /^Add copies/ }))
  fireEvent.click(screen.getByRole('button', { name: 'Continue' }))
  expect(await screen.findByText(/Too many new notes/)).toBeVisible()
  expect(start).not.toHaveBeenCalled()
  fireEvent.click(screen.getByRole('button', { name: 'Import notes' }))
  expect(await screen.findByRole('radio', { name: /^Skip/ })).toBeChecked()
  fireEvent.click(screen.getByRole('button', { name: 'Continue' }))
  expect(await screen.findByText(/Already exists/)).toBeInTheDocument()
  expect(start.mock.calls[0]![0]).toHaveLength(0)
})

it('resumes the original run after a lost connection and stops on a refusal', async () => {
  inspect.mockResolvedValue({ existing: new Map(), available: 10 })
  run.mockRejectedValueOnce(new Error('offline')).mockRejectedValueOnce(Object.assign(new Error(), { name: 'PermissionDeniedError' }))
  await choose()
  fireEvent.click(await screen.findByRole('button', { name: 'Resume' }))
  expect(await screen.findByText(/Stopped/)).toBeVisible()
  expect(start).toHaveBeenCalledTimes(1)
  expect(run).toHaveBeenCalledTimes(2)
  expect(screen.queryByRole('button', { name: 'Resume' })).toBeNull()
})
