import { expect, it } from 'vitest'
import { androidSettingsReadResults } from '../android-settings-channel'

const collection = androidSettingsReadResults.readSystemSync.shape.collections.element
const legacy = { name: 'Family', readOnly: false, removed: false }

it('accepts legacy collections and preserves optional color and zero counts independently', () => {
  for (const fields of [{}, { color: '#01ABEF' }, { itemCount: 0 }, { color: '#112233', itemCount: 12 }, { uid: 'col_1-A' }]) {
    const row = { ...legacy, ...fields }
    expect(collection.parse(row)).toStrictEqual(row)
  }
})

it.each([{ color: 'red' }, { color: '#12345678' }, { itemCount: -1 }, { itemCount: 1.5 }, { itemCount: 2 ** 31 }, { uid: 'not an id' }])(
  'rejects invalid collection metadata %j', fields => {
    expect(collection.safeParse({ ...legacy, ...fields }).success).toBe(false)
  },
)

it('accepts a one-time guide offer only as an explicit true value', () => {
  const snapshot = { calendar: true, contacts: true, tasks: true, notesEditor: 'native' }
  const schema = androidSettingsReadResults.readPresentation
  expect(schema.parse(snapshot)).toEqual(snapshot)
  expect(schema.parse({ ...snapshot, guideOffer: true }).guideOffer).toBe(true)
  expect(schema.safeParse({ ...snapshot, guideOffer: 'true' }).success).toBe(false)
})

it('accepts a waiting destination only as an explicit true value', () => {
  const snapshot = { calendar: true, contacts: true, tasks: true, notesEditor: 'native' }
  for (const phonePalette of ['ff', 'a'.repeat(67), 'x'.repeat(66), 123]) {
    expect(androidSettingsReadResults.readPresentation.safeParse({ ...snapshot, phonePalette }).success).toBe(false)
  }
  expect(androidSettingsReadResults.readPresentation.safeParse({ ...snapshot, phonePalette: 'abcdef'.repeat(11) }).success).toBe(true)
  expect(androidSettingsReadResults.readPresentation.parse({ ...snapshot, destination: true }).destination).toBe(true)
  expect(androidSettingsReadResults.readPresentation.safeParse({ ...snapshot, destination: '/settings/' }).success).toBe(false)
})

it('accepts waiting Android notes only as an explicit true value', () => {
  const snapshot = { calendar: true, contacts: true, tasks: true, notesEditor: 'native' }
  expect(androidSettingsReadResults.readPresentation.parse({ ...snapshot, unsyncedNotes: true }).unsyncedNotes).toBe(true)
  expect(androidSettingsReadResults.readPresentation.safeParse({ ...snapshot, unsyncedNotes: 1 }).success).toBe(false)
})

it('bounds phone reviews and rejects raw provider details and incomplete progress', () => {
  const id = '1cbdac1d-b7c7-4665-89d7-6aa745cbcdb0'
  const source = { label: 'Work', checked: true }
  const page = { id, free: true, phoneOnly: 0, sources: [source], targets: ['Personal'], more: false }
  const schema = androidSettingsReadResults.reviewGuide
  expect(schema.parse(page)).toEqual(page)
  for (const sources of [[{ ...source, uid: 'raw' }], Array(7).fill(source), [{ ...source, label: 'a'.repeat(81) }]]) {
    expect(schema.safeParse({ ...page, sources }).success).toBe(false)
  }
  const status = androidSettingsReadResults.readGuideStatus
  expect(status.safeParse({ state: 'choice', id, done: 0, total: 3 }).success).toBe(true)
  expect(status.safeParse({ state: 'running', done: -1 }).success).toBe(false)
})

it('accepts HTTPS credits and requires each notice page to make bounded progress', () => {
  const { readCredits, readLicense } = androidSettingsReadResults
  const catalog = (website: string) => ({
    warranty: 'No warranty', components: [{ title: 'Project', website, copyright: 'Authors' }],
  })
  expect(readCredits.safeParse(catalog('https://example.org/')).success).toBe(true)
  for (const url of ['javascript:void(0)', 'file:///notice', 'http://example.org/']) {
    expect(readCredits.safeParse(catalog(url)).success).toBe(false)
  }
  expect(readLicense.safeParse({ text: 'a'.repeat(6000), more: true }).success).toBe(true)
  for (const text of ['', 'a'.repeat(6001)]) {
    expect(readLicense.safeParse({ text, more: true }).success).toBe(false)
  }
})
