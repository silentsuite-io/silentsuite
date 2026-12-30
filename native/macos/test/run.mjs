// SPDX-License-Identifier: AGPL-3.0-only
// Runs a command that starts the UI tests, with the repo's own sync server beside it.
//   node run.mjs <folder with the test certificates> <python with the server's packages> <command...>
// The system must trust the certificates and know the host names, see native-macos.yml.
import assert from 'node:assert/strict'
import { execFileSync, spawn } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { once } from 'node:events'
import { mkdtempSync, readFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { isDeepStrictEqual } from 'node:util'

import { SYNC_A } from '../../../desktop/test/fixtures/origins.mjs'
import { startFixtures } from '../../../desktop/test/fixtures/start.mjs'

const [ca, python, command, ...commandArguments] = process.argv.slice(2)
const work = mkdtempSync(path.join(tmpdir(), 'macos-app-'))
const settings = {
  SS_FIXTURE_SERVER: SYNC_A,
  // For the other client. Without an address its library would use a public server.
  SS_FIXTURE_DIRECT: SYNC_A,
  SS_FIXTURE_WORK: work,
  SS_FIXTURE_USER: 'macos-app@example.test',
  SS_FIXTURE_WELCOME_USER: 'macos-welcome@example.test',
  SS_FIXTURE_FIRST_NOTE_USER: 'macos-first-note@example.test',
  SS_FIXTURE_TASK_MOVE_USER: 'macos-task-move@example.test',
  SS_FIXTURE_NOTE_LINK_USER: 'macos-note-links@example.test',
  SS_FIXTURE_NOTE_MOVE_USER: 'macos-note-move@example.test',
  SS_FIXTURE_SHARE_USER: 'macos-sharing@example.test',
  SS_FIXTURE_RECIPIENT: 'macos-recipient@example.test',
  SS_FIXTURE_INBOX_USER: 'macos-inbox@example.test',
  SS_FIXTURE_INBOX_SENDER: 'macos-inbox-sender@example.test',
  SS_FIXTURE_MEMBER_OWNER: 'macos-member-owner@example.test',
  SS_FIXTURE_MEMBER: 'macos-member@example.test',
  SS_FIXTURE_BIRTHDAY_USER: 'macos-birthdays@example.test',
  SS_FIXTURE_MOVE_USER: 'macos-move@example.test',
  SS_FIXTURE_ZONE_USER: 'macos-zone@example.test',
  SS_FIXTURE_SPLIT_USER: 'macos-split@example.test',
  SS_FIXTURE_PATTERN_USER: 'macos-pattern@example.test',
  SS_FIXTURE_MANAGE_USER: 'macos-manage@example.test',
  SS_FIXTURE_CLEAR_USER: 'macos-clear@example.test',
  SS_FIXTURE_IMPORT_USER: 'macos-import@example.test',
  SS_FIXTURE_PASSWORD: randomBytes(16).toString('hex'),
}

/** The other client: the library the web app uses, in a process of its own. */
function otherClient(words, input = '', user = settings.SS_FIXTURE_USER) {
  return execFileSync(process.execPath, [fileURLToPath(new URL('../../core/tests/second-client.mjs', import.meta.url)), ...words.split(' ')], {
    input,
    encoding: 'utf8',
    env: { ...process.env, ...settings, SS_FIXTURE_USER: user, NODE_EXTRA_CA_CERTS: path.join(ca, 'ca.pem') },
  })
}

function event(title, hour, date = new Date()) {
  const day = date.toISOString().slice(0, 10).replaceAll('-', '')
  return ['BEGIN:VCALENDAR', 'VERSION:2.0', 'BEGIN:VEVENT', `UID:${title}`, `SUMMARY:${title}`,
    `DTSTART:${day}T${hour}0000Z`, `DTEND:${day}T${hour}3000Z`, 'END:VEVENT', 'END:VCALENDAR', ''].join('\r\n')
}

// What the app does not know has to stay: the notes are only for the search, and the last field is another app's.
const task = title => ['BEGIN:VCALENDAR', 'VERSION:2.0', 'PRODID:-//Other//App//EN', 'BEGIN:VTODO', `UID:${title}`,
  'DTSTAMP:20261201T080000Z', `SUMMARY:${title}`, 'DESCRIPTION:The can is in the shed', 'X-KEPT;X-HOW=well:yes',
  'END:VTODO', 'END:VCALENDAR', ''].join('\r\n')
const contact = (given, family) => ['BEGIN:VCARD', 'VERSION:3.0', `UID:${given}`, `FN:${given} ${family}`,
  `N:${family};${given};;;`, 'TEL;TYPE=WORK:+49 30 23125 102', 'X-KEPT;X-HOW=well:yes', 'END:VCARD', ''].join('\r\n')

/** What the other client finds, by title or name. */
function items(kind, field) {
  const all = JSON.parse(otherClient(`${kind} show`))
  return all.map(({ meta, content }) => {
    const text = content.replaceAll('\r\n ', '')
    return { name: new RegExp(`^${field}:(.*?)\\r?$`, 'm').exec(text)?.[1], text, meta }
  }).sort((a, b) => a.name < b.name ? -1 : 1)
}

const requests = () => readFileSync(path.join(work, 'logs', 'sync-a.jsonl'), 'utf8').trim().split('\n').map(line => JSON.parse(line))

// As in the core round trip, enrolling the fixture's second client ends the app session.
process.env.ETEBASE_MFA_ENCRYPTION_KEY = randomBytes(32).toString('base64url')
process.env.ETEBASE_MFA_ENROLLMENT_ENABLED = 'true'
// The XCUITest runner cannot write into this process's temporary directory.
// Expose only the one-shot test actions, on loopback for this test run.
const prefix = '/' + randomBytes(24).toString('hex') + '/'
const actions = new Map()
const signals = createServer((request, response) => {
  const action = actions.get(request.url)
  if (request.method !== 'POST' || !action) return response.writeHead(404).end()
  actions.delete(request.url)
  const result = action()
  response.writeHead(200).end(result)
})
const fixtures = await startFixtures({ work, ca, python })
delete process.env.ETEBASE_MFA_ENCRYPTION_KEY
delete process.env.ETEBASE_MFA_ENROLLMENT_ENABLED
try {
  const interruptions = [['clear', settings.SS_FIXTURE_CLEAR_USER], ['import', settings.SS_FIXTURE_IMPORT_USER]]
  for (const [, user] of interruptions) {
    otherClient('signup', '', user)
    otherClient('add', event('Review', 10), user)
    otherClient('tasks make', '', user)
  }
  const welcome = (command, input) => otherClient(command, input, settings.SS_FIXTURE_WELCOME_USER)
  welcome('signup')
  welcome('tasks make')
  // Rules from the other client. A non-midnight cutoff catches accidental day-end rewrites.
  const patterns = (command, input) => otherClient(command, input, settings.SS_FIXTURE_PATTERN_USER)
  patterns('signup')
  const today = new Date()
  const birthdays = (command, input) => otherClient(command, input, settings.SS_FIXTURE_BIRTHDAY_USER)
  birthdays('signup')
  birthdays('add', event('Birthday setup', 10, today))
  birthdays('contacts make')
  const birthday = 'BDAY:2000-' + today.toISOString().slice(5, 10)
  birthdays('contacts add', contact('Iris', 'Stone').replace('END:VCARD', birthday + '\r\nEND:VCARD'))
  otherClient('signup', '', settings.SS_FIXTURE_FIRST_NOTE_USER)
  const taskClient = (command, input) => otherClient(command, input, settings.SS_FIXTURE_TASK_MOVE_USER)
  taskClient('signup')
  taskClient('tasks make')
  const customReminder = ['BEGIN:VALARM', 'ACTION:DISPLAY', 'TRIGGER;RELATED=END:-PT37M',
    'DESCRIPTION:Keep this text', 'X-DETAIL:unchanged', 'END:VALARM'].join('\r\n')
  const errandID = taskClient('tasks add', task('Errand').replace('END:VTODO',
    'DUE;TZID=Europe/Berlin:20300516T140537\r\n' + customReminder + '\r\nEND:VTODO')).trim()
  const unchanged = task('Untouched')
  taskClient('tasks add', unchanged)
  taskClient('tasks add', task('Parent'))
  taskClient('tasks add', task('Child').replace('END:VTODO',
    'DTSTART;TZID=Europe/Berlin:20240102T080537\r\nRELATED-TO:Parent\r\nEND:VTODO'))
  const sharing = (command, input) => otherClient(command, input, settings.SS_FIXTURE_SHARE_USER)
  sharing('signup')
  sharing('birthdays active')
  sharing('tasks make')
  sharing('tasks add', task('Share setup'))
  sharing('notes make')
  otherClient('signup', '', settings.SS_FIXTURE_RECIPIENT)
  settings.SS_FIXTURE_RECIPIENT_PRINT = otherClient('fingerprint', '', settings.SS_FIXTURE_RECIPIENT).replace(/\s/g, '')
  const inbox = (command, input) => otherClient(command, input, settings.SS_FIXTURE_INBOX_USER)
  inbox('signup')
  inbox('tasks make')
  inbox('tasks add', task('Inbox setup'))
  settings.SS_FIXTURE_INBOX_PRINT = execFileSync(process.execPath, [
    fileURLToPath(new URL('./invitation-peer.mjs', import.meta.url)),
  ], {
    encoding: 'utf8',
    env: { ...process.env, ...settings, NODE_EXTRA_CA_CERTS: path.join(ca, 'ca.pem') },
  }).trim()
  const linkClient = (command, input) => otherClient(command, input, settings.SS_FIXTURE_NOTE_LINK_USER)
  linkClient('signup')
  linkClient('notes make')
  linkClient('notes add', 'Packing notes')
  linkClient('contacts make')
  linkClient('contacts add', contact('Iris', 'Stone'))
  linkClient('contacts add', contact('Nora', 'Lake'))
  const endpoints = () => ['notes', 'contacts'].map(kind =>
    JSON.parse(linkClient(kind + ' show')).sort((a, b) => a.uid.localeCompare(b.uid)))
  const originalEndpoints = endpoints()
  for (const step of ['linked', 'unlinked']) {
    actions.set(prefix + 'links-' + step, () =>
      isDeepStrictEqual(endpoints(), originalEndpoints) ? 'unchanged' : 'changed')
  }
  const noteClient = (command, input) => otherClient(command, input, settings.SS_FIXTURE_NOTE_MOVE_USER)
  noteClient('signup')
  noteClient('notes make')
  const noteID = noteClient('notes add', 'Before external edit').trim()
  const moveClient = (command, input) => otherClient(command, input, settings.SS_FIXTURE_MOVE_USER)
  moveClient('signup')
  moveClient('add', event('Lunch', 12, today).replace('END:VEVENT', 'LOCATION:Studio\r\nEND:VEVENT'))
  const zoneClient = (command, input) => otherClient(command, input, settings.SS_FIXTURE_ZONE_USER)
  zoneClient('signup')
  const zoneDay = today.toISOString().slice(0, 10).replaceAll('-', '')
  const wallTimes = (title, hour, zone) => event(title, hour, today)
    .replace(/^(DTSTART|DTEND):(\d{8}T\d{6})Z$/gm, '$1' + (zone ? ';TZID=' + zone : '') + ':$2')
  zoneClient('add', wallTimes('Anchored', 12, 'Europe/Berlin'))
  zoneClient('add', wallTimes('Floating clock', 14, null))
  zoneClient('add', wallTimes('Studio', 15, 'Custom/Studio'))
  // Keep the five occurrences in the same week, including across month boundaries.
  const split = (command, input) => otherClient(command, input, settings.SS_FIXTURE_SPLIT_USER)
  split('signup')
  const monday = new Date(today)
  monday.setUTCDate(today.getUTCDate() - (today.getUTCDay() + 6) % 7)
  const slot = offset => new Date(monday.getTime() + offset * 86400000).toISOString().slice(0, 10).replaceAll('-', '')
  const daily = (title, hour) => event(title, hour, monday).replace('END:VEVENT', 'RRULE:FREQ=DAILY;COUNT=5\r\nEND:VEVENT')
  split('add', daily('Earlier', 10))
  split('add', daily('Workshop', 12).replace('END:VCALENDAR', [
    'BEGIN:VEVENT', 'UID:Workshop', 'RECURRENCE-ID:' + slot(3) + 'T120000Z',
    'DTSTART:' + slot(3) + 'T130000Z', 'DTEND:' + slot(3) + 'T133000Z', 'SUMMARY:Rescheduled',
    'END:VEVENT', 'END:VCALENDAR',
  ].join('\r\n')))
  const day = ['SU', 'MO', 'TU', 'WE', 'TH', 'FR', 'SA'][today.getUTCDay()]
  const limit = new Date(today.getTime() + 365 * 86400000).toISOString().slice(0, 10).replaceAll('-', '') + 'T164732Z'
  const monthly = 'FREQ=MONTHLY;BYMONTHDAY=' + today.getUTCDate()
  const weekly = 'FREQ=WEEKLY;WKST=SU;BYDAY=' + day
  const original = monthly + ';INTERVAL=2;UNTIL=' + limit
  const addPattern = (title, hour, rule) => patterns('add',
    event(title, hour, today).replace('END:VEVENT', 'RRULE:' + rule + '\r\nEND:VEVENT'))
  addPattern('Rename', 10, original)
  addPattern('Spacing', 11, original)
  addPattern('Ending', 12, weekly + ';INTERVAL=2;COUNT=1200')
  addPattern('Instance', 13, original)
  // Keep the destructive tests separate from the import and editing round trips.
  const management = (command, input) => otherClient(command, input, settings.SS_FIXTURE_MANAGE_USER)
  const kept = event('Keep', 10)
  management('signup')
  management('add', kept)
  management('birthdays active')
  management('tasks make')
  for (let i = 0; i < 20; i++) management('tasks add', task('Clear ' + i))
  otherClient('signup')
  const imported = ['BEGIN:VALARM', 'ACTION:DISPLAY', 'TRIGGER;RELATED=END:-PT5M',
    'DESCRIPTION:Keep original', 'X-KEPT:yes', 'END:VALARM'].join('\r\n')
  otherClient('add', event('First', 10).replace('END:VEVENT',
    'CATEGORIES:Money,Quarterly\r\n' + imported + '\r\nEND:VEVENT'))
  const before = requests().length
  const invites = () => String(requests().slice(before).filter(request =>
    request.method === 'POST' && request.path.endsWith('/invitation/outgoing/')).length)
  for (const step of ['cancelled', 'verified', 'sent', 'multiple', 'refreshed']) {
    actions.set(prefix + 'sharing-' + step, invites)
  }
  let connectionsStart
  actions.set(prefix + 'connections-start', () => { connectionsStart = requests().length })
  actions.set(prefix + 'connections-read', () => String(requests().slice(connectionsStart).filter(request =>
    request.authenticated && request.method === 'POST' && request.path === '/api/v1/hosted-caldav/sources').length))
  let securityStart
  actions.set(prefix + 'security-start', () => { securityStart = requests().length })
  for (const step of ['loaded', 'cancelled', 'refreshed']) {
    actions.set(prefix + 'security-' + step, () => {
      const mfa = requests().slice(securityStart).filter(request =>
        request.path.includes('/authentication/mfa/') || request.path.endsWith('/authentication/login_challenge/'))
      const reads = mfa.filter(request => request.authenticated && request.method === 'GET' &&
        request.path.endsWith('/authentication/mfa/status/'))
      return [reads.length, mfa.length - reads.length].join(',')
    })
  }
  const membership = () => {
    const changes = requests().slice(before).filter(request => request.path.includes('/member/'))
    return ['PATCH', 'DELETE'].map(method => changes.filter(request => request.method === method).length).join(',')
  }
  for (const step of ['editor', 'back', 'admin', 'keep', 'removed', 'refreshed']) {
    actions.set(prefix + 'members-' + step, membership)
  }
  for (const step of ['back', 'left', 'refreshed']) {
    actions.set(prefix + 'leave-' + step, () => String(requests().slice(before).filter(request =>
      request.method === 'POST' && request.path.endsWith('/member/leave/')).length))
  }
  for (const step of ['cancel', 'refreshed']) {
    actions.set(prefix + 'outgoing-' + step, () => String(requests().slice(before).filter(request =>
      request.method === 'DELETE' && request.path.includes('/invitation/outgoing/')).length))
  }
  const answers = () => {
    const incoming = requests().slice(before).filter(request => request.path.includes('/invitation/incoming/'))
    const accepts = incoming.filter(request => request.method === 'POST' && request.path.endsWith('/accept/'))
    const declines = incoming.filter(request => request.method === 'DELETE')
    return [accepts.length, declines.length].join(',')
  }
  for (const step of ['cancelled', 'declined', 'accepted', 'refreshed', 'kept', 'removed', 'checked']) {
    actions.set(prefix + 'inbox-' + step, answers)
  }
  actions.set(prefix + 'note-open', () => { noteClient('notes edit ' + noteID, 'Changed by another client') })
  actions.set(prefix + 'link-task', () => {
    taskClient('tasks add', task('Follow up').replace('END:VTODO', 'RELATED-TO:Errand\r\nEND:VTODO'))
  })
  actions.set(prefix + 'task-renamed', () => {
    const tasks = JSON.parse(taskClient('tasks show'))
    return String(tasks.length === 4 && tasks.some(item => item.uid === errandID &&
      /^UID:Errand\r$/m.test(item.content) && /^SUMMARY:Post office\r$/m.test(item.content)))
  })
  actions.set(prefix + 'task-moved', () => String(JSON.parse(taskClient('tasks show')).length))
  actions.set(prefix + 'note-moved', () => String(JSON.parse(noteClient('notes show')).length))
  actions.set(prefix + 'review-open', () => { management('tasks add', task('Arrived during review')) })
  for (const [action, user] of interruptions) {
    actions.set(prefix + 'end-' + action, () => { otherClient('two-factor', '', user) })
  }
  signals.listen(0, '127.0.0.1')
  await once(signals, 'listening')
  settings.SS_FIXTURE_SIGNAL = 'http://127.0.0.1:' + signals.address().port + prefix
  const tests = spawn(command, commandArguments, {
    stdio: 'inherit',
    // xcodebuild hands variables with this prefix to the tests, without the prefix.
    env: { ...process.env, ...Object.fromEntries(Object.entries(settings).map(([name, value]) => [`TEST_RUNNER_${name}`, value])) },
  })
  const foreignAlarm = ['BEGIN:VALARM', 'ACTION:DISPLAY', 'TRIGGER;RELATED=START:-PT5M',
    'DESCRIPTION:Before the start', 'END:VALARM'].join('\r\n')
  const watch = setInterval(() => {
    if (!requests().slice(before).some(request => request.method === 'GET' && request.path.includes('/item/'))) return
    clearInterval(watch)
    // The app knows of none of this when it signs in.
    otherClient('tasks make')
    otherClient('tasks add', task('Water the plants').replace('END:VTODO', [
      'DTSTART;TZID=Europe/Berlin:20300515T080533', 'DUE;TZID=Europe/Berlin:20300516T160517',
      foreignAlarm, 'END:VTODO'].join('\r\n')))
    otherClient('tasks add', task('Pay the rent').replace('END:VTODO',
      'DUE:20300501T100000Z\r\nRRULE:FREQ=MONTHLY;COUNT=4\r\nEND:VTODO'))
    otherClient('contacts make')
    otherClient('contacts add', contact('Ada', 'Lovelace'))
    otherClient('contacts add', contact('Mary', 'Somerville'))
    otherClient('add', event('Second', 12))
    console.log('The app has read the calendar; the other client added an event')
  }, 500)
  const [status] = await once(tests, 'exit')
  clearInterval(watch)
  process.exitCode = status ?? 1
  if (status === 0) {
    assert.equal(JSON.parse(otherClient('tasks show', '', settings.SS_FIXTURE_CLEAR_USER)).length, 1)
    assert.equal(JSON.parse(otherClient('tasks show', '', settings.SS_FIXTURE_IMPORT_USER)).length, 20)
    assert.deepEqual(JSON.parse(management('tasks show')), [], 'the task list must survive empty')
    assert.deepEqual(JSON.parse(management('show')).map(item => item.content), [kept])
    const brought = JSON.parse(welcome('tasks show'))
    const expected = ['Family picnic', ...Array.from({ length: 60 }, (_, i) => 'Welcome task ' + (i + 1))]
    assert.deepEqual(brought.map(({ content }) => content.match(/^SUMMARY:(.*)$/m)?.[1]).sort(), expected.sort())
    const movedTasks = JSON.parse(taskClient('tasks show'))
    assert.equal(movedTasks.length, 5)
    assert.ok(movedTasks.some(item => /^RELATED-TO:Errand\r$/m.test(item.content)))
    assert.equal(movedTasks.filter(item => item.content === unchanged).length, 1, 'a move alone must preserve every byte')
    assert.equal(movedTasks.filter(item => /^UID:Errand\r$/m.test(item.content)).length, 1)
    const errand = movedTasks.find(item => /^UID:Errand\r$/m.test(item.content))
    assert.ok(errand)
    assert.match(errand.content, /^SUMMARY:Buy stamps\r$/m)
    assert.match(errand.content, /^DUE;TZID=Europe\/Berlin:20300516T140537\r$/m)
    assert.ok(errand.content.includes(customReminder), 'a rename and move preserve the custom reminder')
    assert.match(errand.content, /^DESCRIPTION:The can is in the shed\r$/m)
    assert.match(errand.content, /^X-KEPT;X-HOW=well:yes\r$/m)
    assert.ok(movedTasks.some(item => /^RELATED-TO:Parent\r$/m.test(item.content)))
    const child = movedTasks.find(item => /^UID:Child\r$/m.test(item.content))
    assert.ok(child)
    assert.match(child.content, /^DTSTART;TZID=Europe\/Berlin:20240102T080537\r$/m)
    assert.match(child.content, /^DUE;TZID=Europe\/Berlin:\d{8}T173000\r$/m)
    assert.doesNotMatch(child.content, /BEGIN:VALARM/)
    const returned = JSON.parse(noteClient('notes show'))
    assert.equal(returned.length, 1)
    assert.equal(returned[0].content, 'Keep this itinerary')
    assert.equal(returned[0].meta.name, 'Packing list')
    assert.equal(returned[0].meta.other.kept, true)
    assert.deepEqual(JSON.parse(moveClient('show')), [], 'moving must remove the source after saving the copy')
    const zoned = JSON.parse(zoneClient('show')).map(({ content }) => content.replaceAll('\r\n ', ''))
    assert.equal(zoned.length, 4)
    const times = title => zoned.find(text => text.includes('SUMMARY:' + title + '\r\n'))?.match(/^DT(?:START|END).*$/gm)
    assert.deepEqual(times('Anchored'), [
      'DTSTART;TZID=America/New_York:' + zoneDay + 'T120000', 'DTEND;TZID=America/New_York:' + zoneDay + 'T123000',
    ])
    assert.deepEqual(times('Local clock'), ['DTSTART:' + zoneDay + 'T140000', 'DTEND:' + zoneDay + 'T143000'])
    assert.deepEqual(times('Studio visit'), [
      'DTSTART;TZID=Custom/Studio:' + zoneDay + 'T150000', 'DTEND;TZID=Custom/Studio:' + zoneDay + 'T153000',
    ])
    assert.match(times('New zone')[0], /^DTSTART;TZID=Africa\/Abidjan:\d{8}T\d{6}$/)
    assert.match(times('New zone')[1], /^DTEND;TZID=Africa\/Abidjan:\d{8}T\d{6}$/)
    const halves = JSON.parse(split('show')).map(({ content }) => content.replaceAll('\r\n ', ''))
    assert.equal(halves.length, 3)
    const verifyHalf = (title, start, limit) => {
      const file = halves.find(text => text.includes('SUMMARY:' + title + '\r\n'))
      assert.deepEqual(file?.match(/^DTSTART:.*$/gm), ['DTSTART:' + start])
      assert.deepEqual(file.match(/^RRULE:.*$/gm), ['RRULE:FREQ=DAILY;' + limit])
      assert.doesNotMatch(file, /RECURRENCE-ID|Rescheduled/)
      return file.match(/^UID:(.*)$/m)[1]
    }
    assert.equal(verifyHalf('Earlier', slot(0) + 'T100000Z', 'UNTIL=' + slot(1) + 'T095959Z'), 'Earlier')
    assert.notEqual(verifyHalf('Later', slot(1) + 'T100000Z', 'COUNT=4'), 'Earlier')
    assert.equal(verifyHalf('Workshop', slot(0) + 'T120000Z', 'UNTIL=' + slot(1) + 'T115959Z'), 'Workshop')
    const series = JSON.parse(patterns('show')).map(({ content }) => content.replaceAll('\r\n ', ''))
    assert.equal(series.length, 5)
    function checkRule(title, rule) {
      const match = series.find(text => text.includes('SUMMARY:' + title + '\r\n'))
      assert.deepEqual(match?.match(/^RRULE:.*$/gm), ['RRULE:' + rule], title)
      return match
    }
    checkRule('Renamed series', original)
    checkRule('Spacing', monthly + ';UNTIL=' + limit + ';INTERVAL=3')
    checkRule('Ending', weekly + ';INTERVAL=2;COUNT=4')
    // Editing one date excludes it from the original series and creates a standalone event.
    assert.match(checkRule('Instance', original), /^EXDATE[;:]/m)
    assert.doesNotMatch(series.find(text => text.includes('SUMMARY:One date\r\n')), /^RRULE:/m)

    const events = JSON.parse(otherClient('show'))
    const titles = events.map(({ content }) => /^SUMMARY:(.*)\r$/m.exec(content)?.[1]).sort()
    assert.deepEqual(titles, ['Changed', 'Picnic', 'Third'], 'the changes of the app are not on the server')
    const categories = title => events.find(({ content }) => content.includes('SUMMARY:' + title + '\r\n'))
      .content.match(/^CATEGORIES:.*$/gm)
    assert.deepEqual(categories('Changed'), ['CATEGORIES:Money,Quarterly'], 'a rename preserves label order and case')
    assert.deepEqual(categories('Third'), ['CATEGORIES:money'])
    assert.ok(events.every(({ content }) => !/fef08a/i.test(content)), 'label colors must stay on the device')

    const alarms = title => events.find(({ content }) => content.includes('SUMMARY:' + title + '\r\n'))
      .content.match(/^TRIGGER[;:].*$/gm) ?? []
    assert.deepEqual(alarms('Changed'), ['TRIGGER;RELATED=END:-PT5M'], 'a rename must not add a default alarm')
    assert.ok(events.some(({ content }) => content.includes('SUMMARY:Changed\r\n') && content.includes(imported)),
      'a rename preserves the entire imported alarm')
    assert.deepEqual(alarms('Third'), ['TRIGGER:-PT45M', 'TRIGGER:-PT30M'], 'the edited reminders survive in order')
    assert.deepEqual(alarms('Picnic'), ['TRIGGER;X-SILENTSUITE-LOCAL=TRUE:PT9H'], 'the queued all-day event has one alarm at 09:00')

    const tasks = items('tasks', 'SUMMARY')
    const batch = Array.from({ length: 20 }, (_, i) => 'Zz batch ' + i).sort()
    assert.deepEqual(tasks.map(one => one.name), ['Buy soil', 'Mow the lawn', 'Water the trees', 'Zinnia care', 'Zinnia copy', ...batch])
    // Update keeps the imported UID, while Add copies assigns a fresh one.
    assert.equal(/^UID:mac-file-test\r$/m.test(tasks[3].text), true)
    assert.equal(/^UID:mac-file-test\r$/m.test(tasks[4].text), false)
    for (const { text } of tasks.slice(3, 5)) {
      assert.equal(/^UID:.+\r$/m.test(text), true)
      assert.equal(/^X-PRESERVED:yes\r$/m.test(text), true)
    }
    assert.match(tasks[0].text, /^STATUS:COMPLETED\r$/m)
    assert.match(tasks[0].text, /^DUE(?:;TZID=[^:\r\n]+)?:\d{8}T184500Z?\r$/m)
    assert.deepEqual(tasks[0].text.match(/^TRIGGER[;:].*$/gm), ['TRIGGER;RELATED=END:-PT15M'])
    assert.match(tasks[2].text, /^DTSTART;TZID=Europe\/Berlin:20300515T080533\r$/m)
    assert.match(tasks[2].text, /^DUE;TZID=Europe\/Berlin:20300516T160517\r$/m)
    assert.ok(tasks[2].text.includes(foreignAlarm), 'the offline rename keeps the start alarm')
    const contacts = items('contacts', 'FN')
    assert.deepEqual(contacts.map(one => one.name), ['Augusta Lovelace'])
    // These two came from the other client.
    for (const { text, meta } of [tasks[2], contacts[0]]) {
      assert.match(text, /^X-KEPT;X-HOW=well:yes\r$/m)
      assert.deepEqual(meta.other, { kept: true })
    }
    assert.match(tasks[2].text, /^DESCRIPTION:The can is in the shed\r$/m)
    assert.match(contacts[0].text, /23125 102\r$/m)
  }
} finally {
  signals.close()
  await fixtures.stop()
}
