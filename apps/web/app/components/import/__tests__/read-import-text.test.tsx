import { describe, expect, it, vi } from 'vitest'
import { fireEvent, screen } from '@testing-library/react'
import { renderWithIntl } from '@/src/__tests__/render-with-intl'
import CalendarImport from '../CalendarImport'
import ContactImport from '../ContactImport'
import TaskImport from '../TaskImport'
import { readImportText } from '../read-import-text'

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

describe('readImportText', () => {
  const utf8 = (text: string) => new TextEncoder().encode(text)
  const read = (...parts: Uint8Array[]) => readImportText(new File(parts as BlobPart[], 'a.ics'))

  it('reads only the lines that are not UTF-8 as Windows-1252', async () => {
    expect(await read(utf8('A:Grüße Müller\r\n'), singleByte('B:für 5 €\r\n'), utf8('C:Zoë 日本\r\n')))
      .toBe('A:Grüße Müller\r\nB:für 5 €\r\nC:Zoë 日本\r\n')
    expect(await read(utf8('A:Grüße\n'), singleByte('B:für'))).toBe('A:Grüße\nB:für')
  })

  it('judges a folded line as a whole', async () => {
    const folded = 'A:für\r\n Müller\r\n\tund Zoë\r\n'
    expect(await read(singleByte(folded), utf8('B:日本\r\n'))).toBe(`${folded}B:日本\r\n`)
  })

  it.each(['\r\n ', '\n\t'])('joins a fold in the middle of a character, also beside a line that is not UTF-8', async (fold) => {
    const [first, ...rest] = utf8('日本 Käse')
    const split = [utf8('A:'), Uint8Array.of(first!), utf8(fold), Uint8Array.from(rest), utf8('\r\n')]
    expect(await read(...split)).toBe('A:日本 Käse\r\n')
    expect(await read(...split, singleByte('B:für\r\n'))).toBe('A:日本 Käse\r\nB:für\r\n')
  })

  it('reads whole files in one encoding, with or without a byte order mark', async () => {
    const text = 'A:Grüße\r\n folded €\r\n\r\nB:Zoë'
    expect(await read(utf8(text))).toBe(text)
    expect(await read(Uint8Array.of(0xef, 0xbb, 0xbf), utf8(text))).toBe(text)
    expect(await read(singleByte(text))).toBe(text)
    expect(await read()).toBe('')
  })
})
