// SPDX-License-Identifier: AGPL-3.0-only
// Runs real.ps1 against the repo's own sync server, over HTTPS.
//   node real.mjs <folder with the test certificates> <python with the server's packages> <arguments for real.ps1>
// Windows must trust the certificates and know the host names, see native-windows.yml.
import { spawn } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { once } from 'node:events'
import { appendFileSync, existsSync, mkdtempSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs'
import { createServer, request } from 'node:https'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { setTimeout } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'

import { SYNC_A } from '../../../desktop/test/fixtures/origins.mjs'
import { startFixtures } from '../../../desktop/test/fixtures/start.mjs'

const require = createRequire(new URL('../../../packages/core/package.json', import.meta.url))
const { decode, encode } = require('@msgpack/msgpack')
const [ca, python, ...rest] = process.argv.slice(2)
const authority = path.join(ca, 'ca.pem')
const work = mkdtempSync(path.join(process.env.RUNNER_TEMP || tmpdir(), 'real-'))
const direct = new URL(SYNC_A)
const proxied = new URL(SYNC_A)
proxied.port = '8448'
const lose = path.join(work, 'lose')
const mixedInbox = path.join(work, 'mixed-inbox')
const lostAcceptance = path.join(work, 'lose-acceptance')

// Stands between the app and the server, as in native/core/tests/round-trip.mjs. While the file
// `lose` is there, the app gets no list of events. With `answers` the server gets a change, but the app
// gets no answer to that or to anything else, with `hold` the answer waits until the file is gone, with
// `changes` the server does not get it, and with `everything` nothing at all comes through. With
// `unreadable` the app gets an answer about a single event, but one that nobody can read.
const proxy = createServer({
  cert: readFileSync(path.join(ca, 'leaf.pem')), key: readFileSync(path.join(ca, 'leaf.key')),
}, async (incoming, answer) => {
  const drop = () => incoming.socket.destroy()
  try {
    const body = Buffer.concat(await Array.fromAsync(incoming))
    const what = existsSync(lose) && readFileSync(lose, 'utf8').trim()
    const { pathname } = new URL(incoming.url, proxied)
    // Serve only the fixture account's first calendar check. No provider is contacted.
    const sample = path.join(work, 'provider-event.ics')
    if (existsSync(sample) && incoming.method === 'POST' && incoming.headers.authorization?.startsWith('Token ')) {
      const sourceId = '00000000-0000-4000-8000-000000000003'
      const json = data => answer.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(data))
      if (pathname === '/api/v1/hosted-caldav/sources') {
        appendFileSync(path.join(work, 'connection-checks'), 'read\n')
        return json({ enabled: true, sources: [{
          sourceId, state: 'active', epoch: 1, revision: 1, label: 'Fixture provider',
          lastSuccess: new Date().toISOString(), stale: false, pending: 2, atCapacity: false,
          rights: ['read'], capabilities: ['read'],
        }] })
      }
      if (pathname === `/api/v1/hosted-caldav/sources/${sourceId}/changes`) {
        return json({ targetRevision: 1, reset: true, stale: false, nextCursor: null, removals: [], upserts: [{
          resourceId: '00000000-0000-4000-8000-000000000001', version: '11111111-1111-4111-8111-111111111111',
          rights: ['read'], ics: readFileSync(sample, 'utf8'),
        }] })
      }
    }
    // The Settings tests stop before requesting any key or codes. Even a
    // regression must never put a live setup response in the test window.
    if (incoming.method === 'POST' && /^\/api\/v1\/authentication\/mfa\/(enroll|confirm|regenerate|disable)\/$/.test(pathname)) {
      writeFileSync(path.join(work, 'unexpected-security-write'), '')
      return answer.writeHead(403).end()
    }
    if (incoming.method === 'GET' && pathname === '/api/v1/authentication/mfa/status/') {
      const failure = path.join(work, 'mfa-failure')
      if (existsSync(failure)) {
        const mode = readFileSync(failure, 'utf8').trim()
        // Only a sync API error identifies an unsupported endpoint. A bare
        // 404 can come from an intermediary and leaves the status unknown.
        if (mode === 'unsupported') {
          return answer.writeHead(404, { 'content-type': 'application/msgpack' }).end(encode({ code: 'not_found' }))
        }
        return answer.writeHead(mode === 'bare-404' ? 404 : 503).end()
      }
    }
    // Record operations without invitation identifiers. Lose only the acknowledgement,
    // leaving the subsequent sync and inbox read intact.
    if (pathname === '/api/v1/invitation/incoming/' && existsSync(path.join(work, 'block-inbox'))) {
      return answer.writeHead(503).end()
    }
    const accepting = incoming.method === 'POST' && /^\/api\/v1\/invitation\/incoming\/[^/]+\/accept\/$/.test(pathname)
    const declining = incoming.method === 'DELETE' && /^\/api\/v1\/invitation\/incoming\/[^/]+\/$/.test(pathname)
    // Only the synthetic invitation is removed here. The real one must still
    // be available for the independent sender to withdraw.
    if (declining && pathname.endsWith('/incoming/unreadable/') && existsSync(mixedInbox)) {
      appendFileSync(path.join(work, 'invitation-answers'), 'decline-unreadable\n')
      unlinkSync(mixedInbox)
      return answer.writeHead(204).end()
    }
    if (accepting || declining) appendFileSync(path.join(work, 'invitation-answers'), accepting ? 'accept\n' : 'decline\n')
    const member = /^\/api\/v1\/collection\/[^/]+\/member\//.test(pathname)
    if (member && incoming.method === 'GET' && existsSync(path.join(work, 'block-members'))) {
      return answer.writeHead(503).end()
    }
    const cancelling = incoming.method === 'DELETE' && pathname.startsWith('/api/v1/invitation/outgoing/')
    if (cancelling || (member && incoming.method !== 'GET')) {
      appendFileSync(path.join(work, 'access-writes'), (cancelling ? 'cancel' : incoming.method) + '\n')
    }
    const isChange = pathname.endsWith('/item/transaction/')
    const isSingle = !isChange && /\/item\/[^/]+\/$/.test(pathname)
    // Keep the worker busy while the editor applies a color and closes.
    if (what === 'hold-sync') {
      writeFileSync(path.join(work, 'sync-held'), '')
      while (existsSync(lose)) await setTimeout(100)
    }
    if (what === 'everything' || (what === 'answers' && !isChange)) return drop()
    if (what === 'unreadable' && isSingle) return answer.writeHead(200).end('?')
    if (what && what !== 'hold' && what !== 'hold-sync' && what !== 'unreadable' && (pathname.endsWith('/item/') || (isChange && what === 'changes'))) return drop()
    const passed = request({
      // The server closes a connection that waits, which can cross with the next request.
      agent: false, host: '127.0.0.1', port: direct.port, servername: direct.hostname, ca: readFileSync(authority),
      method: incoming.method, path: incoming.url, headers: incoming.headers,
    })
    passed.end(body)
    const [result] = await once(passed, 'response')
    let content = Buffer.concat(await Array.fromAsync(result))
    if (pathname === '/api/v1/invitation/incoming/' && result.statusCode === 200 && existsSync(mixedInbox)) {
      const page = decode(content)
      const row = page.data[0]
      if (row) {
        const duplicate = { ...row, uid: 'duplicate', fromUsername: 'duplicate@example.test' }
        page.data.push(
          { ...row, uid: 'unreadable', signedEncryptionKey: new Uint8Array() },
          { ...row, uid: 'no-key', fromUsername: '', fromPubkey: new Uint8Array() },
          duplicate, duplicate,
        )
      }
      content = encode(page)
    }
    if (accepting && result.statusCode === 201 && existsSync(lostAcceptance)) return drop()
    if (member && incoming.method === 'PATCH' && result.statusCode === 204 &&
        existsSync(path.join(work, 'lose-role'))) return drop()
    if (isChange && what === 'answers') return drop()
    while (isChange && what === 'hold' && existsSync(lose)) await setTimeout(100)
    const { 'transfer-encoding': _, ...headers } = result.headers
    answer.writeHead(result.statusCode, { ...headers, 'content-length': content.length }).end(content)
  } catch {
    drop()
  }
})

