import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { basename, dirname, join, relative, resolve as resolvePath } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import {
  contentSecurityPolicy, hasStaticJavaScriptAttribution, inlineScriptHashes, isBundledPath,
  NEXT_NOMODULE_SHA256, NOTES_MARKDOWN_WORKER, NOTES_MARKDOWN_WORKER_POLICY, urlPathFor,
} from './bundle-contract.mjs'

test('the Android runtime Back fixture is built from the current production hook', () => {
  const assets = new URL('../../../android/app/src/androidTest/assets/webapp/', import.meta.url)
  const manifest = JSON.parse(readFileSync(new URL('manifest.json', assets), 'utf8'))
  const entry = manifest.files['/overlay-back.js']
  const script = readFileSync(new URL(entry.asset, assets))
  const hook = readFileSync(new URL('../app/lib/use-android-overlay-back.ts', import.meta.url))
  const digest = (bytes) => createHash('sha256').update(bytes).digest('hex')
  assert.equal(digest(script), entry.sha256)
  assert.ok(script.toString('utf8').startsWith(`/*! Generated overlay-back fixture. Hook SHA-256: ${digest(hook)}\n`),
    'Regenerate with node android/app/src/androidTest/webapp-fixture/generate.mjs')
})

test('bundled scripts need module sources or a matching explicit attribution', () => {
  const chunk = '/_next/static/chunks/1-123abc.js'
  const polyfills = '/_next/static/chunks/polyfills-123abc.js'
  const runtime = '/_next/static/chunks/webpack-123abc.js'
  const manifest = '/_next/static/android-bundle/_buildManifest.js'
  assert.equal(hasStaticJavaScriptAttribution(chunk, {}), false)
  assert.equal(hasStaticJavaScriptAttribution(chunk, { attribution: { source: 'webpack-chunk', resources: 0 } }), false)
  assert.equal(hasStaticJavaScriptAttribution(chunk, { attribution: { source: 'webpack-chunk', resources: 1 } }), true)
  assert.equal(hasStaticJavaScriptAttribution(chunk, { attribution: { source: 'webpack-runtime' } }), false)
  assert.equal(hasStaticJavaScriptAttribution(runtime, {}), false)
  assert.equal(hasStaticJavaScriptAttribution(runtime, { attribution: { source: 'webpack-runtime' } }), true)
  const nextPolyfills = { sha256: NEXT_NOMODULE_SHA256, attribution: { source: 'next-nomodule' } }
  assert.equal(hasStaticJavaScriptAttribution(polyfills, nextPolyfills), true)
  assert.equal(hasStaticJavaScriptAttribution(polyfills, { ...nextPolyfills, sha256: 'different' }), false)
  assert.equal(hasStaticJavaScriptAttribution(manifest, { attribution: { source: 'next-generated-manifest' } }), true)
})

test('only the exact login, data and Settings routes and payloads are bundled', () => {
  for (const kept of [
    'index.html', 'index.txt', '404.html', '404/index.html', 'login/index.html', 'login/index.txt',
    'calendar/index.html', 'tasks/index.html', 'tasks/index.txt', 'contacts/index.html', 'contacts/index.txt',
    'notes/index.html', 'notes/index.txt', 'setup/index.html', 'setup/index.txt',
    'settings/index.html', 'settings/index.txt',
    ...['account', 'security', 'sharing', 'collection', 'experimental', 'android'].flatMap(page => [
      `settings/${page}/index.html`, `settings/${page}/index.txt`,
    ]),
    'favicon.ico', 'logo-shield.svg', 'manifest.json',
  ]) {
    assert.equal(isBundledPath(kept), true, kept)
  }
  for (const left of [
    'signup/index.html', 'signup/plan/index.html', 'verify-email/index.html', 'confirm-login-email/index.html',
    'admin/index.html', 'settings/subscription/index.html', 'settings/subscription/index.txt',
    'settings/external-sharing/index.html', 'settings/external-sharing/index.txt',
    'settings/language/index.html', 'settings/language/index.txt',
    'settings/report/index.html', 'settings/report/index.txt',
    'settings/security/unknown/index.html', 'settings/unknown/index.txt', 'tasks/other/index.html',
    'notes/other/index.html', 'notes/other/index.txt', 'setup/other/index.html', 'offline/index.html', 'offline.html', 'oauth/callback/index.html',
    'channel-icons/x.png',
  ]) {
    assert.equal(isBundledPath(left), false, left)
  }
})

