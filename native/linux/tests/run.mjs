// SPDX-License-Identifier: AGPL-3.0-only
// Runs a command that starts the UI tests, with the repo's own sync server beside it.
//   node run.mjs <folder with the test certificates> <python with the server's packages> <command...>
// The system must know the server's host name, see native-linux.yml.
import { spawn } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { once } from 'node:events'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'

import { SYNC_A } from '../../../desktop/test/fixtures/origins.mjs'
import { startFixtures } from '../../../desktop/test/fixtures/start.mjs'

const [ca, python, command, ...commandArguments] = process.argv.slice(2)
const authority = path.join(ca, 'ca.pem')
const work = mkdtempSync(path.join(tmpdir(), 'linux-app-'))
// For the server, which reads them when two-factor sign-in is turned on.
process.env.ETEBASE_MFA_ENCRYPTION_KEY = randomBytes(32).toString('base64url')
process.env.ETEBASE_MFA_ENROLLMENT_ENABLED = 'true'

const fixtures = await startFixtures({ work, ca, python })
process.once('SIGUSR2', () => fixtures.stop())
try {
  const tests = spawn(command, commandArguments, {
    stdio: 'inherit',
    env: {
      ...process.env,
      // The test certificate is trusted for this run only: by Node here, by the app below.
      NODE_EXTRA_CA_CERTS: authority,
      SSL_CERT_FILE: authority,
      SS_FIXTURE_SERVER: SYNC_A,
      // For the other client. Without an address its library would use a public server.
      SS_FIXTURE_DIRECT: SYNC_A,
      SS_FIXTURE_WORK: work,
      // SIGUSR2 to this process stops the server.
      SS_FIXTURE_RUNNER: String(process.pid),
      SS_FIXTURE_USER: 'linux-app@example.test',
      SS_FIXTURE_PASSWORD: randomBytes(16).toString('hex'),
    },
  })
  const [status] = await once(tests, 'exit')
  process.exitCode = status ?? 1
} finally {
  await fixtures.stop()
}
