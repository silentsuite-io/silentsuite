import { expect, it, vi } from 'vitest'
import { requestSignupEmailOwnership, type BillingV2Fetch } from '../billing-v2'
import { signupLabelFrom } from '../signup-label'

it.each([
  ['?from=google', 'google'],
  ['?from=google&utm_source=twitter', 'x'],
  ['?ref=selfh.st', 'selfhst'],
  ['?from=brave&article=silentsuite-vs-etesync', 'brave:silentsuite-vs-etesync'],
  ['?article=silentsuite-vs-etesync', 'unknown:silentsuite-vs-etesync'],
  ['?utm_source=x&utm_source=reddit', 'unknown'],
  ['?from=google&article=user-123', 'google'],
  ['?from=google:uid12&gclid=123', 'unknown'],
  ['?utm_source=abc%40example.org&from=reddit', 'unknown'],
  ['?from=https://github.com/x?id=23', 'unknown'],
])('allows only known sources and articles in %s', (search, label) => {
  expect(signupLabelFrom(search)).toBe(label)
})

it('only adds an approved label to a hosted verification request', async () => {
  const fetcher = vi.fn<BillingV2Fetch>(async () => new Response('{}', { status: 202 }))
  const params = { fetcher, billingApiUrl: 'https://billing.example.test', email: 'test@example.test', requestId: 'request' }
  for (const signupSource of ['github', 'unknown', 'github:someone', 'github:silentsuite-vs-etesync:123']) {
    await requestSignupEmailOwnership({ ...params, signupSource })
  }
  expect(fetcher.mock.calls.map(([, options]) => JSON.parse(String(options?.body)).signupSource))
    .toEqual(['github', undefined, undefined, undefined])
})
