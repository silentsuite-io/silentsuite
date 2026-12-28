// The made-up account of the reference pictures, on the local test server. It holds what the demo
// mode of the native apps shows (native/core/src/fake/samples.rs, change both together), plus notes.
import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'

const require = createRequire(new URL('../../packages/core/package.json', import.meta.url))
const Etebase = require('etebase')

export const USER = 'demo@example.com'
const FRIEND = 'team@example.com'
const ZONE = 'Europe/Berlin'
const TYPES = { calendar: 'etebase.vevent', tasks: 'etebase.vtodo', contacts: 'etebase.vcard', notes: 'etebase.md.note' }
const GREEN = '#10B981', BLUE = '#3B82F6', AMBER = '#F59E0B', VIOLET = '#8B5CF6'

// In the order the apps list them. The web app orders them by their last change on the server, so
// they are filled one after the other. The friend shares the ones that can only be read.
const COLLECTIONS = [
  ['calendar', 'Personal', GREEN], ['calendar', 'Work', BLUE], ['calendar', 'Familie', AMBER],
  ['calendar', 'Team holidays', VIOLET, 'read-only'],
  ['tasks', 'Personal', GREEN], ['tasks', 'Shared', VIOLET, 'read-only'], ['tasks', 'Work', BLUE],
  ['contacts', 'Personal', GREEN], ['contacts', 'Team', VIOLET, 'read-only'],
  ['notes', 'Personal Notes', AMBER], ['notes', 'Work', BLUE],
]

const day = (date, offset = 0) => {
  const at = new Date(`${date}T00:00:00Z`)
  at.setUTCDate(at.getUTCDate() + offset)
  return at.toISOString().slice(0, 10)
}
const compact = text => text.replace(/[-:]/g, '')
const stamp = 'DTSTAMP:20261201T080000Z'

function calendarObject(kind, uid, lines) {
  return ['BEGIN:VCALENDAR', 'VERSION:2.0', 'PRODID:-//SilentSuite//Reference pictures//EN', `BEGIN:${kind}`,
    `UID:${uid}`, stamp, 'CREATED:20261201T080000Z', 'LAST-MODIFIED:20261201T080000Z',
    ...lines.filter(Boolean), `END:${kind}`, 'END:VCALENDAR', ''].join('\r\n')
}

function events(today) {
  const first = `${today.slice(0, 7)}-01`
  // The first day of the month's grid.
  const monday = offset => day(first, offset - (new Date(`${first}T00:00:00Z`).getUTCDay() + 6) % 7)
  const at = (name, offset, time) => `${name};TZID=${ZONE}:${compact(monday(offset))}T${compact(time)}00`
  const timed = (offset, start, end, endOffset = offset) => [at('DTSTART', offset, start), at('DTEND', endOffset, end)]
  const allDay = (offset, days) => [
    `DTSTART;VALUE=DATE:${compact(monday(offset))}`, `DTEND;VALUE=DATE:${compact(monday(offset + days))}`]
  const event = (list, uid, title, when, ...more) => [list, uid, calendarObject('VEVENT', uid, [`SUMMARY:${title}`, ...when, ...more])]
  return [
    event('Work', 'stand-up', 'Stand-up', timed(0, '09:30', '09:45'), 'RRULE:FREQ=WEEKLY;BYDAY=MO,WE,FR'),
    event('Work', 'planning', 'Planning', timed(8, '14:00', '15:30'), 'LOCATION:Room 2', 'RRULE:FREQ=WEEKLY;INTERVAL=2'),
    event('Personal', 'dentist', 'Zahnarzt Müller', timed(10, '11:15', '12:00'), 'LOCATION:Hauptstraße 12'),
    event('Personal', 'lesson', '日本語レッスン', timed(3, '18:00', '19:00'), 'RRULE:FREQ=WEEKLY;COUNT=6'),
    event('Personal', 'train', 'Late train', timed(18, '22:40', '01:10', 19)),
    event('Familie', 'birthday', '🎂 Zoë', allDay(16, 1), 'RRULE:FREQ=YEARLY'),
    event('Familie', 'lisbon', 'Lisbon', allDay(18, 5)),
    event('Team holidays', 'closed', 'Office closed', allDay(25, 2)),
  ]
}

