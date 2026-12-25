import { describe, expect, it, vi } from 'vitest'
import { fireEvent, screen } from '@testing-library/react'
import { renderWithIntl } from '@/src/__tests__/render-with-intl'
import CalendarImport from '../CalendarImport'
import ContactImport from '../ContactImport'
import TaskImport from '../TaskImport'

const vcard = (...lines: string[]) => ['BEGIN:VCARD', ...lines, 'END:VCARD', ''].join('\r\n')
const ics = (type: string, summary: string) => ['BEGIN:VCALENDAR', `BEGIN:${type}`, 'UID:a', 'DTSTART:20260601T090000Z', `SUMMARY:${summary}`, `END:${type}`, 'END:VCALENDAR', ''].join('\r\n')
/** One byte per character: Windows-1252 for these letters. */
const singleByte = (text: string) => Uint8Array.from(text, (char) => (char === '€' ? 0x80 : char.charCodeAt(0)))

async function preview(Import: typeof CalendarImport | typeof ContactImport | typeof TaskImport, name: string, bytes: Uint8Array, title: string) {
  const { container } = renderWithIntl(<Import onImportComplete={vi.fn()} />)
  fireEvent.change(container.querySelector('input[type="file"]')!, { target: { files: [new File([bytes as BlobPart], name)] } })
  expect(await screen.findByText(title)).toBeInTheDocument()
}

describe('import file encodings', () => {
  it('reads Windows-1252 contacts, events and tasks', async () => {
    await preview(ContactImport, 'a.vcf', singleByte(vcard('VERSION:2.1', 'FN;CHARSET=Windows-1252:Jürgen Müller')), 'Jürgen Müller')
    await preview(CalendarImport, 'a.ics', singleByte(ics('VEVENT', 'Prüfung 5 €')), 'Prüfung 5 €')
    await preview(TaskImport, 'b.ics', singleByte(ics('VTODO', 'Bücher für Zoë')), 'Bücher für Zoë')
  })

  it('keeps reading UTF-8, with or without a byte order mark', async () => {
    const utf8 = new TextEncoder().encode(ics('VTODO', 'Grüße 日本'))
    await preview(TaskImport, 'a.ics', utf8, 'Grüße 日本')
    await preview(TaskImport, 'b.ics', new Uint8Array([0xef, 0xbb, 0xbf, ...new TextEncoder().encode(ics('VTODO', 'Größe'))]), 'Größe')
  })

  it('keeps UTF-8 whose lines were folded inside a character', async () => {
    const bytes = [...new TextEncoder().encode(ics('VTODO', 'Käse und Brötchen'))]
    const inside = bytes.indexOf(0xc3) + 1
    bytes.splice(inside, 0, 0x0d, 0x0a, 0x20)
    await preview(TaskImport, 'a.ics', new Uint8Array(bytes), 'Käse und Brötchen')
  })

  it('keeps decoding quoted-printable vCard 2.1 text by its own charset', async () => {
    await preview(ContactImport, 'a.vcf', singleByte(vcard('VERSION:2.1', 'FN;CHARSET=Windows-1252;ENCODING=QUOTED-PRINTABLE:J=FCrgen')), 'Jürgen')
  })
})
