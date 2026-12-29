import { isAndroidBundle } from '@/app/lib/android-bundle'

/**
 * The Android web home of an account on the user's own server. The app injects this bridge only
 * there, before any script runs, so its presence alone says that this document may not use the
 * network itself: every call to the server goes through Android's HTTPS client, which knows the
 * server, its certificates and the session. The page never holds a usable access token.
 */
const BRIDGE = 'silentSuiteAndroidServer'
const CHUNK = 192 * 1024
const MAX_REQUEST = 32 * 1024 * 1024
const MAX_ACTIVE = 6
const BIND_RETRY_MS = 1_000
const BIND_TIMEOUT_MS = 20_000
/** Longer than Android's own limit for one call, so only a lost answer runs into it. */
const SILENCE_MS = 200_000

interface Bridge {
  postMessage(message: string): void
  addEventListener(type: 'message', listener: (event: { data: unknown }) => void): void
}

interface Frame {
  id: string
  op: string
  [key: string]: unknown
}

/** What Android attests for this document: the server's address, and the exact session user and key. */
export interface AndroidServer {
  server: string
  username: string
  pubkey: string
}

export interface ServerAnswer {
  status: number
  type: string | null
  retryAfter: string | null
  body: Uint8Array<ArrayBuffer>
}

export function androidServerBridge(): Bridge | null {
  if (!isAndroidBundle || typeof window === 'undefined') return null
  const bridge = (window as unknown as Record<string, unknown>)[BRIDGE] as Bridge | undefined
  return bridge && typeof bridge.postMessage === 'function' ? bridge : null
}

/** True in every document of an account on the user's own server, and nowhere else. */
export function isAndroidOwnServer(): boolean {
  return androidServerBridge() !== null
}

const waiting = new Map<string, (frame: Frame) => void>()
let listening: Bridge | null = null
let bound: AndroidServer | null = null
let binding: Promise<AndroidServer | null> | null = null

function listen(bridge: Bridge): void {
  if (listening === bridge) return
  listening = bridge
  bridge.addEventListener('message', ({ data }) => {
    let frame: Frame | null = null
    try {
      frame = typeof data === 'string' ? JSON.parse(data) : null
    } catch {
      return
    }
    if (frame && frame.v === 1 && typeof frame.id === 'string' && typeof frame.op === 'string') waiting.get(frame.id)?.(frame)
  })
}

function post(bridge: Bridge, frame: Frame): void {
  bridge.postMessage(JSON.stringify({ v: 1, ...frame }))
}

function attested(frame: Frame): AndroidServer | null {
  const { server, username, pubkey } = frame
  if (typeof server !== 'string' || !server.startsWith('https://') || !server.endsWith('/')) return null
  if (typeof username !== 'string' || !username.trim() || typeof pubkey !== 'string' || !pubkey) return null
  return { server, username, pubkey }
}

/** The attested server, once per document; null when Android refuses or does not answer. */
export function androidServer(): Promise<AndroidServer | null> {
  const bridge = androidServerBridge()
  if (!bridge) return Promise.resolve(null)
  if (bound) return Promise.resolve(bound)
  return binding ??= new Promise<AndroidServer | null>((resolve) => {
    listen(bridge)
    const ids: string[] = []
    const done = (value: AndroidServer | null) => {
      clearInterval(again)
      clearTimeout(limit)
      for (const id of ids) waiting.delete(id)
      bound = value
      binding = null
      resolve(value)
    }
    // Android answers after it has verified this document, and forgets a question asked before that
    // when the navigation is reported late.
    const ask = () => {
      const id = crypto.randomUUID()
      ids.push(id)
      waiting.set(id, (frame) => done(frame.op === 'bound' ? attested(frame) : null))
      post(bridge, { id, op: 'bind' })
    }
    const again = setInterval(ask, BIND_RETRY_MS)
    const limit = setTimeout(() => done(null), BIND_TIMEOUT_MS)
    ask()
  })
}

/** The attested server if it is already known. */
export function currentAndroidServer(): AndroidServer | null {
  return isAndroidOwnServer() ? bound : null
}

function encode(bytes: Uint8Array): string {
  let text = ''
  for (let i = 0; i < bytes.length; i += 0x8000) text += String.fromCharCode(...bytes.subarray(i, i + 0x8000))
  return btoa(text)
}

function decode(data: string): Uint8Array<ArrayBuffer> {
  const text = atob(data)
  const bytes = new Uint8Array(text.length)
  for (let i = 0; i < text.length; i++) bytes[i] = text.charCodeAt(i)
  return bytes
}

const failed = () => new TypeError('Network request failed')

