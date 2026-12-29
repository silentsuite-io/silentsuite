import { beforeEach, describe, expect, it, vi } from 'vitest'

const logout = vi.fn()
vi.mock('@/app/lib/android-bundle', () => ({ isAndroidBundle: true }))
vi.mock('@/app/lib/config', () => ({ ETEBASE_SERVER_URL: 'https://server.example.test/' }))
vi.mock('@silentsuite/core', () => ({ restoreSession: vi.fn(async () => ({ logout })) }))

import { androidSetupBridge, changeOwnServerCertificate, chooseOwnServer, handOffSession, leaveSetup, signInAtOwnServer } from '@/app/lib/android-setup'

type Listener = (event: { data: unknown }) => void

function bridge(answer: (message: Record<string, unknown>) => unknown) {
  const listeners = new Set<Listener>()
  const sent: Record<string, unknown>[] = []
  return {
    sent,
    addEventListener: (_: 'message', l: Listener) => listeners.add(l),
    removeEventListener: (_: 'message', l: Listener) => listeners.delete(l),
    postMessage(raw: string) {
      const message = JSON.parse(raw)
      sent.push(message)
      const reply = answer(message)
      if (reply !== undefined) queueMicrotask(() => listeners.forEach((l) => l({ data: JSON.stringify(reply) })))
    },
  }
}

const input = { username: 'internal-qa-a@example.com', fingerprint: '12345 67890', savedSession: 'c2Vzc2lvbg' }
const attempt = 'A'.repeat(43)

describe('android setup handoff', () => {
  beforeEach(() => logout.mockReset())

  it('is only active where the app installed the bridge', () => {
    expect(androidSetupBridge()).toBeNull()
    ;(window as unknown as Record<string, unknown>).silentSuiteAndroidSetup = bridge(() => undefined)
    expect(androidSetupBridge()).not.toBeNull()
    delete (window as unknown as Record<string, unknown>).silentSuiteAndroidSetup
  })

  it('sends the session once for the issued attempt and keeps it when committed', async () => {
    const b = bridge((m) => (m.op === 'begin' ? { v: 1, attempt } : { v: 1, outcome: 'committed' }))
    await expect(handOffSession(b, input)).resolves.toBe('committed')
    expect(b.sent).toEqual([
      { v: 1, op: 'begin' },
      { v: 1, op: 'session', attempt, username: input.username, fingerprint: input.fingerprint, session: input.savedSession },
    ])
    expect(logout).not.toHaveBeenCalled()
  })

  it('ends the session only on an explicit rejection', async () => {
    const rejected = bridge((m) => (m.op === 'begin' ? { v: 1, attempt } : { v: 1, outcome: 'rejected', reason: 'exists' }))
    await expect(handOffSession(rejected, input)).resolves.toBe('exists')
    expect(logout).toHaveBeenCalledTimes(1)

    const refused = bridge((m) => (m.op === 'begin' ? { v: 1, attempt } : { v: 1, outcome: 'rejected', reason: 'network' }))
    await expect(handOffSession(refused, input)).resolves.toBe('rejected')
    expect(logout).toHaveBeenCalledTimes(2)

    logout.mockReset()
    const unclear = bridge((m) => (m.op === 'begin' ? { v: 1, attempt } : { v: 1, outcome: 'unknown' }))
    await expect(handOffSession(unclear, input)).resolves.toBe('unknown')
    expect(logout).not.toHaveBeenCalled()
  })

  it('never puts the session in the address or storage', async () => {
    const b = bridge((m) => (m.op === 'begin' ? { v: 1, attempt } : { v: 1, outcome: 'committed' }))
    await handOffSession(b, input)
    expect(window.location.href).not.toContain(input.savedSession)
    expect(JSON.stringify({ ...window.localStorage })).not.toContain(input.savedSession)
    expect(JSON.stringify({ ...window.sessionStorage })).not.toContain(input.savedSession)
  })
})

describe('leaving the sign-in screen', () => {
  it('reports whether Android took over', async () => {
    const taken = bridge(() => ({ v: 1 }))
    await expect(leaveSetup(taken, { op: 'signup' })).resolves.toBe(true)
    expect(taken.sent).toEqual([{ v: 1, op: 'signup' }])
    await expect(leaveSetup(bridge(() => ({ v: 1, error: 'unavailable' })), { op: 'signup' })).resolves.toBe(false)
  })
})

describe('signing in at the user\'s own server', () => {
  const server = 'https://sync.example.com/work/'
  const own = { server, certificate: false }

  it('keeps the server as Android checked it, or leaves the sign-in to Android\'s own form', async () => {
    const taken = bridge(() => ({ v: 1, ...own }))
    await expect(chooseOwnServer(taken, 'https://SYNC.example.com/work')).resolves.toEqual(own)
    expect(taken.sent).toEqual([{ v: 1, op: 'server', server: 'https://SYNC.example.com/work' }])
    await expect(chooseOwnServer(bridge(() => ({ v: 1 })), server)).resolves.toBe('left')
    await expect(chooseOwnServer(bridge(() => ({ v: 1, error: 'invalid' })), server)).resolves.toBe('invalid')
    await expect(chooseOwnServer(bridge(() => ({ v: 1, error: 'unavailable' })), server)).resolves.toBe('failed')
  })

  it('learns only an outcome, never a session', async () => {
    const taken = bridge(() => ({ v: 1, outcome: 'committed' }))
    await expect(signInAtOwnServer(taken, own, 'First.User', 'secret')).resolves.toBe('committed')
    expect(taken.sent).toEqual([{ v: 1, op: 'signIn', server, username: 'First.User', password: 'secret' }])
    await expect(signInAtOwnServer(bridge(() => ({ v: 1, outcome: 'rejected', reason: 'credentials' })), own, 'a', 'b'))
      .resolves.toBe('credentials')
    await expect(signInAtOwnServer(bridge(() => ({ v: 1, outcome: 'unknown' })), own, 'a', 'b')).resolves.toBe('unknown')
    await expect(signInAtOwnServer(bridge(() => ({ v: 1, error: 'invalid' })), own, 'a', 'b')).resolves.toBe('failed')
  })

  it('waits for the person while Android asks for a second factor', async () => {
    vi.useFakeTimers()
    try {
      let done: string | undefined
      void signInAtOwnServer(bridge(() => undefined), own, 'a', 'b').then((outcome) => { done = outcome })
      await vi.advanceTimersByTimeAsync(5 * 60_000)
      expect(done).toBeUndefined()
      await vi.advanceTimersByTimeAsync(5 * 60_000)
      expect(done).toBe('failed')
    } finally {
      vi.useRealTimers()
    }
  })

  it('learns whether a certificate is chosen', async () => {
    const taken = bridge(() => ({ v: 1, server, certificate: true }))
    await expect(changeOwnServerCertificate(taken, own, false)).resolves.toEqual({ server, certificate: true })
    await changeOwnServerCertificate(taken, own, true)
    expect(taken.sent.map((m) => m.op)).toEqual(['certificate', 'clearCertificate'])
    await expect(changeOwnServerCertificate(bridge(() => ({ v: 1, error: 'unavailable' })), own, false)).resolves.toBeNull()
  })
})

describe('adopting the account session in the web home', () => {
  it('returns nothing without the Settings channel', async () => {
    const { adoptAndroidSession } = await import('@/app/lib/android-setup')
    await expect(adoptAndroidSession()).resolves.toBeNull()
  })
})
