import { test } from 'node:test'
import assert from 'node:assert/strict'
import { iosPath } from '../paths.mjs'

test('ships local pages, Next data and assets only for supported routes', () => {
  for (const file of ['login/index.html', 'calendar/index.txt', 'settings/security/index.html',
    '_next/static/chunks/app/(app)/settings/security/page-abc.js', '_next/static/chunks/app/(app)/layout-abc.js',
    '_next/static/chunks/abc.js', 'logo-shield.svg', '404.html']) assert.ok(iosPath(file), file)
  for (const file of ['signup/index.html', 'signup/pending-payment/index.txt', 'settings/subscription/index.html',
    '_next/static/chunks/app/(auth)/signup/page-abc.js', '_next/static/chunks/app/(app)/settings/subscription/page-abc.js',
    'oauth/google.html', 'offline.html', 'sw.js', '_next/static/test.js.map']) assert.ok(!iosPath(file), file)
})
