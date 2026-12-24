// The other client in the round trip: the library the web app uses, in a process of its own.
//   signup         creates the account and one calendar
//   add            adds the event on stdin and prints its UID
//   edit <uid>     replaces an event with the one on stdin
//   delete <uid>
import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'

const require = createRequire(new URL('../../../packages/core/package.json', import.meta.url))
const Etebase = require('etebase')
const CALENDAR = 'etebase.vevent'
const { SS_FIXTURE_SERVER: server, SS_FIXTURE_USER: user, SS_FIXTURE_PASSWORD: password } = process.env
const [command, uid] = process.argv.slice(2)

if (command === 'signup') {
  const account = await Etebase.Account.signup({ username: user, email: user }, password, server)
  const manager = account.getCollectionManager()
  await manager.upload(await manager.create(CALENDAR, { name: 'Fixture calendar', color: '#3b82f6' }, ''))
  await account.logout()
} else {
  const account = await Etebase.Account.login(user, password, server)
  const manager = account.getCollectionManager()
  const collections = await manager.list(CALENDAR)
  const items = manager.getItemManager(collections.data[0])
  let item
  if (command === 'add') item = await items.create({ name: 'event', mtime: Date.now() }, readFileSync(0, 'utf8'))
  else item = await items.fetch(uid)
  if (command === 'edit') await item.setContent(readFileSync(0, 'utf8'))
  if (command === 'delete') item.delete()
  await items.transaction([item])
  await account.logout()
  console.log(item.uid)
}
