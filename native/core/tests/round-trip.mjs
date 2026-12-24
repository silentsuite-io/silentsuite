// Runs tests/round_trip.rs against the repo's own sync server, over HTTPS.
//   node round-trip.mjs <folder with the test certificates> <python with the server's packages>
// The system must trust the certificates and know the host names, see native-core.yml.
import { spawnSync } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import { SYNC_A } from '../../../desktop/test/fixtures/origins.mjs'
import { startFixtures } from '../../../desktop/test/fixtures/start.mjs'

const [ca, python] = process.argv.slice(2)
const authority = path.join(ca, 'ca.pem')
const fixtures = await startFixtures({ work: mkdtempSync(path.join(tmpdir(), 'round-trip-')), ca, python })
try {
  const test = spawnSync('cargo', ['test', '--locked', '--test', 'round_trip', '--', '--ignored'], {
    cwd: fileURLToPath(new URL('..', import.meta.url)),
    stdio: 'inherit',
    env: {
      ...process.env,
      NODE_EXTRA_CA_CERTS: authority,
      // On Linux this is how the test certificate is trusted, for this run only.
      ...(process.platform === 'linux' && { SSL_CERT_FILE: authority }),
      SS_FIXTURE_SERVER: SYNC_A,
      SS_FIXTURE_USER: 'round-trip@example.test',
      SS_FIXTURE_PASSWORD: randomBytes(16).toString('hex'),
    },
  })
  process.exitCode = test.status ?? 1
} finally {
  await fixtures.stop()
}
