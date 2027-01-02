// The other client in the round trip: the library the web app uses, in a process of its own.
//   signup         creates the account and one calendar
//   add            adds the event on stdin and prints its UID
//   show           prints all events with their metadata
//   edit <uid>     replaces an event with the one on stdin
//   delete <uid>
//   damage <uid>   cuts what the server has stored of an event down to a few bytes
//   share          another user shares a calendar that this one can only read
//   replica <create|advance|invite>   creates a private calendar, changes its epoch, or invites a reader
//   replica review [apply]   creates every reviewable state, optionally with a stale conflict base
//   replica snapshot [replaced] | replica touch <control|event|conflict|queued>   reads or revises one record
//   birthdays <active|retired>   turns the calendar of the web app for birthdays on or off
//   two-factor     turns it on, which ends all other sessions, and prints the recovery codes
//   expire         makes the access tokens of all sessions that can be renewed too old
//   renewals       prints how often a session was renewed at most
// With `tasks`, `contacts` or `notes` before it, `make [name]` creates such a list, and add, show, edit and delete are
// about what is in it.
import { createHmac } from 'node:crypto'
import { lookup } from 'node:dns/promises'
import { readFileSync, truncateSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { BlockList } from 'node:net'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'

const require = createRequire(new URL('../../../packages/core/package.json', import.meta.url))
const Etebase = require('etebase')
const { decode, encode } = require('@msgpack/msgpack')
const CALENDAR = 'etebase.vevent'
const { SS_FIXTURE_USER: user, SS_FIXTURE_PASSWORD: password, SS_FIXTURE_WORK: work } = process.env
const LISTS = {
  generated: [CALENDAR, 'Birthdays'],
  tasks: ['etebase.vtodo', 'Fixture tasks'],
  contacts: ['etebase.vcard', 'Fixture contacts'],
  notes: ['etebase.md.note', 'Fixture notes'],
  preferences: ['silentsuite.preferences', 'Preferences'],
}
const words = process.argv.slice(2)
const [type, listName] = words[0] in LISTS ? LISTS[words.shift()] : [CALENDAR, 'Fixture calendar']
const [command, uid] = words

// Without an address the library would use its own default, a public server.
const server = process.env.SS_FIXTURE_DIRECT ?? process.env.SS_FIXTURE_SERVER
if (!server) throw new Error('SS_FIXTURE_SERVER is not set')
const loopback = new BlockList()
loopback.addSubnet('127.0.0.0', 8, 'ipv4')
loopback.addAddress('::1', 'ipv6')
for (const { address, family } of await lookup(new URL(server).hostname, { all: true })) {
  if (!loopback.check(address, `ipv${family}`)) throw new Error('the server is not on this machine')
}

// The server limits how often one user signs in, so the session is kept between the commands.
const session = path.join(work, `${user}.session`)

async function addList(account, name, content) {
  const manager = account.getCollectionManager()
  const collection = await manager.create(type, { name, color: '#3b82f6' }, content)
  await manager.upload(collection)
  return collection
}

async function signUp(username, name) {
  const account = await Etebase.Account.signup({ username, email: username }, password, server)
  return { account, collection: await addList(account, name, '') }
}

// Web replica v1 keeps the original MessagePack header and ICS bytes inside
// encrypted SDK content. The SDK metadata itself is not part of this format.
function replicaFrame(header, body) {
  const bytes = new Uint8Array(4 + header.length + body.length)
  new DataView(bytes.buffer).setUint32(0, header.length)
  bytes.set(header, 4)
  bytes.set(body, 4 + header.length)
  return bytes
}

async function replica(account, action, argument) {
  const fixtures = new URL('../../../tests/fixtures/external-caldav/', import.meta.url)
  const { collection, records } = JSON.parse(readFileSync(new URL('wire-v1.json', fixtures), 'utf8'))
  const control = records.find(row => row.name === 'control')
  const manager = account.getCollectionManager()
  if (action === 'create' || action === 'review') {
    const event = records.find(row => row.name === 'event')
    const root = await manager.create(collection.type, { name: 'Workshop', color: '#047857' }, '')
    const items = manager.getItemManager(root)
    const marker = await items.create({}, replicaFrame(
      Buffer.from(control.metaHex, 'hex'), Buffer.from(control.body.text)))
    const entry = await items.create({}, replicaFrame(
      Buffer.from(event.metaHex, 'hex'), readFileSync(new URL(event.body.fixture, fixtures))))
    const operations = []
    const names = ['pending', 'disposition-conflict']
    if (action === 'review') names.push('disposition-denied', 'disposition-unsupported')
    for (const name of names) {
      const row = records.find(record => record.name === name)
      const body = { ...JSON.parse(row.body.text), eventUid: entry.uid }
      if (action === 'review' && argument === 'apply' && body.state === 'conflict') {
        // A prior operation and an old provider version must not survive the rebase.
        body.predecessorOpUid = operations[0].uid
        body.baseProviderVersion = '44444444-4444-4444-8444-444444444444'
        body.changes = [
          { field: 'SUMMARY', before: 'Old agenda', after: 'My workshop' },
          // The provider already made this part of the edit.
          { field: 'LOCATION', before: 'Meeting room B', after: 'Meeting room A' },
        ]
      }
      operations.push(await items.create({}, replicaFrame(
        Buffer.from(row.metaHex, 'hex'), Buffer.from(JSON.stringify(body)))))
    }
    await root.setContent(JSON.stringify({ ...JSON.parse(collection.text), controlUid: marker.uid }))
    await manager.upload(root)
    await items.transaction([marker, entry, ...operations])
    return
  }

  const roots = await manager.list(collection.type)
  if (!roots.done || roots.data.length !== 1) throw new Error('Expected one replica')
  const root = roots.data[0]
  if (action === 'snapshot' || action === 'touch') {
    const items = manager.getItemManager(root)
    const page = await items.list({})
    if (!page.done || !page.stoken) throw new Error('Expected one complete fixture page')
    const rows = {}
    let target
    for (const item of page.data) {
      if (item.uid === root.uid) continue
      if (item.isDeleted || !item.etag) throw new Error('Missing fixture item')
      if (item.isMissingContent) await items.downloadContent(item)
      const bytes = Buffer.from(await item.getContent())
      const end = 4 + bytes.readUInt32BE()
      const header = decode(bytes.subarray(4, end))
      const op = header.externalKind === 'operation' && JSON.parse(bytes.subarray(end).toString())
      // Keep binary provider data exact. Operation JSON may be reserialized in another key order.
      rows[item.uid] = op
        ? { etag: item.etag, header, op }
        : { etag: item.etag, content: bytes.toString('hex') }
      if ((op ? op.state : header.externalKind) === argument) target = item
    }
    const expected = action === 'snapshot' && argument === 'replaced' ? 7 : 6
    if (Object.keys(rows).length !== expected) throw new Error(`Expected ${expected} replica records`)
    if (action === 'snapshot') {
      console.log(JSON.stringify({ stoken: page.stoken, rows }))
    } else {
      if (!target) throw new Error('Missing selection')
      // Advance the revision without changing any bytes visible in the review.
      await target.setMeta({ name: 'Concurrent edit' })
      await items.transaction([target])
    }
  } else if (action === 'advance') {
    const items = manager.getItemManager(root)
    const { controlUid } = JSON.parse(await root.getContent(Etebase.OutputFormat.String))
    const marker = await items.fetch(controlUid)
    // Only the control moves to epoch 2. Leave the old event on the server.
    const body = { ...JSON.parse(control.body.text), epoch: 2, lastConfirmedExchange: '2026-03-24T15:00:00Z' }
    await marker.setContent(replicaFrame(encode({ ...control.meta, epoch: 2 }), Buffer.from(JSON.stringify(body))))
    await items.transaction([marker])
  } else if (action === 'invite') {
    const recipient = argument
    const invitations = account.getInvitationManager()
    const { pubkey } = await invitations.fetchUserProfile(recipient)
    await invitations.invite(root, recipient, pubkey, Etebase.CollectionAccessLevel.ReadOnly)
    const sent = await invitations.listOutgoing()
    if (!sent.data.some(row => row.collection === root.uid)) throw new Error('Missing outgoing replica invitation')
  } else {
    throw new Error('Unknown replica action')
  }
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

if (command === 'fixture-code') {
  // Only for the disposable loopback account. No secret in argv, files or diagnostics.
  process.stdout.write(code(readFileSync(0, 'utf8')))
} else if (command === 'signup') {
  const { account } = await signUp(user, 'Fixture calendar')
  writeFileSync(session, await account.save())
} else if (command === 'expire') {
  database(opened => opened.exec(
    "UPDATE token_auth_authtoken SET expiry = datetime('now', '-1 day') WHERE refresh_digest IS NOT NULL"))
} else if (command === 'damage') {
  const { chunkFile } = database(opened => opened.prepare(`
    SELECT chunk.chunkFile FROM django_etebase_collectionitemchunk chunk
    JOIN django_etebase_revisionchunkrelation relation ON relation.chunk_id = chunk.id
    JOIN django_etebase_collectionitemrevision revision ON revision.id = relation.revision_id AND revision.current
    JOIN django_etebase_collectionitem item ON item.id = revision.item_id WHERE item.uid = ?`).get(uid))
  truncateSync(path.join(work, 'sync-a', 'media', chunkFile), 5)
} else if (command === 'renewals') {
  console.log(database(opened => opened.prepare('SELECT max(generation) AS most FROM token_auth_authtoken').get().most))
} else {
  const account = await Etebase.Account.restore(readFileSync(session, 'utf8'))
  if (command === 'fingerprint') {
    console.log(Etebase.getPrettyFingerprint(account.getInvitationManager().pubkey))
  } else if (command === 'share') {
    const { account: friend, collection } = await signUp(`friend-${user}`, 'Shared')
    const invitations = friend.getInvitationManager()
    const { pubkey } = await invitations.fetchUserProfile(user)
    await invitations.invite(collection, user, pubkey, Etebase.CollectionAccessLevel.ReadOnly)
    const received = await account.getInvitationManager().listIncoming()
    await account.getInvitationManager().accept(received.data[0])
  } else if (command === 'replica') {
    await replica(account, uid, words[2])
  } else if (command === 'legacy-link') {
    // The released web SDK stored an authenticated collection inside the root.
    const type = 'silentsuite.note-contact-links'
    const manager = account.getCollectionManager()
    const root = await manager.create(type, {}, '')
    const marker = await manager.create(type, {}, JSON.stringify({ v: 1, rootUid: root.uid }))
    await root.setContent(Uint8Array.from([1, ...manager.cacheSave(marker, { saveContent: true })]))
    await manager.upload(root)
    const items = manager.getItemManager(root)
    const item = await items.create({}, '')
    const endpoint = id => {
      const [collectionUid, itemUid] = id.split('/')
      return { collectionUid, itemUid }
    }
    await item.setContent(JSON.stringify({
      v: 1, rootUid: root.uid, itemUid: item.uid, counter: 100, active: true,
      note: endpoint(uid), contact: endpoint(words[2]),
    }))
    await items.transaction([item])
  } else if (command === 'links') {
    // Independently check the binding with the SDK used by the web client.
    const manager = account.getCollectionManager()
    const roots = await manager.list('silentsuite.note-contact-links')
    if (!roots.done || roots.data.length !== 1) throw new Error('Expected one private root')
    const root = roots.data[0]
    const crypto = account._getCryptoManager()
    const utf8 = text => new TextEncoder().encode(text)
    const fingerprint = Etebase.toBase64(root.encryptedCollection.getCryptoManager(crypto, 1)
      .calculateMac(utf8('silentsuite.collection-key-pin.v1')))
    const key = crypto.deriveSubkey(utf8('silentsuite.note-contact-links.v2'))
    const mac = new Etebase.MinimalCollectionCryptoManager(key, 1)
      .calculateMac(utf8(JSON.stringify([2, root.uid, fingerprint])))
    const marker = await root.getContent(Etebase.OutputFormat.String)
    if (marker !== String.fromCharCode(2) + JSON.stringify({ v: 2, mac: Etebase.toBase64(mac) })) {
      throw new Error('Wrong private root marker')
    }
    const rows = await manager.getItemManager(root).list()
    if (!rows.done || rows.data.length !== 1) throw new Error('Expected one link')
    const item = rows.data[0]
    const row = JSON.parse(await item.getContent(Etebase.OutputFormat.String))
    if (row.v !== 1 || row.rootUid !== root.uid || row.itemUid !== item.uid) throw new Error('Wrong link binding')
    console.log(row.counter, row.active)
  } else if (command === 'birthdays') {
    const marker = JSON.stringify({ type: 'silentsuite.birthdays', v: 1, state: uid })
    const manager = account.getCollectionManager()
    const known = (await manager.list(CALENDAR)).data.find(one => one.getMeta().name === 'Birthdays')
    if (known) {
      await known.setContent(marker)
      await manager.transaction(known)
    } else {
      await addList(account, 'Birthdays', marker)
    }
  } else if (command === 'make') {
    await addList(account, uid ?? listName, '')
  } else if (command === 'two-factor') {
    const { response, signature } = await account.signMfaAction('mfaEnroll')
    const { secret, enrollmentToken } = await post(account, 'enroll', { response, signature })
    const { recoveryCodes } = await post(account, 'confirm', { enrollmentToken, code: code(secret) })
    console.log(recoveryCodes.join('\n'))
  } else {
    const manager = account.getCollectionManager()
    const collections = await manager.list(type)
    const items = manager.getItemManager(collections.data.find(one => one.getMeta().name === listName))
    if (command === 'show') {
      // Large imports span several server pages. Verify the whole list.
      const current = new Map()
      let stoken
      for (;;) {
        const page = await items.list({ stoken })
        for (const item of page.data) current.set(item.uid, item)
        if (page.done) break
        if (!page.stoken || page.stoken === stoken) throw new Error('Item listing did not advance')
        stoken = page.stoken
      }
      const all = [...current.values()].filter(item => !item.isDeleted)
      console.log(JSON.stringify(await Promise.all(all.map(async item => (
        { uid: item.uid, meta: item.getMeta(), content: await item.getContent(Etebase.OutputFormat.String) })))))
    } else {
      // The app does not know the last entry and must keep it.
      const meta = { name: 'fixture', mtime: Date.now(), other: { kept: true } }
      if (command === 'add' && uid === 'attachment') meta.type = 'attachment'
      const item = command === 'add' ? await items.create(meta, readFileSync(0, 'utf8')) : await items.fetch(uid)
      if (command === 'edit') await item.setContent(readFileSync(0, 'utf8'))
      if (command === 'delete') item.delete()
      await items.transaction([item])
      console.log(item.uid)
    }
  }
}
