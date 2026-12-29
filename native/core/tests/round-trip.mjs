// Runs tests/round_trip.rs against the repo's own sync server, over HTTPS.
//   node round-trip.mjs <folder with the test certificates> <python with the server's packages>
// The system must trust the certificates and know the host names, see native-core.yml.
import { spawn } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { once } from 'node:events'
import { existsSync, mkdtempSync, readFileSync } from 'node:fs'
import { createServer, request } from 'node:https'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import { BILLING, HOSTED_SYNC, SYNC_A } from '../../../desktop/test/fixtures/origins.mjs'
import { startFixtures } from '../../../desktop/test/fixtures/start.mjs'

const require = createRequire(new URL('../../../packages/core/package.json', import.meta.url))
const { decode, encode } = require('@msgpack/msgpack')
const [ca, python] = process.argv.slice(2)
const authority = path.join(ca, 'ca.pem')
const work = mkdtempSync(path.join(tmpdir(), 'round-trip-'))
const direct = new URL(SYNC_A)
const proxied = new URL(SYNC_A)
proxied.port = '8448'
const lose = path.join(work, 'lose')

// Stands between the app and the server; the other client has its own connection. While the file `lose` is there, no list of events comes
// through, and no answer to a change either. If it says `request`, the server does not even get the
// change, and with `everything` nothing at all.
const proxy = createServer({
  cert: readFileSync(path.join(ca, 'leaf.pem')), key: readFileSync(path.join(ca, 'leaf.key')),
}, async (incoming, answer) => {
  const drop = () => incoming.socket.destroy()
  try {
    const body = Buffer.concat(await Array.fromAsync(incoming))
    const what = existsSync(lose) && readFileSync(lose, 'utf8')
    const { pathname } = new URL(incoming.url, proxied)
    const isChange = pathname.endsWith('/item/transaction/')
    if (what === 'everything') return drop()
    if (what && (pathname.endsWith('/item/') || (isChange && what === 'request'))) return drop()
    // Mix unreadable rows into the recipient fixture without changing the server's data.
    const mixed = existsSync(path.join(work, 'mixed-inbox'))
    if (mixed && incoming.method === 'DELETE' && pathname.endsWith('/incoming/unreadable/')) {
      answer.writeHead(204).end()
      return
    }
    const passed = request({
      // The server closes a connection that waits, which can cross with the next request.
      agent: false, host: '127.0.0.1', port: direct.port, servername: direct.hostname, ca: readFileSync(authority),
      method: incoming.method, path: incoming.url, headers: incoming.headers,
    })
    passed.end(body)
    const [result] = await once(passed, 'response')
    let content = Buffer.concat(await Array.fromAsync(result))
    if (mixed && pathname.endsWith('/invitation/incoming/') && result.statusCode === 200) {
      const page = decode(content)
      const row = page.data[0]
      if (row) {
        page.data.push(
          { ...row, uid: 'unreadable', signedEncryptionKey: new Uint8Array() },
          { ...row, uid: 'no-key', fromPubkey: new Uint8Array() },
          { ...row, uid: 'duplicate' }, { ...row, uid: 'duplicate' },
        )
      }
      content = encode(page)
    }
    if (what && isChange) return drop()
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
  const test = spawn('cargo', ['test', '--locked', '--test', 'round_trip', '--', '--ignored', '--test-threads=1'], {
    cwd: fileURLToPath(new URL('..', import.meta.url)),
    stdio: 'inherit',
    env: {
      ...process.env,
      NODE_EXTRA_CA_CERTS: authority,
      // On Linux this is how the test certificate is trusted, for this run only.
      ...(process.platform === 'linux' && { SSL_CERT_FILE: authority }),
      SS_FIXTURE_SERVER: proxied.origin,
      SS_FIXTURE_DIRECT: direct.origin,
      SS_FIXTURE_HOSTED: HOSTED_SYNC,
      SS_FIXTURE_BILLING: BILLING,
      SS_FIXTURE_WORK: work,
      SS_FIXTURE_PASSWORD: randomBytes(16).toString('hex'),
    },
  })
  const [status] = await once(test, 'exit')
  process.exitCode = status ?? 1
} finally {
  proxy.close()
  proxy.closeAllConnections()
  await fixtures.stop()
}