test('route code of left-out pages stays out, shared code stays in', () => {
  const chunk = (route) => `_next/static/chunks/app/${route}`
  for (const kept of [
    'layout-1.js', 'error-1.js', '(app)/layout-1.js', '_not-found/page-1.js',
    '(auth)/login/page-1.js', '(app)/calendar/page-1.js', '(app)/tasks/page-1.js',
    '(app)/tasks/error-1.js', '(app)/contacts/page-1.js', '(app)/contacts/error-1.js', '(app)/notes/page-1.js',
    'setup/page-1.js',
    '(app)/settings/layout-1.js', '(app)/settings/page-1.js',
    ...['account', 'security', 'sharing', 'collection', 'experimental', 'android'].map(page => `(app)/settings/${page}/page-1.js`),
  ]) {
    assert.equal(isBundledPath(chunk(kept)), true, kept)
  }
  for (const left of [
    '(app)/settings/language/page-1.js', '(app)/settings/subscription/page-1.js', '(app)/settings/security/unknown/page-1.js',
    '(app)/settings/external-sharing/page-1.js', '(app)/settings/report/page-1.js',
    '(app)/notes/other/page-1.js', '(app)/settings/export/page-1.js',
    '(auth)/signup/page-1.js', '(app)/admin/page-1.js', 'offline/page-1.js',
  ]) {
    assert.equal(isBundledPath(chunk(left)), false, left)
  }
  assert.equal(isBundledPath('_next/static/chunks/123-abc.js'), true)
  assert.equal(isBundledPath('_next/static/css/a.css'), true)
  assert.equal(isBundledPath('_next/static/chunks/123-abc.js.map'), false)
})

// Modules the Android webpack config aliases to android-bundle/hidden-settings.tsx.
const STUBBED_MODULES = [
  'app/(app)/notes/NoteContactLinks',
  'app/(app)/settings/account/birthdays-setting',
  'app/(app)/settings/account/change-login-email',
  'app/(app)/settings/account/language-setting',
  'app/(app)/settings/experimental/browser-experiments',
  'app/(app)/settings/security/delete-account-section',
  'app/components/import/NoteImport',
  'app/lib/outbound-caldav/mount',
  'app/lib/outbound-caldav/settings-entry',
  'app/lib/outbound-caldav/sharing-page',
]

test('the Android webpack resolver replaces browser-only component imports', async (t) => {
  const previous = process.env.SILENTSUITE_ANDROID_BUNDLE
  process.env.SILENTSUITE_ANDROID_BUNDLE = '1'
  t.after(() => {
    if (previous === undefined) delete process.env.SILENTSUITE_ANDROID_BUNDLE
    else process.env.SILENTSUITE_ANDROID_BUNDLE = previous
  })

  const require = createRequire(import.meta.url)
  const webDir = fileURLToPath(new URL('..', import.meta.url))
  const nextWebpack = require('next/dist/compiled/webpack/webpack')
  nextWebpack.init()
  const { webpack } = nextWebpack
  const config = require('../next.config.js')
  const { JsConfigPathsPlugin } = require('next/dist/build/webpack/plugins/jsconfig-paths-plugin')
  const { paths } = require('../tsconfig.json').compilerOptions
  const { resolve } = config.webpack({ context: webDir, resolve: { alias: {} }, plugins: [] }, {
    webpack, config, isServer: false, dev: false,
  })
  const compiler = webpack({
    mode: 'none',
    resolve: {
      ...resolve,
      extensions: ['.tsx'],
      plugins: [new JsConfigPathsPlugin(paths, { baseUrl: webDir, isImplicit: true })],
    },
  })
  const resolver = compiler.resolverFactory.get('normal', { fileSystem: compiler.inputFileSystem })
  const resolveImport = promisify(resolver.resolve.bind(resolver))
  const stub = join(webDir, 'android-bundle', 'hidden-settings.tsx')

  const appearance = 'app/(app)/settings/experimental/appearance-setting'
  assert.equal(await resolveImport({}, webDir, '@/' + appearance, {}), join(webDir, appearance + '.tsx'))

  for (const modulePath of STUBBED_MODULES) {
    const importer = join(webDir, dirname(modulePath))
    for (const request of [`@/${modulePath}`, `./${basename(modulePath)}`]) {
      assert.equal(await resolveImport({}, importer, request, {}), stub, request)
    }
  }
})

