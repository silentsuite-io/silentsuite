import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import path from 'node:path'
import { compileFunction } from 'node:vm'
import ts from 'typescript'
import { expect, it } from 'vitest'

// These modules import each other in a circle, and script chunks can arrive in any order, so each
// of them may be the first one a page runs. None may read an export another has not set yet.
// Vite turns such a read into `undefined` where the browser throws "Cannot access ... before
// initialization", so importing the modules here would hide it. This loads them with a small loader
// that throws as the browser does, and keeps a separate module registry for each start.
const CIRCLE = [
  'stores/use-auth-store',
  'stores/use-etebase-store',
  'stores/use-sync-store',
  'stores/connected-calendars',
  'stores/hosted-events',
  'lib/hosted-events/events',
  'lib/hosted-events/proposals',
  'lib/hosted-caldav/client',
  'lib/calendar-session',
  'lib/sync-activity',
  'lib/birthday-calendar/trigger',
]

const WEB = path.resolve(__dirname, '../../..')
const { config } = ts.readConfigFile(path.join(WEB, 'tsconfig.json'), ts.sys.readFile)
const { options } = ts.parseJsonConfigFileContent(config, ts.sys, WEB)
const compiled = new Map<string, string>()

function compile(file: string): string {
  let code = compiled.get(file)
  if (code === undefined) {
    code = ts.transpileModule(readFileSync(file, 'utf8'), {
      fileName: file,
      compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX, esModuleInterop: true },
    }).outputText
    compiled.set(file, code)
  }
  return code
}

function loadFirst(entry: string): void {
  const registry = new Map<string, object>()
  const load = (file: string): object => {
    const known = registry.get(file)
    if (known) return known
    const exports: Record<string, unknown> = {}
    let loading = true
    const seenByImporters = new Proxy(exports, {
      get(target, name: string) {
        if (loading && name !== '__esModule' && target[name] === undefined) {
          throw new ReferenceError(`Cannot access '${name}' of ${path.relative(WEB, file)} before initialization`)
        }
        return target[name]
      },
    })
    registry.set(file, seenByImporters)
    const packageRequire = createRequire(file)
    compileFunction(compile(file), ['require', 'exports'], { filename: file })((specifier: string) => {
      const target = ts.resolveModuleName(specifier, file, options, ts.sys).resolvedModule?.resolvedFileName
      return target && /(?<!\.d)\.tsx?$/.test(target) && !target.includes('node_modules') ? load(target) : packageRequire(specifier)
    }, seenByImporters)
    loading = false
    return seenByImporters
  }
  load(path.join(WEB, 'app', `${entry}.ts`))
}

it.each(CIRCLE)('starts with %s first', (entry) => {
  expect(() => loadFirst(entry)).not.toThrow()
}, 60_000)
