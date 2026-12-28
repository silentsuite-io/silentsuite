import { beforeEach, describe, expect, it, vi } from 'vitest'

const logout = vi.fn()
vi.mock('@/app/lib/android-bundle', () => ({ isAndroidBundle: true }))
vi.mock('@/app/lib/config', () => ({ ETEBASE_SERVER_URL: 'https://server.example.test/' }))
vi.mock('@silentsuite/core', () => ({ restoreSession: vi.fn(async () => ({ logout })) }))

import { androidSetupBridge, handOffSession, leaveSetup } from '@/app/lib/android-setup'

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
    await expect(leaveSetup(taken, { op: 'server', server: 'https://sync.example.com/' })).resolves.toBe(true)
    expect(taken.sent).toEqual([{ v: 1, op: 'server', server: 'https://sync.example.com/' }])
    await expect(leaveSetup(bridge(() => ({ v: 1, error: 'unavailable' })), { op: 'signup' })).resolves.toBe(false)
  })
})

describe('adopting the account session in the web home', () => {
  it('returns nothing without the Settings channel', async () => {
    const { adoptAndroidSession } = await import('@/app/lib/android-setup')
    await expect(adoptAndroidSession()).resolves.toBeNull()
  })
})