test('shared chunk numbers do not depend on the order modules finished loading', async (t) => {
  const require = createRequire(import.meta.url)
  const nextWebpack = require('next/dist/compiled/webpack/webpack')
  nextWebpack.init()
  const { webpack } = nextWebpack
  const Inventory = require('./webpack-inventory.cjs')
  const dir = mkdtempSync(join(tmpdir(), 'android-bundle-chunks-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  // An import cycle: webpack names the shared chunk after the modules it finds at the top of it.
  writeFileSync(join(dir, 'a.js'), "import './b.js'; import './c.js'; console.log('a')")
  writeFileSync(join(dir, 'b.js'), "import './c.js'; console.log('b')")
  writeFileSync(join(dir, 'c.js'), "import './a.js'; console.log('c')")
  writeFileSync(join(dir, 'entry.js'), "import './a.js'")

  async function sharedChunkId(order) {
    const position = (module) => order.indexOf(basename(module.resource, '.js'))
    const compiler = webpack({
      mode: 'none',
      context: dir,
      entry: join(dir, 'entry.js'),
      output: { path: join(dir, 'out') },
      optimization: {
        chunkIds: 'deterministic',
        splitChunks: { cacheGroups: { shared: { test: /[abc]\.js$/, chunks: 'all', enforce: true } } },
      },
      plugins: [
        // Finding a file takes longer the later it is in the order: a module's imports are linked as they are found.
        { apply: ({ hooks }) => hooks.normalModuleFactory.tap('LoadOrder', (factory) => {
          factory.hooks.beforeResolve.tapPromise('LoadOrder', ({ request }) => new Promise((resolve) => {
            setTimeout(resolve, 20 * Math.max(0, order.indexOf(basename(request, '.js'))))
          }))
        }) },
        { apply: ({ hooks }) => hooks.compilation.tap('LoadOrder', (compilation) => {
          compilation.hooks.afterOptimizeChunks.tap('LoadOrder', (chunks) => {
            for (const chunk of chunks) {
              compilation.chunkGraph.getOrderedChunkModulesIterable(chunk, (x, y) => position(x) - position(y))
            }
          })
        }) },
        Inventory,
      ],
    })
    const stats = await promisify(compiler.run.bind(compiler))()
    assert.deepEqual(stats.compilation.errors, [])
    const shared = [...stats.compilation.chunks].filter((chunk) => !chunk.name)
    assert.equal(shared.length, 1)
    return shared[0].id
  }

  const ids = []
  for (const order of ['abc', 'acb', 'bac', 'bca', 'cab', 'cba']) ids.push(await sharedChunkId(order))
  assert.equal(new Set(ids).size, 1, `chunk numbers by load order: ${ids}`)
})

test('every runtime export app code imports from a stubbed module is exported by the stub', () => {
  const webDir = fileURLToPath(new URL('..', import.meta.url))
  const stubSource = readFileSync(join(webDir, 'android-bundle', 'hidden-settings.tsx'), 'utf8')
  const stubbed = new Set([...stubSource.matchAll(/^export\s+(?:async\s+)?(?:function|const|let|class)\s+(\w+)/gm)].map(match => match[1]))
  if (/^export default /m.test(stubSource)) stubbed.add('default')
  const sourceFiles = (dir) => readdirSync(dir, { withFileTypes: true }).flatMap(entry => {
    const path = join(dir, entry.name)
    if (entry.isDirectory()) return entry.name === 'node_modules' || entry.name === '__tests__' ? [] : sourceFiles(path)
    return /\.(?:tsx?|mts|cts)$/.test(entry.name) && !/\.test\.tsx?$/.test(entry.name) ? [path] : []
  })
  const stubbedPaths = new Map(STUBBED_MODULES.map(modulePath => [modulePath, new Set()]))
  const importPattern = /import\s+(type\s+)?([^;'"]*?)\s+from\s+['"]([^'"]+)['"]/g
  // `export { a as b } from 'x'` reads a from x, and `export * from 'x'` reads the whole module, like a namespace import.
  const reExportPattern = /export\s+(type\s+)?(\*(?:\s+as\s+\w+)?|\{[^}]*\})\s+from\s+['"]([^'"]+)['"]/g
  for (const file of sourceFiles(join(webDir, 'app'))) {
    const source = readFileSync(file, 'utf8')
    const namesFor = (specifier) => {
      const target = specifier.startsWith('@/') ? specifier.slice(2)
        : specifier.startsWith('.') ? relative(webDir, resolvePath(dirname(file), specifier)).split('\\').join('/')
          : null
      return stubbedPaths.get(target)
    }
    const addBraced = (names, list) => {
      for (const item of list.split(',')) {
        const name = item.trim()
        if (name && !/^type\s/.test(name)) names.add(name.split(/\s+as\s+/)[0].trim())
      }
    }
    for (const [, typeOnly, clause, specifier] of source.matchAll(importPattern)) {
      if (typeOnly) continue
      const names = namesFor(specifier)
      if (!names) continue
      const braces = clause.match(/\{([^}]*)\}/)
      const defaultImport = clause.replace(/\{[^}]*\}/, '').replace(/,/g, ' ').trim()
      if (defaultImport) names.add(defaultImport.startsWith('*') ? '*' : 'default')
      addBraced(names, braces?.[1] ?? '')
    }
    for (const [, typeOnly, clause, specifier] of source.matchAll(reExportPattern)) {
      if (typeOnly) continue
      const names = namesFor(specifier)
      if (!names) continue
      if (clause.startsWith('*')) names.add('*')
      else addBraced(names, clause.slice(1, -1))
    }
  }
  const missing = []
  for (const [modulePath, names] of stubbedPaths) {
    for (const name of names) if (!stubbed.has(name)) missing.push(`${modulePath}: ${name}`)
  }
  assert.deepEqual(missing, [], 'hidden-settings.tsx must export every runtime name app code imports from a stubbed module')
  const used = [...stubbedPaths.values()].reduce((count, names) => count + names.size, 0)
  assert.ok(used >= STUBBED_MODULES.length, 'the scan should find the imports of the stubbed modules')
})