function tasks(today) {
  const on = (name, offset) => `${name};VALUE=DATE:${compact(day(today, offset))}`
  const task = (list, uid, title, ...lines) => {
    const status = lines.some(line => line.startsWith('STATUS:')) ? [] : ['STATUS:NEEDS-ACTION']
    return [list, uid, calendarObject('VTODO', uid, [`SUMMARY:${title}`, ...status, ...lines])]
  }
  return [
    task('Personal', 'tax', 'Tax return', on('DTSTART', -20), on('DUE', -3), 'PRIORITY:2', 'STATUS:IN-PROCESS',
      'PERCENT-COMPLETE:40', 'CATEGORIES:Money,Zuhause', 'DESCRIPTION:The papers are in the blue folder.'),
    task('Work', 'offer', 'Send the offer', `DUE;TZID=${ZONE}:${compact(today)}T160000`, 'PRIORITY:1'),
    task('Work', 'room', 'Prepare the planning', on('DUE', 3), 'PRIORITY:5', 'LOCATION:Room 2'),
    task('Personal', 'passport', 'Pass verlängern', on('DUE', 40), 'PRIORITY:9'),
    task('Personal', 'books', '読書リスト 📚', 'URL:https://example.org/books'),
    task('Personal', 'bread', 'Bake bread', on('DUE', -1), 'STATUS:COMPLETED', 'PERCENT-COMPLETE:100', 'COMPLETED:20261223T100000Z'),
    task('Personal', 'bike', 'Sell the old bike', 'STATUS:CANCELLED'),
    task('Personal', 'plants', 'Water the plants', on('DTSTART', 0), on('DUE', 0), 'RRULE:FREQ=WEEKLY'),
    task('Shared', 'coffee', 'Order coffee', on('DUE', 1)),
    task('Personal', 'other-app', 'From another app', on('DUE', 5)),
  ]
}

function contacts() {
  const photo = readFileSync(new URL('photo.jpg', import.meta.url)).toString('base64')
  const card = (list, uid, name, parts, ...lines) => [list, uid, ['BEGIN:VCARD', 'VERSION:3.0', `UID:${uid}`,
    `FN:${name}`, `N:${parts}`, ...lines, 'REV:20261201T080000Z', 'END:VCARD', ''].join('\r\n')]
  return [
    card('Personal', 'zoe', 'Zoë Müller', 'Müller;Zoë;;;', 'item1.TEL:+49 30 23125 103', 'item1.X-ABLabel:Boat',
      'BDAY;X-APPLE-OMIT-YEAR=1604:1604-02-29'),
    card('Personal', 'taro', '山田 太郎', '山田;太郎;;;', 'EMAIL;TYPE=other:taro@example.org'),
    card('Personal', 'grace', 'Dr. Grace Hopper', 'Hopper;Grace;;Dr.;', 'BDAY;VALUE=text:in winter', 'NOTE:Prefers letters.'),
    card('Personal', 'plumber', 'Beispiel Sanitär GmbH', ';;;;', 'ORG:Beispiel Sanitär GmbH', 'TEL;TYPE=work:+49 30 23125 104'),
    card('Team', 'desk', 'Front Desk', 'Desk;Front;;;', 'TEL;TYPE=main:+49 30 23125 105'),
    card('Personal', 'ada', 'Ada Lovelace', 'Lovelace;Ada;;;', 'ORG:Analytical Engines', 'TITLE:Mathematician',
      'TEL;TYPE=cell:+49 30 23125 101', 'TEL;TYPE=work:+49 30 23125 102',
      'EMAIL;TYPE=home:ada@example.org', 'EMAIL;TYPE=work:lovelace@example.com',
      'ADR;TYPE=home:;;Beispielweg 1;Berlin;;10115;Germany', 'BDAY:1815-12-10', 'CATEGORIES:Friends',
      'X-SILENTSUITE-FAVORITE:1', `PHOTO;ENCODING=b;TYPE=JPEG:${photo}`),
    card('Personal', 'choir', 'Choir', ';;;;', 'X-ADDRESSBOOKSERVER-KIND:group'),
    card('Personal', 'old', 'Old Card', 'Card;Old;;;'),
  ]
}

