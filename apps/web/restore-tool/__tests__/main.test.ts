import { readFileSync } from 'node:fs'
import path from 'node:path'
import { expect, it, vi } from 'vitest'

const core = vi.hoisted(() => ({ openBackup: vi.fn(), restoreFiles: vi.fn() }))
vi.mock('../core', () => ({ ...core, BackupError: class extends Error {} }))

it('shows what could not be read and what the server had already lost', async () => {
  const page = readFileSync(path.join(__dirname, '../index.html'), 'utf8')
  document.body.innerHTML = /<body>([\s\S]*)<\/body>/.exec(page)![1]!
  await import('../main')
  const counts = { events: 1, tasks: 0, contacts: 2, notes: 0, other: 0, unreadable: 3 }
  core.restoreFiles.mockResolvedValue({ zip: { generateAsync: async () => new Blob() }, counts })
  Object.defineProperty(document.getElementById('file'), 'files', { value: [new File(['x'], 'a.ssbackup')] })

  for (const [damaged, text] of [
    [0, '3 items could not be read.'],
    [1, '3 items could not be read. Parts of some items were already missing on the server.'],
    [2, '3 items could not be read. Parts of some items were already missing on the server.'],
  ] as const) {
    core.openBackup.mockResolvedValue({ damaged })
    document.getElementById('form')!.dispatchEvent(new Event('submit', { cancelable: true }))
    await vi.waitFor(() => expect(document.getElementById('result')!.hidden).toBe(false))
    expect(document.getElementById('left-out')!.textContent).toBe(text)
  }
})