test('only the named Notes worker entry selects the fixed worker policy', () => {
  const entry = '/_next/static/chunks/note-markdown-probe.123abc.js'
  assert.equal(isBundledPath(entry.slice(1)), true)
  assert.match(entry, NOTES_MARKDOWN_WORKER)
  assert.doesNotMatch('/_next/static/chunks/123-123abc.js', NOTES_MARKDOWN_WORKER)
  assert.doesNotMatch('/_next/static/chunks/app/(app)/notes/page-123abc.js', NOTES_MARKDOWN_WORKER)
  assert.equal(NOTES_MARKDOWN_WORKER_POLICY, "default-src 'none'; script-src 'self'")
})

test('no service worker file is bundled', () => {
  for (const worker of ['sw.js', 'sw-cache-cleanup.js', 'workbox-1a2b.js', 'fallback-xyz.js', 'swe-worker-1.js', 'notification-worker.js']) {
    assert.equal(isBundledPath(worker), false, worker)
  }
})

test('files answer the URL a static host would give them', () => {
  assert.equal(urlPathFor('index.html'), '/')
  assert.equal(urlPathFor('calendar/index.html'), '/calendar/')
  assert.equal(urlPathFor('calendar/index.txt'), '/calendar/index.txt')
  assert.equal(urlPathFor('404.html'), '/404.html')
  assert.equal(urlPathFor('_next/static/css/a.css'), '/_next/static/css/a.css')
})

test('inline scripts are hashed; external and empty ones are not', () => {
  const html = '<script src="/a.js"></script><script>one()</script><script id="x">two()</script><script>one()</script><script async src="/b.js"></script><script></script>'
  const hash = (body) => `'sha256-${createHash('sha256').update(body).digest('base64')}'`
  assert.deepEqual(inlineScriptHashes(html), [hash('one()'), hash('two()')])
})

test('the page policy runs bundled scripts only and reaches the named servers only', () => {
  const policy = contentSecurityPolicy({ scriptHashes: ["'sha256-abc='"], connectSources: ['https://server.example', 'wss://server.example'] })
  const directives = Object.fromEntries(policy.split('; ').map((directive) => [directive.split(' ')[0], directive.split(' ').slice(1)]))
  assert.deepEqual(directives['default-src'], ["'none'"])
  assert.deepEqual(directives['script-src'], ["'self'", "'wasm-unsafe-eval'", "'sha256-abc='"])
  assert.deepEqual(directives['connect-src'], ["'self'", 'data:', 'https://server.example', 'wss://server.example'])
  assert.deepEqual(directives['frame-src'], ["'none'"])
  assert.deepEqual(directives['frame-ancestors'], ["'none'"])
  assert.deepEqual(directives['object-src'], ["'none'"])
  assert.deepEqual(directives['base-uri'], ["'none'"])
  assert.equal(policy.includes("'unsafe-eval'"), false)
})
