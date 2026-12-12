type LockMode = 'shared' | 'exclusive'

/** A lock manager as a browser grants locks; see installLocks and installNamedLocks. */
function createLocks(options: { grantLater: boolean; withQuery: boolean }) {
  type Holder = { name: string; mode: LockMode; release: () => void }
  type Waiter = { name: string; mode: LockMode; grant: () => void }
  const held: Holder[] = []
  const waiting: Waiter[] = []
  const released: string[] = []
  const blocks = (waiter: Waiter) => held.some((holder) => holder.name === waiter.name && (waiter.mode === 'exclusive' || holder.mode === 'exclusive'))
  // Per name in request order: a waiter that cannot be granted holds back later ones of its name only.
  const pump = () => {
    for (let granted = true; granted;) {
      granted = false
      const blocked = new Set<string>()
      for (const next of waiting) {
        if (blocked.has(next.name)) continue
        if (blocks(next)) {
          blocked.add(next.name)
          continue
        }
        waiting.splice(waiting.indexOf(next), 1)
        next.grant()
        granted = true
        break
      }
    }
  }
  const locks: Record<string, unknown> = {
    request(name: string, ...rest: unknown[]) {
      const callback = rest[rest.length - 1] as (lock: { name: string; mode: LockMode }) => unknown
      const requestOptions = (rest.length > 1 ? rest[0] : {}) as { mode?: LockMode; signal?: AbortSignal }
      const mode = requestOptions.mode ?? 'exclusive'
      return new Promise((resolve, reject) => {
        const waiter: Waiter = {
          name,
          mode,
          grant: () => {
            let done = false
            const holder: Holder = {
              name,
              mode,
              release: () => {
                if (done) return
                done = true
                held.splice(held.indexOf(holder), 1)
                released.push(name)
                pump()
              },
            }
            held.push(holder)
            const run = () => Promise.resolve(callback({ name, mode }))
            void (options.grantLater ? Promise.resolve().then(run) : run())
              .then((value) => { holder.release(); resolve(value) }, (err) => { holder.release(); reject(err) })
          },
        }
        requestOptions.signal?.addEventListener('abort', () => {
          const index = waiting.indexOf(waiter)
          if (index < 0) return
          waiting.splice(index, 1)
          reject(new DOMException('Lock request aborted', 'AbortError'))
          pump()
        })
        waiting.push(waiter)
        if (options.grantLater) queueMicrotask(pump)
        else pump()
      })
    },
  }
  if (options.withQuery) {
    locks.query = async () => ({
      held: held.map((holder) => ({ name: holder.name, mode: holder.mode, clientId: 'fake' })),
      pending: waiting.map((waiter) => ({ name: waiter.name, mode: waiter.mode, clientId: 'fake' })),
    })
  }
  Object.defineProperty(navigator, 'locks', { configurable: true, value: locks })
  return {
    held: () => held.map((holder) => holder.name),
    pending: () => waiting.map((waiter) => waiter.name),
    released: () => [...released],
    drop: (name: string) => { for (const holder of held.filter((h) => h.name === name)) holder.release() },
    // Removed, there are no Web Locks, even where Node has its own (Node 24.5 and later).
    restore: () => { Object.defineProperty(navigator, 'locks', { configurable: true, value: undefined }) },
  }
}

/**
 * Web Locks as a browser grants them: per name, shared holders together, an
 * exclusive one alone, in request order; locks of different names never wait for
 * each other. Granted at once, with no `query`. Returns the removal.
 */
export function installLocks(): () => void {
  return createLocks({ grantLater: false, withQuery: false }).restore
}

/** Named Web Locks shared by every module copy ("tab") of a test, see installNamedLocks. */
export interface NamedLocks {
  /** The names held now. */
  held(): string[]
  /** The names asked for and not granted yet. */
  pending(): string[]
  /** The names let go of so far, once per release, in order. */
  released(): string[]
  /** Lets go of the locks held under `name` without their holder, as the browser does when that tab closes. */
  drop(name: string): void
  /** Removes the lock manager: there are no Web Locks, even where Node has its own (Node 24.5 and later). */
  restore(): void
}

/**
 * Web Locks as installLocks grants them, but never during the request: a grant
 * comes a microtask after it, and its callback runs a microtask later. With
 * `query()`; `withQuery: false` leaves `query` out, as a lock manager might
 * that cannot list locks.
 */
export function installNamedLocks(options: { withQuery?: boolean } = {}): NamedLocks {
  return createLocks({ grantLater: true, withQuery: options.withQuery !== false })
}

/** An in-memory BroadcastChannel for every module copy ("tab") of a test, see installBroadcastChannels. */
export interface BroadcastChannels {
  /** Every message posted, in order, as its receivers get it. */
  posted: { name: string; data: unknown }[]
  /** The channels open now. */
  open(): BroadcastChannel[]
  /** The channels open now stop getting messages, as in a tab the browser froze or closed. */
  silenceOpen(): void
  restore(): void
}

/**
 * BroadcastChannel as a browser delivers it: a structured copy to every other open
 * channel of the same name, a task later. Node's own would also reach other test
 * files' workers.
 */
export function installBroadcastChannels(): BroadcastChannels {
  const channels = new Set<FakeChannel>()
  const silenced = new Set<FakeChannel>()
  const posted: { name: string; data: unknown }[] = []
  type Listener = (event: { data: unknown }) => void
  class FakeChannel {
    onmessage: Listener | null = null
    private closed = false
    private readonly listeners = new Set<Listener>()
    constructor(readonly name: string) {
      channels.add(this)
    }
    addEventListener(type: string, listener: Listener) {
      if (type === 'message') this.listeners.add(listener)
    }
    removeEventListener(type: string, listener: Listener) {
      if (type === 'message') this.listeners.delete(listener)
    }
    postMessage(data: unknown) {
      if (this.closed) throw new DOMException('Channel is closed', 'InvalidStateError')
      const copy = structuredClone(data)
      posted.push({ name: this.name, data: copy })
      for (const channel of channels) {
        if (channel === this || channel.name !== this.name) continue
        setTimeout(() => channel.deliver(copy), 0)
      }
    }
    private deliver(data: unknown) {
      if (this.closed || silenced.has(this)) return
      const event = { data: structuredClone(data) }
      this.onmessage?.(event)
      for (const listener of this.listeners) listener(event)
    }
    close() {
      this.closed = true
      channels.delete(this)
    }
  }
  const original = Object.getOwnPropertyDescriptor(globalThis, 'BroadcastChannel')
  Object.defineProperty(globalThis, 'BroadcastChannel', { configurable: true, writable: true, value: FakeChannel })
  return {
    posted,
    open: () => [...channels] as unknown as BroadcastChannel[],
    silenceOpen: () => { for (const channel of channels) silenced.add(channel) },
    restore: () => {
      for (const channel of [...channels]) channel.close()
      if (original) Object.defineProperty(globalThis, 'BroadcastChannel', original)
      else delete (globalThis as { BroadcastChannel?: unknown }).BroadcastChannel
    },
  }
}
