import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

// Desktop and iOS store builds: a 401 from whoami or the status proof renews the session once;
// a 403 never does. Synthetic values only.
const renewSavedSession = vi.hoisted(() => vi.fn())
vi.mock('@/app/lib/session-renewal', () => ({ renewSavedSession }))
vi.mock('@/app/lib/session-scope', async (importOriginal) => ({
  ...await importOriginal<typeof import('@/app/lib/session-scope')>(),
  getSessionScope: () => 'device',
}))

import { checkDesktopIdentity, readDesktopSubscription, renewDesktopPrincipal, type DesktopPrincipal } from '../desktop-auth'

const server = 'https://sync.example.invalid'
const identity = { id: 7, loginVersion: 1, username: 'a@example.invalid' }
const whoami = (status: number) => new Response(status === 200 ? JSON.stringify(identity) : null, { status })

let answers: Record<string, (token: string) => Response>
const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
  const url = String(input)
  const token = new Headers(init?.headers).get('Authorization')?.replace(/^Token /, '') ?? ''
  const route = Object.keys(answers).find((path) => url.endsWith(path))
  if (!route) throw new Error('Unexpected request ' + url)
  return answers[route](token)
})

beforeEach(() => {
  fetchMock.mockClear()
  renewSavedSession.mockReset()
  vi.stubGlobal('fetch', fetchMock)
})
afterEach(() => vi.unstubAllGlobals())

const principal = (): DesktopPrincipal => ({ server, token: 'old-token', savedSession: 'saved-old', identity, fingerprint: 'fp-1' })

describe('checkDesktopIdentity', () => {
  it('renews after a 401, takes the rotated token and saved session, and checks again once', async () => {
    answers = { '/authentication/whoami/': (t) => whoami(t === 'new-token' ? 200 : 401) }
    renewSavedSession.mockResolvedValue({ token: 'new-token', saved: 'saved-new' })
    const p = principal()
    await expect(checkDesktopIdentity(server, p.token, new AbortController().signal, p)).resolves.toEqual(identity)
    expect(renewSavedSession).toHaveBeenCalledWith('saved-old', 'old-token', 'device')
    expect(p).toMatchObject({ token: 'new-token', savedSession: 'saved-new', identity })
    expect(fetchMock).toHaveBeenCalledTimes(2)
  })

  it('keeps refused for a 403 (never renewed), a failed renewal and a second 401', async () => {
    answers = { '/authentication/whoami/': () => whoami(403) }
    await expect(checkDesktopIdentity(server, 'old-token', new AbortController().signal, principal())).resolves.toBe('refused')
    expect(renewSavedSession).not.toHaveBeenCalled()
    answers = { '/authentication/whoami/': () => whoami(401) }
    renewSavedSession.mockResolvedValueOnce(null)
    await expect(checkDesktopIdentity(server, 'old-token', new AbortController().signal, principal())).resolves.toBe('refused')
    renewSavedSession.mockResolvedValueOnce({ token: 'new-token', saved: 'saved-new' })
    await expect(checkDesktopIdentity(server, 'old-token', new AbortController().signal, principal())).resolves.toBe('refused')
    expect(renewSavedSession).toHaveBeenCalledTimes(2)
    await expect(checkDesktopIdentity(server, 'old-token', new AbortController().signal)).resolves.toBe('refused')
  })

  it('re-checks with the current token when the principal rotated while whoami was pending, spending no grant', async () => {
    const p = principal()
    answers = {
      '/authentication/whoami/': (t) => {
        // Another renewal in this app rotates the principal before the old token's 401 arrives.
        if (t === 'old-token') Object.assign(p, { token: 'rotated-token', savedSession: 'saved-rotated' })
        return whoami(t === 'rotated-token' ? 200 : 401)
      },
    }
    await expect(checkDesktopIdentity(server, p.token, new AbortController().signal, p)).resolves.toEqual(identity)
    expect(renewSavedSession).not.toHaveBeenCalled()
    expect(fetchMock).toHaveBeenCalledTimes(2)
  })

  it('reports a transient renewal failure as unavailable, keeping the principal', async () => {
    answers = { '/authentication/whoami/': () => whoami(401) }
    renewSavedSession.mockRejectedValue(Object.assign(new Error('Session renewal request failed'), { name: 'NetworkError' }))
    const p = principal()
    await expect(checkDesktopIdentity(server, p.token, new AbortController().signal, p)).resolves.toBe('unavailable')
    expect(p.token).toBe('old-token')
    await expect(renewDesktopPrincipal(p)).resolves.toBe('transient')
  })

  it('reports an HTTP or protocol renewal failure as invalid, never unavailable, keeping the principal', async () => {
    answers = { '/authentication/whoami/': () => whoami(401) }
    renewSavedSession.mockRejectedValue(Object.assign(new Error('Session renewal failed'), { name: 'TemporaryServerError' }))
    const p = principal()
    await expect(checkDesktopIdentity(server, p.token, new AbortController().signal, p)).resolves.toBe('invalid')
    expect(p.token).toBe('old-token')
    await expect(renewDesktopPrincipal(p)).resolves.toBe('failed')
  })
})

describe('status proof', () => {
  const summary = () => new Response(JSON.stringify({ contractVersion: 2, signup: 'complete', status: 'active', readOnly: false, hostedAccess: 'entitled' }), { status: 200 })

  it('renews once after a 401 and re-sends the proof request with the new token', async () => {
    answers = {
      '/billing/status-proof/': (t) => t === 'new-token' ? new Response(JSON.stringify({ statusProof: 'proof' }), { status: 200 }) : new Response(null, { status: 401 }),
      '/subscription/summary': summary,
    }
    renewSavedSession.mockResolvedValue({ token: 'new-token', saved: 'saved-new' })
    const p = principal()
    await expect(readDesktopSubscription(p, new AbortController().signal, () => true)).resolves.toMatchObject({ kind: 'complete' })
    expect(p.token).toBe('new-token')
  })

  it('re-sends with the current token when the principal rotated while the proof request was pending', async () => {
    const p = principal()
    answers = {
      '/billing/status-proof/': (t) => {
        if (t === 'old-token') Object.assign(p, { token: 'rotated-token', savedSession: 'saved-rotated' })
        return t === 'rotated-token' ? new Response(JSON.stringify({ statusProof: 'proof' }), { status: 200 }) : new Response(null, { status: 401 })
      },
      '/subscription/summary': summary,
    }
    await expect(readDesktopSubscription(p, new AbortController().signal, () => true)).resolves.toMatchObject({ kind: 'complete' })
    expect(renewSavedSession).not.toHaveBeenCalled()
    expect(p.token).toBe('rotated-token')
  })

  it('never renews a 403', async () => {
    answers = { '/billing/status-proof/': () => new Response(null, { status: 403 }), '/subscription/summary': summary }
    await readDesktopSubscription(principal(), new AbortController().signal, () => true)
    expect(renewSavedSession).not.toHaveBeenCalled()
  })
})
