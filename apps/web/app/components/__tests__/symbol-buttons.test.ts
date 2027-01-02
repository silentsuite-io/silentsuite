import { readdirSync, readFileSync } from 'node:fs'
import { join, relative } from 'node:path'
import ts from 'typescript'
import { expect, it } from 'vitest'

// The hover text (hover-text.tsx) shows the accessible name of a button that shows only a symbol.
// A new button without a name would show nothing, to anyone, so this reads every screen's source.
const APP = join(__dirname, '../..')
const CLICKED = new Set(['button', 'a', 'Link', 'summary', 'DesktopBrowserLink'])

type Tag = ts.JsxOpeningElement | ts.JsxSelfClosingElement
const tagOf = (node: ts.JsxElement | ts.JsxSelfClosingElement): Tag => ts.isJsxElement(node) ? node.openingElement : node
const attribute = (tag: Tag, name: string) => tag.attributes.properties.find(
  (property): property is ts.JsxAttribute => ts.isJsxAttribute(property) && property.name.getText() === name)
const hasSpread = (tag: Tag) => tag.attributes.properties.some(ts.isJsxSpreadAttribute)
const classOf = (tag: Tag) => attribute(tag, 'className')?.initializer?.getText() ?? ''

/** What a child of a button puts on the screen: `text`, only a `symbol`, a `hidden` name for screen readers, or `nothing`. */
type Shows = Set<'text' | 'symbol' | 'hidden'>
function shows(node: ts.Node, symbols: Set<string>): Shows {
  const all = (nodes: readonly ts.Node[]): Shows => new Set(nodes.flatMap((child) => [...shows(child, symbols)]))
  if (ts.isJsxText(node)) return new Set(/[\p{L}\p{N}]/u.test(node.text) ? ['text'] : node.text.trim() ? ['symbol'] : [])
  if (ts.isStringLiteralLike(node)) return new Set(/[\p{L}\p{N}]/u.test(node.text) ? ['text'] : ['symbol'])
  if (ts.isJsxExpression(node)) return node.expression ? shows(node.expression, symbols) : new Set()
  if (ts.isParenthesizedExpression(node)) return shows(node.expression, symbols)
  if (ts.isConditionalExpression(node)) return all([node.whenTrue, node.whenFalse])
  if (ts.isBinaryExpression(node)) return shows(node.right, symbols)
  if (ts.isJsxFragment(node)) return all(node.children)
  if (node.kind === ts.SyntaxKind.NullKeyword || node.kind === ts.SyntaxKind.FalseKeyword) return new Set()
  if (ts.isJsxElement(node) || ts.isJsxSelfClosingElement(node)) {
    const tag = tagOf(node)
    const name = tag.tagName.getText()
    if (name === 'svg' || name === 'img' || symbols.has(name)) return new Set(['symbol'])
    if (ts.isJsxSelfClosingElement(node)) return new Set([/^[a-z]/.test(name) ? 'symbol' : 'text'])
    const inside = all(node.children)
    if (/\bsr-only\b/.test(classOf(tag)) && !/not-sr-only/.test(classOf(tag))) return new Set(inside.size ? ['hidden'] : [])
    return inside.size ? inside : new Set(['symbol'])
  }
  return new Set(['text'])
}

function problemsIn(file: string, source = readFileSync(file, 'utf8')) {
  const tree = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX)
  const symbols = new Set<string>(['Icon'])
  for (const statement of tree.statements) {
    if (!ts.isImportDeclaration(statement) || !/^'lucide-react'$/.test(statement.moduleSpecifier.getText())) continue
    const names = statement.importClause?.namedBindings
    if (names && ts.isNamedImports(names)) for (const name of names.elements) symbols.add(name.name.text)
  }
  const problems: string[] = []
  let found = 0
  const visit = (node: ts.Node) => {
    ts.forEachChild(node, visit)
    if (!ts.isJsxElement(node) && !ts.isJsxSelfClosingElement(node)) return
    const tag = tagOf(node)
    const name = tag.tagName.getText()
    // `Link` is also the name of a symbol.
    if ((!CLICKED.has(name) || symbols.has(name)) && !/^["{]*'?button\b/.test(attribute(tag, 'role')?.initializer?.getText() ?? '')) return
    const inside = ts.isJsxElement(node) ? new Set(node.children.flatMap((child) => [...shows(child, symbols)])) : new Set()
    if (inside.has('text') || (ts.isJsxSelfClosingElement(node) && hasSpread(tag))) return
    found++
    const at = `${relative(APP, file)}:${tree.getLineAndCharacterOfPosition(tag.getStart()).line + 1}`
    if (!attribute(tag, 'aria-label') && !attribute(tag, 'aria-labelledby') && !inside.has('hidden')) problems.push(`${at} has no name`)
    // `title` is the browser's own hover text, which the keyboard never shows: fine only for why a button is off.
    else if (attribute(tag, 'title') && !/: undefined\}$/.test(attribute(tag, 'title')!.getText())) problems.push(`${at} uses title, not aria-label or data-hover-text`)
  }
  visit(tree)
  return { problems, found }
}

it('names every button that shows only a symbol', () => {
  const files = readdirSync(APP, { recursive: true, encoding: 'utf8' }).filter((file) => file.endsWith('.tsx') && !file.includes('__tests__'))
  const results = files.map((file) => problemsIn(join(APP, file)))
  expect(results.flatMap(({ problems }) => problems)).toEqual([])
  // So a change that stops this test from finding them does not pass unseen.
  expect(results.reduce((sum, { found }) => sum + found, 0)).toBeGreaterThan(70)
})

it.each([
  ['<button><X /></button>', 'has no name'],
  ['<button>{open ? <X /> : <Menu />}</button>', 'has no name'],
  ['<button><span className="dot" /></button>', 'has no name'],
  ['<div role="button">×</div>', 'has no name'],
  ['<Link href="/"><svg /></Link>', 'has no name'],
  ['<button aria-label={name} title={name}><X /></button>', 'uses title'],
  ['<button aria-label={name}><X /></button>', undefined],
  ['<button aria-label={name} title={off ? reason : undefined}><X /></button>', undefined],
  ['<button><X /><span className="sr-only">{name}</span></button>', undefined],
  ['<button><X />{name}</button>', undefined],
])('reads %s', (source, problem) => {
  const { problems } = problemsIn(join(APP, 'sample.tsx'), `import { Menu, X } from 'lucide-react'\nexport const sample = ${source}`)
  expect(problems.join()).toEqual(problem ? expect.stringContaining(problem) : '')
})
