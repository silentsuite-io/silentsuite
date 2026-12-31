import { useCallback } from 'react'
import { useLocale, useTranslations } from 'next-intl'
import { getMessagesForLocale } from '@/i18n/messages'
import { BillingResponseError } from '@/app/lib/billing-v2'

const english = getMessagesForLocale('en') as unknown as Record<'AccountErrors' | 'BillingRefusals', Record<string, string>>
/** The account store raises these in English, which its callers and tests match on. */
const ACCOUNT_KEYS = new Map(Object.entries(english.AccountErrors).map(([key, text]) => [text, key]))
const LOCAL_NETWORK = ` ${english.AccountErrors.localNetwork}`
/** Checks of Billing's replies and of our own calls: internal wording, never written for a reader. */
const INTERNAL = /^(?:Billing (?:did not|returned|return URL|request) |Billing request failed|Crypto checkout |Invalid |Annual signup |A validated annual |The annual payment |Hosted signup |No hosted annual |No pending |No completed signup |Could not establish billing |Upfront Premium )/

/**
 * Words an account, sign-up or payment error in the app language where it is shown.
 * English keeps the original text. Billing's refusals go by their problem code. A code that
 * stands for several different reasons is not in BillingRefusals, so its own text is kept.
 */
export function useAccountErrorText() {
  const account = useTranslations('AccountErrors')
  const billing = useTranslations('BillingRefusals')
  const locale = useLocale()
  return useCallback((error: unknown, fallback: string): string => {
    const message = error instanceof Error ? error.message : typeof error === 'string' ? error : fallback
    if (locale === 'en') return message
    if (error instanceof BillingResponseError) {
      const code = error.billingProblemType?.split('/').pop()
      if (!code) return fallback
      if (!Object.hasOwn(english.BillingRefusals, code)) return message
      return billing(code as 'account-exists', { minutes: Number(/(\d+) minutes?\b/.exec(message)?.[1] ?? 0) })
    }
    const hinted = message.endsWith(LOCAL_NETWORK)
    const key = ACCOUNT_KEYS.get(hinted ? message.slice(0, -LOCAL_NETWORK.length) : message)
    if (key) return `${account(key as 'exists')}${hinted ? ` ${account('localNetwork')}` : ''}`
    // A failed request carries the browser's own English.
    return error instanceof TypeError || INTERNAL.test(message) ? fallback : message
  }, [account, billing, locale])
}
