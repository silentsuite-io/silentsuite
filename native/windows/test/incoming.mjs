// SPDX-License-Identifier: AGPL-3.0-only
// Independent peers for the Windows loopback sharing tests.
import { lookup } from 'node:dns/promises'
import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { BlockList } from 'node:net'
import { SYNC_A } from '../../../desktop/test/fixtures/origins.mjs'

const { SS_FIXTURE_DIRECT: server, SS_FIXTURE_USER: recipient, SS_FIXTURE_PASSWORD: password } = process.env
const accept = process.argv[2] === 'accept'
const expectedUser = accept ? 'windows-app@example.test' : 'windows-inbox@example.test'
if (server !== SYNC_A || recipient !== expectedUser || !password) throw new Error('Expected the Windows test fixture')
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
if (accept) {
  // The Windows owner cancelled one of two invitations. Verify the remaining
  // sender against that owner's separate fixture client before accepting.
  const peer = await Etebase.Account.login('windows-invited@example.test', password, server)
  const invitations = peer.getInvitationManager()
  const { data } = await invitations.listIncoming()
  const expected = readFileSync(0, 'utf8').replaceAll('\r', '').trim()
  if (data.length !== 1 || data[0].fromUsername !== expectedUser || data[0].accessLevel !== ReadWrite ||
      Etebase.getPrettyFingerprint(data[0].fromPubkey) !== expected) throw new Error('Unexpected invitation')
  await invitations.accept(data[0])
} else if (process.argv[2] === 'prepare') {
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
  throw new Error('Expected prepare, accept or withdraw')
}
