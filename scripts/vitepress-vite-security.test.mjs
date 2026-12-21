import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import test from 'node:test'

// GHSA-p4f5-76q4-ffq7 requires Vite 6.4.6 for the VitePress toolchain.
// Installed-consumer checks live in dependency-compatibility-smoke.test.mjs.
const root = resolve(import.meta.dirname, '..')
const manifest = JSON.parse(readFileSync(resolve(root, 'package.json'), 'utf8'))
const lock = readFileSync(resolve(root, 'pnpm-lock.yaml'), 'utf8')

test('the VitePress Vite override is exactly 6.4.6 in the manifest and the lock', () => {
  assert.equal(manifest.pnpm.overrides['vitepress>vite'], '6.4.6')
  const overrides = /\noverrides:\n((?: {2}.*\n)+)/.exec(lock)?.[1]
  assert.ok(overrides, 'pnpm-lock.yaml has no overrides block')
  assert.deepEqual(overrides.split('\n').filter((line) => line.startsWith('  vitepress>vite:')), ['  vitepress>vite: 6.4.6'])
})

test('the lock resolves the patched Vite 6.4.6 package, snapshot and consumer edge', () => {
  assert.match(lock, /\n {2}vite@6\.4\.6:\n {4}resolution: \{integrity: sha512-[A-Za-z0-9+/]{86}==\}\n/)
  assert.match(lock, /\n {2}vite@6\.4\.6\(.*\):\n/)
  assert.match(lock, /\n {6}vite: 6\.4\.6\(.*\)\n/)
})

test('no locked package, snapshot or edge resolves Vite 6 below 6.4.6', () => {
  assert.doesNotMatch(lock, /vite@6\.(?:[0-3]\.\d+|4\.[0-5])(?![0-9])/)
  assert.doesNotMatch(lock, /\n +vite: '?6\.(?:[0-3]\.\d+|4\.[0-5])(?![0-9])/)
})
