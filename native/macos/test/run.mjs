// SPDX-License-Identifier: AGPL-3.0-only
// Runs a command that starts the UI tests, with the repo's own sync server beside it.
//   node run.mjs <folder with the test certificates> <python with the server's packages> <command...>
// The system must trust the certificates and know the host names, see native-macos.yml.
import assert from 'node:assert/strict'
import { execFileSync, spawn } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { once } from 'node:events'
import { mkdtempSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import { SYNC_A } from '../../../desktop/test/fixtures/origins.mjs'
import { startFixtures } from '../../../desktop/test/fixtures/start.mjs'

const [ca, python, command, ...commandArguments] = process.argv.slice(2)
const work = mkdtempSync(path.join(tmpdir(), 'macos-app-'))
const settings = {
  SS_FIXTURE_SERVER: SYNC_A,
  // For the other client. Without an address its library would use a public server.
  SS_FIXTURE_DIRECT: SYNC_A,
  SS_FIXTURE_WORK: work,
  SS_FIXTURE_USER: 'macos-app@example.test',
  SS_FIXTURE_PASSWORD: randomBytes(16).toString('hex'),
}

/** The other client: the library the web app uses, in a process of its own. */
function otherClient(argument, input = '') {
  return execFileSync(process.execPath, [fileURLToPath(new URL('../../core/tests/second-client.mjs', import.meta.url)), argument], {
    input,
    encoding: 'utf8',
    env: { ...process.env, ...settings, NODE_EXTRA_CA_CERTS: path.join(ca, 'ca.pem') },
  })
}

function event(title, hour) {
  const day = new Date().toISOString().slice(0, 10).replaceAll('-', '')
  return ['BEGIN:VCALENDAR', 'VERSION:2.0', 'BEGIN:VEVENT', `UID:${title}`, `SUMMARY:${title}`,
    `DTSTART:${day}T${hour}0000Z`, `DTEND:${day}T${hour}3000Z`, 'END:VEVENT', 'END:VCALENDAR', ''].join('\r\n')
}

const requests = () => readFileSync(path.join(work, 'logs', 'sync-a.jsonl'), 'utf8').trim().split('\n').map(line => JSON.parse(line))

const fixtures = await startFixtures({ work, ca, python })
try {
  otherClient('signup')
  otherClient('add', event('First', 10))
  const before = requests().length
  const tests = spawn(command, commandArguments, {
    stdio: 'inherit',
    // xcodebuild hands variables with this prefix to the tests, without the prefix.
    env: { ...process.env, ...Object.fromEntries(Object.entries(settings).map(([name, value]) => [`TEST_RUNNER_${name}`, value])) },
  })
  const watch = setInterval(() => {
    if (!requests().slice(before).some(request => request.method === 'GET' && request.path.includes('/item/'))) return
    clearInterval(watch)
    otherClient('add', event('Second', 12))
    console.log('The app has read the calendar; the other client added an event')
  }, 500)
  const [status] = await once(tests, 'exit')
  clearInterval(watch)
  process.exitCode = status ?? 1
  if (status === 0) {
    const titles = JSON.parse(otherClient('show')).map(({ content }) => /^SUMMARY:(.*)\r$/m.exec(content)?.[1]).sort()
    assert.deepEqual(titles, ['Changed', 'Picnic', 'Third'], 'the changes of the app are not on the server')
  }
} finally {
  await fixtures.stop()
}
