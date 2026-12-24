// SPDX-License-Identifier: AGPL-3.0-only
// Changes the test account's password with the library the web app uses. The server then ends every
// other session of the account.
import { createRequire } from 'node:module'

const require = createRequire(new URL('../../../packages/core/package.json', import.meta.url))
const Etebase = require('etebase')
const { SS_FIXTURE_SERVER: server, SS_FIXTURE_USER: user, SS_FIXTURE_PASSWORD: password } = process.env

const account = await Etebase.Account.login(user, password, server)
await account.changePassword(process.env.SS_FIXTURE_NEW_PASSWORD)
await account.logout()
