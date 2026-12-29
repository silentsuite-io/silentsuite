import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { installOwnServer, ownServerNative } from './own-server-native'

vi.hoisted(() => vi.stubEnv('NEXT_PUBLIC_ANDROID_BUNDLE', 'true'))

const bound = { server: 'https://sync.example.invalid:8443/work/one/', username: 'First.User', pubkey: 'cHVibGlj' }
const base = bound.server + 'api/v1/'
const network = vi.fn(async () => new Response('browser'))

/** A fresh page each time: the attested server is remembered per document. */
async function page(options: Parameters<typeof ownServerNative>[0] = {}) {
  const native = ownServerNative({ bound, ...options })
  installOwnServer(native)
  vi.resetModules()
  return { native, transport: await import('@/app/lib/android-server-transport'), bundle: await import('@/app/lib/android-bundle') }
}

beforeEach(() => {
  network.mockClear()
  vi.stubGlobal('fetch', network)
})
afterEach(() => {
  installOwnServer(null)
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

describe('own-server transport', () => {
  it('leaves every other document to the browser', async () => {
    vi.resetModules()
    const { serverFetch, isAndroidOwnServer, androidServer } = await import('@/app/lib/android-server-transport')
    expect(isAndroidOwnServer()).toBe(false)
    await expect(androidServer()).resolves.toBeNull()
    const init = { headers: { Authorization: 'Token hosted' } }
    await expect((await serverFetch('https://server.example/api/v1/x/', init)).text()).resolves.toBe('browser')
    expect(network).toHaveBeenCalledExactlyOnceWith('https://server.example/api/v1/x/', init)
  })

  it('sends method, path, query and types only, never a token or an address', async () => {
    const { native, transport } = await page({ answer: () => ({ status: 200, type: 'application/json', body: new TextEncoder().encode('{"id":1}') }) })
    const answer = await transport.serverFetch(base + 'collection/list_multi/?limit=1', {
      method: 'POST', body: new Uint8Array([1, 2, 3]),
      headers: { Authorization: 'Token secret', Accept: 'application/msgpack', 'Content-Type': 'application/msgpack', 'X-Other': 'y' },
    })
    await expect(answer.json()).resolves.toEqual({ id: 1 })
    expect(native.calls).toHaveLength(1)
    expect(native.calls[0]).toMatchObject({ method: 'POST', path: 'collection/list_multi/', query: 'limit=1', accept: 'application/msgpack', type: 'application/msgpack', size: 3 })
    expect([...native.calls[0].body]).toEqual([1, 2, 3])
    expect(JSON.stringify(native.frames)).not.toMatch(/secret|X-Other|sync\.example/)
    expect(network).not.toHaveBeenCalled()
  })

  it.each([0, 1, 192 * 1024, 192 * 1024 + 1, 500_000])('carries %i bytes unchanged both ways', async (size) => {
    const bytes = Uint8Array.from({ length: size }, (_, i) => (i * 31) % 256)
    const { native, transport } = await page({ answer: (call) => ({ status: 200, body: call.body }) })
    const answer = await transport.androidSdkTransport(base + 'collection/', { method: 'post', body: bytes })
    expect(Buffer.compare(native.calls[0].body, bytes)).toBe(0)
    expect(Buffer.compare(answer.body, bytes)).toBe(0)
    expect(answer).toMatchObject({ ok: true, status: 200 })
  })

  it('refuses other servers, look-alike paths and oversized bodies without asking Android', async () => {
    const { native, transport } = await page()
    await transport.androidServer()
    const before = native.frames.length
    for (const address of ['https://server.silentsuite.io/api/v1/collection/', 'https://sync.example.invalid:8443/work/api/v1/collection/',
      'https://sync.example.invalid:8443/api/v1/collection/', 'https://sync.example.invalid/work/one/api/v1/collection/',
      'https://user@sync.example.invalid:8443/work/one/api/v1/collection/', base + '../../other/', base + 'collection/#x']) {
      await expect(transport.serverFetch(address)).rejects.toBeInstanceOf(TypeError)
    }
    await expect(transport.serverFetch(base + 'collection/', { method: 'POST', body: new Uint8Array(32 * 1024 * 1024 + 1) })).rejects.toBeInstanceOf(TypeError)
    expect(native.frames).toHaveLength(before)
    expect(network).not.toHaveBeenCalled()
  })

  it.each(['network', 'refused', 'unauthorized'])('reports %s as an unreachable server and never sends twice', async (code) => {
    const { native, transport } = await page({ answer: () => code })
    await expect(transport.serverFetch(base + 'collection/')).rejects.toBeInstanceOf(TypeError)
    expect(native.calls).toHaveLength(1)
  })

  it('rejects the sign-in page of a proxy but passes statuses on', async () => {
    const answers = [{ status: 200, type: 'text/html; charset=utf-8' }, { status: 429, type: 'application/json', retryAfter: '7' }, { status: 204 }]
    const { transport } = await page({ answer: () => answers.shift()! })
    await expect(transport.serverFetch(base + 'collection/')).rejects.toBeInstanceOf(TypeError)
    await expect(transport.androidSdkTransport(base + 'collection/', {})).resolves.toMatchObject({ ok: false, status: 429, retryAfter: '7' })
    expect((await transport.serverFetch(base + 'collection/')).status).toBe(204)
  })

  it('cancels at Android and ignores what still arrives', async () => {
    let finish!: (answer: { status: number }) => void
    const { native, transport } = await page({ answer: () => new Promise((resolve) => { finish = resolve }) })
    const abort = new AbortController()
    const pending = transport.serverFetch(base + 'collection/', { signal: abort.signal })
    const outcome = expect(pending).rejects.toMatchObject({ name: 'AbortError' })
    await vi.waitFor(() => expect(native.calls).toHaveLength(1))
    abort.abort()
    await outcome
    const { id } = native.frames.at(-1)!
    expect(native.frames.at(-1)).toMatchObject({ op: 'cancel' })
    native.push({ v: 1, id, op: 'head', status: 200 })
    native.push('not json')
    native.push({ v: 2, id, op: 'head' })
    finish({ status: 200 })
    await expect(transport.serverFetch(base + 'collection/', { signal: AbortSignal.abort() })).rejects.toBeDefined()
  })

  it('fails on frames out of order instead of joining them', async () => {
    const { native, transport } = await page({ answer: () => new Promise(() => {}) })
    const pending = expect(transport.serverFetch(base + 'collection/')).rejects.toBeInstanceOf(TypeError)
    await vi.waitFor(() => expect(native.calls).toHaveLength(1))
    const id = native.frames.find((frame) => frame.op === 'open')!.id
    native.push({ v: 1, id, op: 'head', status: 200 })
    native.push({ v: 1, id, op: 'data', seq: 1, data: 'AA==', last: true })
    await pending
    expect(native.frames.at(-1)).toMatchObject({ id, op: 'cancel' })
  })

  it('keeps at most six calls at Android', async () => {
    const release: (() => void)[] = []
    const { native, transport } = await page({ answer: () => new Promise((resolve) => release.push(() => resolve({ status: 200 }))) })
    const all = Promise.all(Array.from({ length: 9 }, () => transport.serverFetch(base + 'collection/')))
    await vi.waitFor(() => expect(native.calls).toHaveLength(6))
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(native.calls).toHaveLength(6)
    while (release.length) { release.shift()!(); await new Promise((resolve) => setTimeout(resolve, 5)) }
    await expect(all).resolves.toHaveLength(9)
  })

  it('asks again until Android has verified the page, and once refused may be asked later', async () => {
    vi.useFakeTimers()
    const { native, transport } = await page({ bound: undefined })
    const first = transport.androidServer()
    await vi.advanceTimersByTimeAsync(2_500)
    expect(native.frames.map((frame) => frame.op)).toEqual(['bind', 'bind', 'bind'])
    native.options.bound = null
    await vi.advanceTimersByTimeAsync(1_000)
    await expect(first).resolves.toBeNull()
    native.options.bound = bound
    await expect(transport.androidServer()).resolves.toEqual(bound)
    const asked = native.frames.length
    await expect(transport.androidServer()).resolves.toEqual(bound)
    expect(native.frames).toHaveLength(asked)
  })

  it('gives up after a while when Android stays silent', async () => {
    vi.useFakeTimers()
    const { transport } = await page({ bound: undefined })
    const pending = transport.androidServer()
    await vi.advanceTimersByTimeAsync(20_000)
    await expect(pending).resolves.toBeNull()
  })

  it('compares the attested name exactly and never calls a difference a mismatch', async () => {
    const { bundle, transport } = await page()
    window.localStorage.setItem('silentsuite-android-account', 'alias')
    expect(bundle.androidBoundAccount()).toBeNull()
    await transport.androidServer()
    const account = bundle.androidBoundAccount()
    expect(account).toBe('First.User')
    expect(bundle.checkAndroidSession('First.User', account)).toBe('allowed')
    for (const other of ['first.user', ' First.User', 'alias', '', null]) expect(bundle.checkAndroidSession(other, account)).toBe('unknown')
  })
})
