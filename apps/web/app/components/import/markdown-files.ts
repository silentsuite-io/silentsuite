import { noteFrontmatter } from '../../lib/outbound-caldav/note-frontmatter'
import { readNote } from '../../lib/outbound-caldav/notes'

const MAX_BYTES = 512 * 1024
export type MarkdownFile = { file: File; path: string; title: string; modified: number; offset: number }
/** Keys of the ImportNotes texts. */
export type ExclusionReason = 'hidden' | 'notMarkdown' | 'over' | 'unreadable' | 'exists' | 'ambiguous' | 'changedUpload' | 'fileChanged' | 'unsaved'
export type Exclusion = { path: string; reason: ExclusionReason }

async function text(file: File) {
  const value = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(await file.arrayBuffer())
  if (value.includes('\0')) throw new Error('Binary file')
  return value
}

// Only consume headers that our exporter could have produced, and only on request.
function exportHeader(value: string) {
  if (!value.startsWith('---\n')) return
  const parsed = readNote(value)
  if (!parsed || parsed.body === value) return
  const offset = value.length - parsed.body.length
  const header = value.slice(0, offset)
  const date = /^modified: (.+)$/m.exec(header)
  const mtime = date ? Date.parse(date[1]!) : null
  if (mtime !== null && !Number.isFinite(mtime)) return
  if (noteFrontmatter({ title: parsed.title ?? null, mtime }) !== header) return
  return { title: parsed.title ?? 'Untitled', mtime, offset }
}

export async function scanMarkdown(files: File[], restore: boolean, current: () => boolean) {
  const rows: MarkdownFile[] = []
  const excluded: Exclusion[] = []
  let headers = 0
  for (const file of files) {
    if (!current()) throw new Error('Selection changed')
    const parts = (file.webkitRelativePath || file.name).split('/')
    const path = parts.slice(parts.length > 1 ? 1 : 0).join('/')
    const reason = path.split('/').some(p => p.startsWith('.')) ? 'hidden'
      : !/\.md$/i.test(path) ? 'notMarkdown'
      : file.size > MAX_BYTES ? 'over' : null
    if (reason) {
      excluded.push({ path, reason })
      continue
    }
    try {
      const header = exportHeader(await text(file))
      if (header) headers++
      const saved = restore ? header : undefined
      const title = saved?.title ?? path.slice(0, -3)
      rows.push({ file, path, title: title.trim() ? title : 'Untitled',
        modified: saved?.mtime ?? (Number.isFinite(file.lastModified) ? file.lastModified : Date.now()),
        offset: saved?.offset ?? 0 })
    } catch {
      excluded.push({ path, reason: 'unreadable' })
    }
  }
  return { rows, excluded, headers }
}

// Keep only file handles and metadata between preview and upload.
export async function readBody(row: MarkdownFile) {
  const value = await text(row.file)
  if (row.offset) {
    const header = exportHeader(value)
    if (!header || header.offset !== row.offset || header.title !== row.title
      || (header.mtime ?? row.file.lastModified) !== row.modified) throw new Error('Export header changed')
  }
  return value.slice(row.offset)
}
