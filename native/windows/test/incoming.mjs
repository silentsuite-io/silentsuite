// SPDX-License-Identifier: AGPL-3.0-only
// A separate sender for the Windows loopback invitation test.
import { lookup } from 'node:dns/promises'
import { createRequire } from 'node:module'
import { BlockList } from 'node:net'
import { SYNC_A } from '../../../desktop/test/fixtures/origins.mjs'

const { SS_FIXTURE_DIRECT: server, SS_FIXTURE_USER: recipient, SS_FIXTURE_PASSWORD: password } = process.env
if (server !== SYNC_A || recipient !== 'windows-inbox@example.test' || !password) throw new Error('Expected the Windows test fixture')
const loopback = new BlockList()
loopback.addSubnet('127.0.0.0', 8, 'ipv4')
loopback.addAddress('::1', 'ipv6')
const addresses = await lookup(new URL(server).hostname, { all: true })
if (!addresses.length || addresses.some(({ address, family }) => !loopback.check(address, `ipv${family}`))) {
  throw new Error('Expected a loopback server')
}

const require = createRequire(new URL('../../../packages/core/package.json', import.meta.url))
const Etebase = require('etebase')
const username = 'windows-inviter@example.test'
const { ReadOnly, ReadWrite } = Etebase.CollectionAccessLevel
if (process.argv[2] === 'prepare') {
  const account = await Etebase.Account.signup({ username, email: username }, password, server)
  const invitations = account.getInvitationManager()
  const collections = account.getCollectionManager()
  const { pubkey } = await invitations.fetchUserProfile(recipient)
  for (const [type, name, access] of [
    ['etebase.vevent', 'Peer calendar', ReadOnly],
    ['etebase.vtodo', 'Peer tasks', ReadWrite],
    ['etebase.vcard', 'Withdrawn contacts', ReadOnly],
    ['etebase.unsupported', 'Unsupported', ReadOnly],
  ]) {
    const list = await collections.create(type, { name, color: '#3b82f6' }, '')
    await collections.upload(list)
    await invitations.invite(list, recipient, pubkey, access)
  }
  console.log(Etebase.getPrettyFingerprint(invitations.pubkey))
} else if (process.argv[2] === 'withdraw') {
  const account = await Etebase.Account.login(username, password, server)
  const invitations = account.getInvitationManager()
  const { data } = await invitations.listOutgoing()
  if (data.length !== 1) throw new Error('Expected just the final invitation')
  await invitations.disinvite(data[0])
} else {
  throw new Error('Expected prepare or withdraw')
}
