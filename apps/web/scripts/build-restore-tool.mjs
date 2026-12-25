// Builds the offline restore tool (restore-tool/) into one HTML file with everything inlined, so
// that it works from a double click, without a server or a network.
import { existsSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { build } from 'esbuild'

const webRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const PACKAGE_ROOT = /^.*\/node_modules\/(?:@[^/]+\/)?[^/]+(?=\/)/
const SCRIPT_TAG = '<script type="module" src="./main.ts"></script>'

/** The licences of the bundled packages, and of what two of them already carry inside. */
function thirdPartyNotices(inputs) {
  const roots = new Set(inputs.map((input) => PACKAGE_ROOT.exec(path.resolve(webRoot, input))?.[0]).filter(Boolean))
  const notices = [...roots].map((root) => {
    const { name, version, license } = JSON.parse(readFileSync(path.join(root, 'package.json'), 'utf8'))
    const file = readdirSync(root).find((entry) => /^licen[cs]e/i.test(entry))
    const embedded = path.join(webRoot, 'android-bundle/notices', { jszip: 'jszip-pako.txt' }[name] ?? `${name.replace('/', '-')}.txt`)
    return [
      `${name} ${version} (${license})`,
      file && readFileSync(path.join(root, file), 'utf8').trim(),
      existsSync(embedded) && readFileSync(embedded, 'utf8').trim(),
    ].filter(Boolean).join('\n\n')
  })
  return notices.sort().join('\n\n====\n\n')
}

export async function buildRestoreTool() {
  const { outputFiles, metafile } = await build({
    absWorkingDir: webRoot,
    entryPoints: ['restore-tool/main.ts'],
    bundle: true,
    write: false,
    metafile: true,
    minify: true,
    platform: 'browser',
    format: 'iife',
    target: 'es2020',
    legalComments: 'none',
    // Only libsodium's Node branch asks for it, which a browser never takes.
    external: ['path'],
    define: { 'process.env.NODE_ENV': '"production"' },
  })
  const script = outputFiles[0].text
  // Either would end or change the inline script element early.
  if (/<\/script|<!--/i.test(script)) throw new Error('The bundled script cannot be inlined as it is')
  const notices = thirdPartyNotices(Object.keys(metafile.inputs)).replaceAll('--', '- -')
  const page = readFileSync(path.join(webRoot, 'restore-tool/index.html'), 'utf8')
  if (!page.includes(SCRIPT_TAG)) throw new Error('restore-tool/index.html has no script tag to replace')
  return page.replace(SCRIPT_TAG, () => `<script>${script}</script>`)
    .replace('</html>', () => `</html>\n<!--\nSilentSuite is licensed under AGPL-3.0-only. This file also contains:\n\n${notices}\n-->`)
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const html = await buildRestoreTool()
  writeFileSync(path.join(webRoot, 'public/silentsuite-restore.html'), html)
  console.log(`public/silentsuite-restore.html: ${Buffer.byteLength(html).toLocaleString('en')} bytes`)
}
