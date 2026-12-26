// SPDX-License-Identifier: AGPL-3.0-only
// Ends all sessions of apps on the test server, as if the user had signed out everywhere. The other
// client's session is of another kind and stays.
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'

const database = new DatabaseSync(path.join(process.env.SS_FIXTURE_WORK, 'sync-a', 'db.sqlite3'))
database.exec('PRAGMA busy_timeout = 10000')
database.exec('DELETE FROM token_auth_authtoken WHERE refresh_digest IS NOT NULL')
database.close()
