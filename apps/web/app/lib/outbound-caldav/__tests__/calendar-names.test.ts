import { expect, it, vi } from 'vitest'
import { checkCalendarColors, normalizeCalendarColor } from '../calendar-colors'
import { calendarName } from '../calendar-names'
import { createOwnerControl, type PairingShare } from '../control'

it('preserves exact XML-safe names and counts Unicode scalars', () => {
  for (const name of ['  R&D <A> "B"  ', '👩‍💻', '📅'.repeat(128)]) expect(calendarName(name)).toBe(name)
  for (const name of [undefined, null, '', '  ', '📅'.repeat(129), 'a\n', 'a\t', 'a\0', 'a\ud800', '\udfff', 'a\ufffe', '\uffff']) {
    expect(calendarName(name)).toBeNull()
  }
})

it('shares only six-digit RGB colors and never substitutes a default', () => {
  expect(normalizeCalendarColor('#0aB3f8')).toBe('#0AB3F8')
  expect(normalizeCalendarColor('#AAbbCCff')).toBe('#AABBCC')
  expect(normalizeCalendarColor('#12345680')).toBe('#123456')
  for (const value of [undefined, null, 123456, '#abc', '#1234567', '#123456fg', 'abcdef', '#abcdeg', '#abcdef\n', ['#abcdef']]) {
    expect(normalizeCalendarColor(value)).toBeNull()
  }
})

it('requires a color slot per source and at least one eligible calendar even for all-null consent', () => {
  expect(() => checkCalendarColors([null, null], [false, true])).not.toThrow()
  expect(() => checkCalendarColors([], [true])).toThrow()
  expect(() => checkCalendarColors([null], [false])).toThrow()
  expect(() => checkCalendarColors(['#112233', null], [false, true])).toThrow()
  expect(() => checkCalendarColors(['#abcdef'], [true])).toThrow()
})

it('checks compact UTF-8 bytes for each create request including the pairing envelope', async () => {
  const send = vi.fn<typeof fetch>(async () => new Response(null, { status: 400 }))
  const owner = createOwnerControl({
    account: { serverUrl: 'https://native.fixture.invalid/', authToken: 'synthetic' },
    signal: new AbortController().signal, assertCurrent: () => undefined,
  }, send)
  const review = {
    requestId: '578d7e44-74ba-4ec3-8772-5ef690f17cde', userCode: 'ABCDE-23456',
    label: 'Desk', accessLevel: 'read_write' as const, kinds: ['events' as const],
    expiresAt: new Date(Date.now() + 300_000).toISOString(),
  }
  const share: PairingShare = {
    mode: 'full', accessLevel: 'read_write', label: '界'.repeat(100), zone: 'A/' + 'b'.repeat(98),
    sources: Array.from({ length: 8 }, (_, i) => ({ kind: 'events', uid: String(i).repeat(128) })),
    calendarNames: Array(8).fill('📅'.repeat(128)), calendarColors: Array(8).fill('#123ABC'),
  }
  const create = [
    () => owner.create(share),
    () => owner.preparePairing(review, share),
    () => owner.calendars.create({
      ...share, durable: true, destination: null,
      sources: share.sources.map(({ uid }) => ({ origin: 'native', uid, epoch: null })),
    }),
  ]
  for (const name of ['📅'.repeat(128), '"\\'.repeat(64)]) {
    share.calendarNames = Array(8).fill(name)
    for (const submit of create) {
      await expect(submit()).rejects.toMatchObject({ status: 400 })
      const body = String(send.mock.calls.at(-1)![1]?.body)
      expect(new TextEncoder().encode(body).length).toBeLessThanOrEqual(8192)
      const parsed = JSON.parse(body)
      expect((parsed.share ?? parsed).calendarNames).toEqual(share.calendarNames)
      expect((parsed.share ?? parsed).calendarColors).toEqual(share.calendarColors)
    }
  }
  send.mockClear()
  share.calendarNames = Array(8).fill('📅'.repeat(256))
  for (const submit of create) await expect(submit()).rejects.toMatchObject({ status: 413 })
  expect(send).not.toHaveBeenCalled()
})
