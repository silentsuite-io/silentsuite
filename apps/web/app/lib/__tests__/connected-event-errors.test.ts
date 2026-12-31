import { createTranslator } from 'next-intl'
import { expect, it } from 'vitest'
import en from '@/messages/en.json'
import { connectedEventErrorKey } from '@/app/lib/hosted-events/error-texts'

it('keeps every known connected-calendar error word for word in English and leaves unknown ones alone', () => {
  const t = createTranslator({ locale: 'en', messages: en, namespace: 'ConnectedEventErrors' })
  for (const text of Object.values(en.ConnectedEventErrors)) {
    const key = connectedEventErrorKey(new Error(text))
    expect(key && t(key)).toBe(text)
  }
  expect(connectedEventErrorKey(new Error('constructor'))).toBeNull()
  expect(connectedEventErrorKey('This event is read-only.')).toBeNull()
})
