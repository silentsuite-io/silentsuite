// @vitest-environment node
import { expect, it } from 'vitest'
import { parseVCard, splitVCardFile } from '@silentsuite/core/utils/vcard-parser'
import examples from '../../../../../../packages/core/fixtures/desktop-import-text.json'
import { noteFrontmatter } from '../../../lib/outbound-caldav/note-frontmatter'
import { readNote } from '../../../lib/outbound-caldav/notes'
import { readImportText } from '../read-import-text'

it('shares the exact exported Markdown headers and body boundaries with desktop import', () => {
  for (const example of examples.markdown) {
    if (!example.exported) continue
    expect(noteFrontmatter(example.exported) + example.body).toBe(example.input)
    expect(readNote(example.input)?.body).toBe(example.body)
  }
})

it('shares contact names, source UIDs and unreadable counts before assigning import UIDs', async () => {
  for (const example of examples.contacts) {
    const file = new File([example.input], 'contacts.vcf')
    const { cards, incomplete } = splitVCardFile(await readImportText(file))
    let skipped = incomplete
    const entries = []
    for (const card of cards) {
      try {
        const { uid, fn } = parseVCard(card, { strictTextEncoding: true, keepMissingUid: true })
        const unsafe = Array.from(uid).some(c => c.charCodeAt(0) < 32 || c.charCodeAt(0) === 127)
        entries.push([unsafe ? '' : uid, fn])
      } catch {
        skipped++
      }
    }
    expect({ entries, skipped }).toEqual({ entries: example.entries, skipped: example.skipped })
  }
})
