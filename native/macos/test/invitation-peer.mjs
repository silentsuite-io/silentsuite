// SPDX-License-Identifier: AGPL-3.0-only
// Separate accounts on the disposable Mac test server. The first sender's fingerprint
// is the independent comparison value for the receiving app.
import assert from 'node:assert/strict'
import { lookup } from 'node:dns/promises'
import { createRequire } from 'node:module'
import { BlockList } from 'node:net'
import { SYNC_A } from '../../../desktop/test/fixtures/origins.mjs'

const { SS_FIXTURE_INBOX_SENDER: username, SS_FIXTURE_INBOX_USER: recipient, SS_FIXTURE_PASSWORD: password } = process.env
assert.match(username, /@example\.test$/)
assert.match(recipient, /@example\.test$/)
assert.ok(password)
const loopback = new BlockList()
loopback.addSubnet('127.0.0.0', 8, 'ipv4')
loopback.addAddress('::1', 'ipv6')
const addresses = await lookup(new URL(SYNC_A).hostname, { all: true })
assert.ok(addresses.length && addresses.every(({ address, family }) => loopback.check(address, 'ipv' + family)))

const require = createRequire(new URL('../../../packages/core/package.json', import.meta.url))
const Etebase = require('etebase')
const peer = await Etebase.Account.signup({ username, email: username }, password, SYNC_A)
const manager = peer.getCollectionManager()
const invites = peer.getInvitationManager()
const { pubkey } = await invites.fetchUserProfile(recipient)
for (const [type, name, role] of [
  ['etebase.vevent', 'Peer calendar', Etebase.CollectionAccessLevel.ReadOnly],
  ['fixture.unsupported', 'Unsupported collection', Etebase.CollectionAccessLevel.ReadWrite],
]) {
  const collection = await manager.create(type, { name, color: '#3b82f6' }, '')
  await manager.upload(collection)
  await invites.invite(collection, recipient, pubkey, role)
}
// An empty fixture calendar sealed for the sender's own test key is unreadable by
// the recipient. The other inbox rows must remain reviewable alongside it.
const unreadable = await manager.create('etebase.vevent', { name: 'Unreadable fixture' }, '')
await manager.upload(unreadable)
await invites.invite(unreadable, recipient, invites.pubkey, Etebase.CollectionAccessLevel.ReadOnly)

// Seed a separate accepted share before the test harness starts counting writes.
const { SS_FIXTURE_MEMBER_OWNER: owner, SS_FIXTURE_MEMBER: member } = process.env
assert.match(owner, /@example\.test$/)
assert.match(member, /@example\.test$/)
const admin = await Etebase.Account.signup({ username: owner, email: owner }, password, SYNC_A)
const reader = await Etebase.Account.signup({ username: member, email: member }, password, SYNC_A)
const calendars = admin.getCollectionManager()
const calendar = await calendars.create('etebase.vevent', { name: 'Member calendar', color: '#3b82f6' }, '')
await calendars.upload(calendar)
const incoming = reader.getInvitationManager()
await admin.getInvitationManager().invite(calendar, member, incoming.pubkey, Etebase.CollectionAccessLevel.ReadOnly)
const { data } = await incoming.listIncoming()
assert.equal(data.length, 1)
await incoming.accept(data[0])

console.log(Etebase.getPrettyFingerprint(invites.pubkey).replace(/\s/g, ''))
