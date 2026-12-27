// @vitest-environment node
import { expect, it } from 'vitest'
import { noteFileBytes } from '../../../lib/notes-export'
import { readBody, scanMarkdown } from '../markdown-files'

const body = '---\ntags: [trip]\n---\r\n#trip [[Plan]] ![[lake.png]]'
function file(path: string, data: BlobPart = body) {
  return Object.assign(new File([data], path.split('/').pop()!, { lastModified: 42 }), { webkitRelativePath: 'Vault/' + path })
}

it('previews a vault without reading attachments or losing properties', async () => {
  const files = Array.from({ length: 3200 }, (_, i) => file('東京/Plan #' + i + '.MD'))
  const { rows, excluded } = await scanMarkdown([...files, file('lake.png'), file('.trash/x.md'),
    file('.obsidian/plugins/y/README.md'), file('bad.md', new Uint8Array([255])), file('large.md', 'é'.repeat(262145))], false, () => true)
  expect(rows).toHaveLength(3200)
  expect(rows[0]).toMatchObject({ title: '東京/Plan #0', modified: 42 })
  expect(await readBody(rows[0]!)).toBe(body)
  expect(excluded.map(x => x.reason)).toEqual(['Not Markdown', 'Hidden', 'Hidden', 'Unreadable or invalid UTF-8', 'Over 512 KiB'])
})

it.each([null, 'A "quoted" / title ' + '長'.repeat(45)])('restores export metadata only on request, title %s', async title => {
  const bytes = noteFileBytes({ id: '1', notebookId: 'n', title, mtime: 12345, content: new TextEncoder().encode(body) })
  const files = [file('Notebook/Short.md', new Uint8Array(bytes))]
  const plain = await scanMarkdown(files, false, () => true)
  expect(await readBody(plain.rows[0]!)).toBe(new TextDecoder().decode(bytes))
  const restored = await scanMarkdown(files, true, () => true)
  expect(restored.rows[0]).toMatchObject({ title: title ?? 'Untitled', modified: 12345 })
  expect(await readBody(restored.rows[0]!)).toBe(body)
})
