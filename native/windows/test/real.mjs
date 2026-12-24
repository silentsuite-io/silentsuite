// SPDX-License-Identifier: AGPL-3.0-only
// Runs real.ps1 against the repo's own sync server, over HTTPS.
//   node real.mjs <folder with the test certificates> <python with the server's packages> <arguments for real.ps1>
// Windows must trust the certificates and know the host names, see native-windows.yml.
import { spawnSync } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import { SYNC_A } from '../../../desktop/test/fixtures/origins.mjs'
import { startFixtures } from '../../../desktop/test/fixtures/start.mjs'

const [ca, python, ...rest] = process.argv.slice(2)
const work = mkdtempSync(path.join(tmpdir(), 'real-'))
// For the server, which reads them when two-factor sign-in is turned on.
process.env.ETEBASE_MFA_ENCRYPTION_KEY = randomBytes(32).toString('base64url')
process.env.ETEBASE_MFA_ENROLLMENT_ENABLED = 'true'
const fixtures = await startFixtures({ work, ca, python })
try {
  const script = fileURLToPath(new URL('real.ps1', import.meta.url))
  const test = spawnSync('pwsh', ['-NoProfile', '-File', script, ...rest], {
    stdio: 'inherit',
    env: {
      ...process.env,
      NODE_EXTRA_CA_CERTS: path.join(ca, 'ca.pem'),
      SS_FIXTURE_SERVER: SYNC_A,
      SS_FIXTURE_USER: 'windows-app@example.test',
      SS_FIXTURE_PASSWORD: randomBytes(16).toString('hex'),
      SS_FIXTURE_WORK: work,
    },
  })
  process.exitCode = test.status ?? 1
} finally {
  await fixtures.stop()
}
