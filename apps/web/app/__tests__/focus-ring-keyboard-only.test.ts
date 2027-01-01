import { readdirSync, readFileSync, statSync } from 'node:fs'
import { join, relative } from 'node:path'
import { describe, expect, it } from 'vitest'

// A button or link that rings on `focus:` keeps the ring after a mouse click, because Chromium and
// Firefox focus a button when it is clicked. The ring then reads as a text box around a name (the
// sidebar notebook name) or as a stuck selection. Buttons and links ring on `focus-visible:`, which
// the browser applies for keyboard focus only. Text fields, text areas and selects keep `focus:`:
// a browser matches :focus-visible on a click into them anyway.

const APP_DIR = join(process.cwd(), 'app')

function sourceFiles(dir: string): string[] {
  const files: string[] = []
  for (const name of readdirSync(dir)) {
    if (name === '__tests__' || name === 'node_modules') continue
    const full = join(dir, name)
    if (statSync(full).isDirectory()) files.push(...sourceFiles(full))
    else if (full.endsWith('.tsx') && !full.endsWith('.test.tsx')) files.push(full)
  }
  return files
}

// The text of an opening tag, from "<tag" to its closing ">" (a ">" inside {...} does not close it).
function openingTags(source: string, tagPattern: RegExp): { text: string; offset: number }[] {
  const tags: { text: string; offset: number }[] = []
  for (const match of source.matchAll(tagPattern)) {
    let depth = 0
    let end = (match.index ?? 0) + match[0].length
    for (; end < source.length; end += 1) {
      const char = source[end]
      if (char === '{') depth += 1
      else if (char === '}') depth -= 1
      else if (char === '>' && depth === 0 && source[end - 1] !== '=') break
    }
    tags.push({ text: source.slice(match.index ?? 0, end), offset: match.index ?? 0 })
  }
  return tags
}

// Names of strings that carry a `focus:ring` class, such as `const focusRing = '... focus:ring-2 ...'`.
function ringConstants(source: string): string[] {
  const names = new Set<string>()
  for (const [, name, value] of source.matchAll(/(?:const|let)\s+(\w+)\s*=\s*([`'"][^\n]*)/g)) {
    if (/(?<![\w-])focus:ring/.test(value) || [...value.matchAll(/\$\{(\w+)\}/g)].some(match => names.has(match[1]))) {
      names.add(name)
    }
  }
  return [...names]
}

describe('keyboard-only focus rings on buttons and links', () => {
  it.each(['login', 'signup'])('keeps %s checkbox rings keyboard-only', page => {
    const source = readFileSync(join(APP_DIR, '(auth)', page, 'page.tsx'), 'utf8')
    const checkboxes = openingTags(source, /<input\s/g).filter(tag => tag.text.includes('type="checkbox"'))
    expect(checkboxes.length).toBeGreaterThan(0)
    for (const tag of checkboxes) expect(tag.text).not.toMatch(/(?<![\w-])focus:ring/)
  })

  it('recognises a ring composed into another class string', () => {
    const source = "const ring = 'focus:ring-2'\nconst field = `rounded ${ring}`"
    expect(ringConstants(source)).toEqual(['ring', 'field'])
  })

  it('never rings a button or link on plain focus', () => {
    const found: string[] = []
    for (const file of sourceFiles(APP_DIR)) {
      const source = readFileSync(file, 'utf8')
      const constants = ringConstants(source)
      for (const tag of openingTags(source, /<(?:button|a|Link)(?=[\s>])/g)) {
        const line = source.slice(0, tag.offset).split('\n').length
        const where = `${relative(process.cwd(), file).replace(/\\/g, '/')}:${line}`
        if (/(?<![\w-])focus:ring/.test(tag.text)) found.push(`${where} rings on focus: use focus-visible:`)
        for (const name of constants) {
          if (new RegExp(`\\b${name}\\b`).test(tag.text)) found.push(`${where} uses ${name}, which rings on focus:`)
        }
      }
    }
    expect(found).toEqual([])
  })

  it('finds the buttons it checks', () => {
    // A scan that matches nothing would pass for the wrong reason.
    const source = readFileSync(join(APP_DIR, 'components/CollectionListItem.tsx'), 'utf8')
    expect(openingTags(source, /<button(?=[\s>])/g).length).toBeGreaterThanOrEqual(5)
    expect(ringConstants("const focusRing = 'focus:outline-none focus:ring-2'")).toEqual(['focusRing'])
    expect(ringConstants("const ok = 'focus:outline-none focus-visible:ring-2'")).toEqual([])
  })
})