/** One exchange: sends `first`, then `body` in confirmed frames, and collects the answer the same way. */
function exchange(bridge: Bridge, first: Record<string, unknown> & { op: string }, body: Uint8Array, signal?: AbortSignal | null): Promise<ServerAnswer> {
  listen(bridge)
  return new Promise<ServerAnswer>((resolve, reject) => {
    const id = crypto.randomUUID()
    let silence: ReturnType<typeof setTimeout> | undefined
    let sent = 0
    let head: Omit<ServerAnswer, 'body'> | null = null
    const parts: Uint8Array<ArrayBuffer>[] = []
    const settle = () => {
      clearTimeout(silence)
      waiting.delete(id)
      signal?.removeEventListener('abort', aborted)
    }
    const fail = (error: unknown, cancel = true) => {
      settle()
      if (cancel) post(bridge, { id, op: 'cancel' })
      reject(error)
    }
    const aborted = () => fail(signal?.reason ?? new DOMException('Aborted', 'AbortError'))
    const heard = () => {
      clearTimeout(silence)
      silence = setTimeout(() => fail(failed()), SILENCE_MS)
    }
    const send = () => {
      const seq = sent++
      post(bridge, { id, op: 'data', seq, data: encode(body.subarray(seq * CHUNK, (seq + 1) * CHUNK)) })
    }
    waiting.set(id, (frame) => {
      heard()
      try {
        if (frame.op === 'ready' && sent === 0 && body.length > 0) return send()
        if (frame.op === 'ack' && frame.seq === sent - 1 && sent * CHUNK < body.length) return send()
        if (frame.op === 'head' && !head && typeof frame.status === 'number') {
          head = {
            status: frame.status,
            type: typeof frame.type === 'string' ? frame.type : null,
            retryAfter: typeof frame.retryAfter === 'string' ? frame.retryAfter : null,
          }
          return
        }
        if (frame.op === 'data' && head && frame.seq === parts.length && typeof frame.data === 'string') {
          parts.push(decode(frame.data))
          if (frame.last !== true) return post(bridge, { id, op: 'ack', seq: frame.seq })
          const whole = new Uint8Array(parts.reduce((size, part) => size + part.length, 0))
          let at = 0
          for (const part of parts) {
            whole.set(part, at)
            at += part.length
          }
          settle()
          return resolve({ ...head, body: whole })
        }
        // Also a refused session: Android has already tried to renew it and offers the sign-in above
        // this page. To the page it is a server out of reach, so nothing here is signed out or cleared.
        fail(failed(), frame.op !== 'error')
      } catch {
        fail(failed())
      }
    })
    if (signal?.aborted) return aborted()
    signal?.addEventListener('abort', aborted)
    heard()
    post(bridge, { id, ...first })
  })
}

let active = 0
const queue: (() => void)[] = []

async function turn<T>(run: () => Promise<T>): Promise<T> {
  if (active >= MAX_ACTIVE) await new Promise<void>((resolve) => queue.push(resolve))
  else active++
  try {
    return await run()
  } finally {
    const next = queue.shift()
    if (next) next()
    else active--
  }
}

function bytesOf(body: unknown): Uint8Array {
  if (body === undefined || body === null) return new Uint8Array(0)
  if (typeof body === 'string') return new TextEncoder().encode(body)
  if (body instanceof ArrayBuffer) return new Uint8Array(body)
  if (ArrayBuffer.isView(body)) return new Uint8Array(body.buffer, body.byteOffset, body.byteLength)
  throw failed()
}

async function call(bridge: Bridge, address: string, init: RequestInit = {}): Promise<ServerAnswer> {
  const server = await androidServer()
  if (!server) throw failed()
  const url = new URL(address)
  const api = new URL('api/v1/', server.server)
  // Android builds the address itself. This only keeps a call meant for another server from reaching this one.
  if (url.origin !== api.origin || !url.pathname.startsWith(api.pathname) || url.username || url.password || url.hash) throw failed()
  const headers = new Headers(init.headers)
  const body = bytesOf(init.body)
  if (body.length > MAX_REQUEST) throw failed()
  const answer = await turn(() => exchange(bridge, {
    op: 'open',
    method: (init.method ?? 'GET').toUpperCase(),
    path: url.pathname.slice(api.pathname.length),
    query: url.search.slice(1),
    accept: headers.get('Accept') ?? '',
    type: headers.get('Content-Type') ?? '',
    size: body.length,
  }, body, init.signal))
  // As in the SDK's own transport: a sign-in page of a proxy is not an answer of the server.
  if (answer.status >= 200 && answer.status < 300 && answer.status !== 204
    && /^\s*(?:text\/html|application\/xhtml\+xml)\s*(?:;|$)/i.test(answer.type ?? '')) throw failed()
  return answer
}

/** `fetch` for a call to the sync server: Android's HTTPS client in such a document, the browser's elsewhere. */
export async function serverFetch(address: string, init?: RequestInit): Promise<Response> {
  const bridge = androidServerBridge()
  if (!bridge) return fetch(address, init)
  const { status, type, retryAfter, body } = await call(bridge, address, init)
  const headers = new Headers()
  if (type) headers.set('Content-Type', type)
  if (retryAfter) headers.set('Retry-After', retryAfter)
  return new Response(status === 204 || status === 205 || status === 304 ? null : body, { status, headers })
}

/** The sync SDK's requests, in the shape its own transport answers. */
export async function androidSdkTransport(address: string, options: RequestInit) {
  const bridge = androidServerBridge()
  if (!bridge) throw failed()
  const { status, retryAfter, body } = await call(bridge, address, options)
  return { type: 'default', status, statusText: '', ok: status >= 200 && status < 300, body, retryAfter }
}

/**
 * Whether a saved session is exactly the attested one: same server, user name (in its exact spelling)
 * and key. Read locally; nothing is sent or changed.
 */
export async function matchesAndroidServer(savedSession: string): Promise<boolean> {
  const server = await androidServer()
  if (!server) return false
  try {
    const { restoreSession } = await import('@silentsuite/core')
    const account = await restoreSession(server.server, savedSession)
    return account.serverUrl.replace(/\/*$/, '/') === server.server && account.user.username === server.username
      && encode(account.getInvitationManager().pubkey) === server.pubkey
  } catch {
    return false
  }
}

/**
 * The account's own keys for an empty profile, at most once per document. The caller has checked that
 * this profile holds no session; the copy is accepted only when it is the attested account's.
 */
export async function adoptAndroidServerSession(): Promise<string | null> {
  const bridge = androidServerBridge()
  if (!bridge || !await androidServer()) return null
  try {
    const { body } = await exchange(bridge, { op: 'adopt' }, new Uint8Array(0))
    const saved = new TextDecoder().decode(body)
    return await matchesAndroidServer(saved) ? saved : null
  } catch {
    return null
  }
}