// For the server, which reads them when two-factor sign-in is turned on.
process.env.ETEBASE_MFA_ENCRYPTION_KEY = randomBytes(32).toString('base64url')
process.env.ETEBASE_MFA_ENROLLMENT_ENABLED = 'true'
const fixtures = await startFixtures({ work, ca, python })
try {
  proxy.listen(proxied.port, '127.0.0.1')
  await once(proxy, 'listening')
  const script = fileURLToPath(new URL('real.ps1', import.meta.url))
  const test = spawn('pwsh', ['-NoProfile', '-File', script, ...rest], {
    stdio: 'inherit',
    env: {
      ...process.env,
      NODE_EXTRA_CA_CERTS: authority,
      SS_FIXTURE_DIRECT: SYNC_A, // For the other client, which loses nothing.
      SS_FIXTURE_SERVER: proxied.origin,
      SS_FIXTURE_USER: 'windows-app@example.test',
      SS_FIXTURE_PASSWORD: randomBytes(16).toString('hex'),
      SS_FIXTURE_WORK: work,
    },
  })
  const [status] = await once(test, 'exit')
  if (existsSync(path.join(work, 'unexpected-security-write'))) throw new Error('Unexpected two-factor settings request')
  process.exitCode = status ?? 1
} finally {
  proxy.close()
  proxy.closeAllConnections()
  await fixtures.stop()
}
