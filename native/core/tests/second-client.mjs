// The other client in the round trip: the library the web app uses, in a process of its own.
//   signup         creates the account and one calendar
//   add            adds the event on stdin and prints its UID
//   show           prints all events with their metadata
//   edit <uid>     replaces an event with the one on stdin
//   delete <uid>
//   share          another user shares a calendar that this one can only read
//   two-factor     turns it on, which ends all other sessions, and prints the recovery codes
//   expire         makes the access tokens of all sessions that can be renewed too old
//   renewals       prints how often a session was renewed at most
import { createHmac } from 'node:crypto'
import { readFileSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'

const require = createRequire(new URL('../../../packages/core/package.json', import.meta.url))
const Etebase = require('etebase')
const { decode, encode } = require('@msgpack/msgpack')
const CALENDAR = 'etebase.vevent'
const { SS_FIXTURE_SERVER: server, SS_FIXTURE_USER: user, SS_FIXTURE_PASSWORD: password, SS_FIXTURE_WORK: work } = process.env
const [command, uid] = process.argv.slice(2)
// The server limits how often one user signs in, so the session is kept between the commands.
const session = path.join(work, `${user}.session`)

async function signUp(username, name) {
  const account = await Etebase.Account.signup({ username, email: username }, password, server)
  const manager = account.getCollectionManager()
  const collection = await manager.create(CALENDAR, { name, color: '#3b82f6' }, '')
  await manager.upload(collection)
  return { account, collection }
}

function database(use) {
  const opened = new DatabaseSync(path.join(work, 'sync-a', 'db.sqlite3'))
  try {
    opened.exec('PRAGMA busy_timeout = 10000')
    return use(opened)
  } finally {
    opened.close()
  }
}

async function post(account, action, body) {
  const answer = await fetch(`${server}/api/v1/authentication/mfa/${action}/`, {
    method: 'POST',
    headers: { Authorization: `Token ${account.authToken}`, Accept: 'application/msgpack', 'Content-Type': 'application/msgpack' },
    body: encode(body),
  })
  if (!answer.ok) throw new Error(`${action}: HTTP ${answer.status}`)
  return decode(new Uint8Array(await answer.arrayBuffer()))
}

/** The code an authenticator app shows now. */
function code(secret) {
  const bits = Array.from(secret, char =>
    'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567'.indexOf(char).toString(2).padStart(5, '0')).join('')
  const key = Buffer.from(bits.match(/.{8}/g).map(byte => parseInt(byte, 2)))
  const step = Buffer.alloc(8)
  step.writeBigUInt64BE(BigInt(Math.floor(Date.now() / 30000)))
  const hash = createHmac('sha1', key).update(step).digest()
  const number = hash.readUInt32BE(hash.at(-1) & 15) & 0x7fffffff
  return String(number % 1000000).padStart(6, '0')
}

if (command === 'signup') {
  const { account } = await signUp(user, 'Fixture calendar')
  writeFileSync(session, await account.save())
} else if (command === 'expire') {
  database(opened => opened.exec(
    "UPDATE token_auth_authtoken SET expiry = datetime('now', '-1 day') WHERE refresh_digest IS NOT NULL"))
} else if (command === 'renewals') {
  console.log(database(opened => opened.prepare('SELECT max(generation) AS most FROM token_auth_authtoken').get().most))
} else {
  const account = await Etebase.Account.restore(readFileSync(session, 'utf8'))
  if (command === 'share') {
    const { account: friend, collection } = await signUp(`friend-${user}`, 'Shared')
    const invitations = friend.getInvitationManager()
    const { pubkey } = await invitations.fetchUserProfile(user)
    await invitations.invite(collection, user, pubkey, Etebase.CollectionAccessLevel.ReadOnly)
    const received = await account.getInvitationManager().listIncoming()
    await account.getInvitationManager().accept(received.data[0])
  } else if (command === 'two-factor') {
    const { response, signature } = await account.signMfaAction('mfaEnroll')
    const { secret, enrollmentToken } = await post(account, 'enroll', { response, signature })
    const { recoveryCodes } = await post(account, 'confirm', { enrollmentToken, code: code(secret) })
    console.log(recoveryCodes.join('\n'))
  } else {
    const manager = account.getCollectionManager()
    const collections = await manager.list(CALENDAR)
    const items = manager.getItemManager(collections.data.find(one => one.getMeta().name === 'Fixture calendar'))
    if (command === 'show') {
      const all = (await items.list()).data.filter(item => !item.isDeleted)
      console.log(JSON.stringify(await Promise.all(all.map(async item => (
        { uid: item.uid, meta: item.getMeta(), content: await item.getContent(Etebase.OutputFormat.String) })))))
    } else {
      // The app does not know the last entry and must keep it.
      const meta = { name: 'event', mtime: Date.now(), other: { kept: true } }
      const item = command === 'add' ? await items.create(meta, readFileSync(0, 'utf8')) : await items.fetch(uid)
      if (command === 'edit') await item.setContent(readFileSync(0, 'utf8'))
      if (command === 'delete') item.delete()
      await items.transaction([item])
      console.log(item.uid)
    }
  }
}
