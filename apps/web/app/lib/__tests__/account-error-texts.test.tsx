import { readFileSync } from 'node:fs'
import { renderHook } from '@testing-library/react'
import { NextIntlClientProvider } from 'next-intl'
import type { ReactNode } from 'react'
import { describe, expect, it } from 'vitest'
import { useAccountErrorText } from '@/app/lib/account-error-texts'
import { BillingResponseError } from '@/app/lib/billing-v2'
import { getMessagesForLocale } from '@/i18n/messages'

const text = (locale: 'en' | 'de' | 'it' | 'ru') => renderHook(() => useAccountErrorText(), {
  wrapper: ({ children }: { children: ReactNode }) => (
    <NextIntlClientProvider locale={locale} messages={getMessagesForLocale(locale)}>{children}</NextIntlClientProvider>
  ),
}).result.current
const refusal = (code: string | null, detail: string) =>
  new BillingResponseError(detail, 409, code && `https://api.silentsuite.io/errors/${code}`)

describe('useAccountErrorText', () => {
  it('words the account store errors in the app language and keeps the English ones', () => {
    expect(text('de')('Invalid email or password. Please try again.', 'x')).toBe('E-Mail-Adresse oder Passwort ist falsch. Bitte versuche es erneut.')
    expect(text('en')(new Error('Could not finish signup'), 'x')).toBe('Could not finish signup')
    expect(text('de')('Unable to reach the server. Please check your connection and try again. If your server is on your local network, allow this site to access your local network.', 'x'))
      .toBe('Der Server ist nicht erreichbar. Bitte prüfe deine Verbindung und versuche es erneut. Wenn dein Server in deinem lokalen Netzwerk steht, erlaube dieser Website den Zugriff auf dein lokales Netzwerk.')
  })

  it('still matches every English text the account code raises', () => {
    const source = ['app/stores/use-auth-store.ts', 'app/lib/etebase-auth.ts']
      .map(file => readFileSync(file, 'utf8')).join('\n').replaceAll("\\'", "'")
    const { AccountErrors } = getMessagesForLocale('en') as unknown as { AccountErrors: Record<string, string> }
    expect(Object.values(AccountErrors).filter(value => !source.includes(value))).toEqual([])
  })

  it('goes by the code of a Billing refusal, and keeps the text of a code with several meanings', () => {
    expect(text('de')(refusal('offer-unavailable', 'The annual offer is temporarily unavailable. Retry shortly.'), 'x'))
      .toBe('Das Jahresangebot ist vorübergehend nicht verfügbar. Versuche es gleich noch einmal.')
    expect(text('ru')(refusal('rate-limit-exceeded', 'Rate limit exceeded, retry in 3 minutes'), 'x')).toContain('через 3 минуты')
    expect(text('it')(refusal('rate-limit-exceeded', 'Too many email change attempts. Please try again later.'), 'x')).toBe('Troppi tentativi. Riprova più tardi.')
    expect(text('de')(refusal('flow-finalization-pending', 'This payment is already being confirmed.'), 'x')).toContain('zahle nicht noch einmal')
    // One code, opposite outcomes: "nothing was cancelled" and "contact support".
    for (const code of ['subscription-changed', 'payment-reconciliation-required', 'payment-flow-in-progress', 'invalid-request']) {
      expect(text('de')(refusal(code, 'As sent.'), 'x')).toBe('As sent.')
    }
    expect(text('de')(refusal(null, 'Billing request failed'), 'Ersatz')).toBe('Ersatz')
    expect(text('en')(refusal('offer-unavailable', 'As sent.'), 'x')).toBe('As sent.')
  })

  it('replaces internal and browser wording, and passes on a text that is already translated', () => {
    expect(text('de')(new Error('Billing did not return a valid payment session'), 'Ersatz')).toBe('Ersatz')
    expect(text('de')(new TypeError('Failed to fetch'), 'Ersatz')).toBe('Ersatz')
    expect(text('de')(new Error('Gib deine Daten noch einmal ein.'), 'Ersatz')).toBe('Gib deine Daten noch einmal ein.')
    expect(text('de')(undefined, 'Ersatz')).toBe('Ersatz')
  })
})