const TRIP = `# Lisbon in December

Five days, **two of them** by the sea. Ask _Zoë_ about the ~~old~~ new tram pass.

## To pack

- [x] Passport
- [ ] Rain jacket
- [ ] Charger
  - the small one is enough

## Plan

1. Friday: late train, then the hotel
2. Saturday: Alfama on foot
3. Sunday: Sintra

> The best view is from the miradouro behind the church.

| Day | Place | Cost |
| --- | --- | ---: |
| Sat | Castle | 15 € |
| Sun | Palace | 20 € |

---

More at [example.org](https://example.org/lisbon), code for the door: \`4711\`.

\`\`\`
23:58  Berlin
08:12  Lisbon
\`\`\`
`

function notes(now) {
  const note = (list, title, content, hoursAgo) => [list, title, content, now - hoursAgo * 3600000]
  return [
    note('Personal Notes', 'Lisbon in December', TRIP, 2),
    note('Personal Notes', 'Grießnockerl', 'Zwei Eier, 80 g Grieß, 40 g Butter, Muskat.\n\nEine halbe Stunde ruhen lassen, dann 15 Minuten ziehen lassen.\n', 26),
    note('Personal Notes', '読書メモ', '走ることについて語るときに僕の語ること\n\n- 三章まで読んだ\n', 24 * 9),
    note('Personal Notes', 'Empty page', '', 24 * 30),
    note('Work', 'Planning', '## Agenda\n\n- Offer\n- Room 2 or the big one?\n- Holidays: _office closed_ on two days\n', 20),
    note('Work', 'A long title that says what this note is about, so that the list and the title field have to cut it off somewhere',
      'One line only.\n', 24 * 400),
  ]
}

/** Signs up the account with its empty calendars and lists. The returned function fills them. */
export async function createAccount(server, password, now, today) {
  const signUp = username => Etebase.Account.signup({ username, email: username }, password, server)
  const [user, friend] = [await signUp(USER), await signUp(FRIEND)]
  const collections = []
  for (const [kind, name, color, shared] of COLLECTIONS) {
    const manager = (shared ? friend : user).getCollectionManager()
    let collection
    // With no choice made yet, the web app's default is the first by its random ID: make that the first here.
    do collection = await manager.create(TYPES[kind], { name, color, mtime: now }, '')
    while (!(name.startsWith('Personal') ? /^\d/ : /^[A-Za-z]/).test(collection.uid))
    await manager.upload(collection)
    if (shared) {
      const invitations = friend.getInvitationManager()
      const { pubkey } = await invitations.fetchUserProfile(USER)
      await invitations.invite(collection, USER, pubkey, Etebase.CollectionAccessLevel.ReadOnly)
      const received = await user.getInvitationManager().listIncoming()
      await user.getInvitationManager().accept(received.data[0])
    }
    collections.push({ kind, name, manager, collection })
  }

  return async function fill() {
    const content = { calendar: events(today), tasks: tasks(today), contacts: contacts(), notes: notes(now) }
    for (const { kind, name, manager, collection } of collections) {
      const items = manager.getItemManager(collection)
      const made = []
      for (const [list, title, text, changed] of content[kind]) {
        if (list === name) made.push(await items.create({ name: title, mtime: changed ?? now }, text))
      }
      await items.batch(made)
    }
  }
}
