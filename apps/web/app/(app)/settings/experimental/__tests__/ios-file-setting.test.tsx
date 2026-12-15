import { act, fireEvent, screen, waitFor } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import { renderWithIntl } from '@/src/__tests__/render-with-intl'
import { useEtebaseStore } from '@/app/stores/use-etebase-store'
import { IOSFileSetting } from '../ios-file-setting'
import { IOSShareContact } from '../../../contacts/ios-share-contact'
import { deserializeContact } from '@silentsuite/core'

vi.mock('@/app/lib/ios-store', () => ({ isIOSStore: true }))
vi.mock('@/app/components/import/GoogleImportButton', () => ({ default: () => <a href="/google">Google</a> }))
vi.mock('@/app/components/import/MicrosoftImportButton', () => ({ default: () => <a href="/microsoft">Microsoft</a> }))
vi.mock('@/app/stores/use-auth-store', async () => {
  const { create } = await import('zustand')
  return { useAuthStore: create(() => ({ canWrite: () => true })) }
})

afterEach(() => {
  vi.unstubAllGlobals()
  localStorage.clear()
})

it('opts in per account, previews local files only and shares just the selected contact details', async () => {
  useEtebaseStore.setState({
    accountFingerprint: 'account-a',
    domainLoadState: { calendar: 'loaded', tasks: 'loaded', contacts: 'loaded', notes: 'loaded', preferences: 'unknown' },
  })
  const postMessage = vi.fn().mockResolvedValue(true)
  vi.stubGlobal('webkit', { messageHandlers: { shareContact: { postMessage } } })
  const card = 'BEGIN:VCARD\r\nVERSION:3.0\r\nFN:Pat\r\nTEL:123\r\nEMAIL:p@example.test\r\nNOTE:Private\r\nEND:VCARD'
  const { container } = renderWithIntl(<><IOSFileSetting /><IOSShareContact contact={deserializeContact(card)} /></>)
  const files = () => container.querySelectorAll<HTMLInputElement>('input[type=file]')
  const share = () => screen.queryByRole('button', { name: 'Share contact' })
  expect(files()).toHaveLength(0)
  expect(share()).toBeNull()
  fireEvent.click(screen.getByRole('switch', { name: 'File imports and contact sharing' }))
  expect([...files()].map(input => input.accept)).toEqual(['.ics', '.vcf'])
  expect(screen.queryAllByRole('link')).toHaveLength(0)
  expect(screen.queryByText(/Google|Microsoft|subscription|upgrade/i)).toBeNull()
  const calendar = [
    'BEGIN:VCALENDAR', 'VERSION:2.0', 'BEGIN:VEVENT', 'UID:123', 'SUMMARY:Meeting',
    'DTSTART:20260601T090000Z', 'DTEND:20260601T100000Z', 'END:VEVENT', 'END:VCALENDAR',
  ].join('\r\n')
  fireEvent.change(files()[0]!, { target: { files: [new File([calendar], 'test.ics')] } })
  await screen.findByRole('button', { name: /Import 1 events/ })
  fireEvent.change(files()[1]!, { target: { files: [new File([card], 'test.vcf')] } })
  await screen.findByRole('button', { name: /Import 1 contacts/ })
  expect(postMessage).not.toHaveBeenCalled()
  fireEvent.click(share()!)
  await waitFor(() => expect(postMessage).toHaveBeenCalledExactlyOnceWith({
    name: 'Pat', phones: ['123'], emails: ['p@example.test'],
  }))
  expect(JSON.stringify(localStorage)).not.toContain('example.test')
  act(() => useEtebaseStore.setState({ accountFingerprint: 'account-b' }))
  expect(files()).toHaveLength(0)
  expect(share()).toBeNull()
})
