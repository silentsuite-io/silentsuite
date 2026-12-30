/** Android's side of the own-server channel, written from its protocol and not from the page's code. */
export interface NativeCall { method: string; path: string; query: string; accept: string; type: string; size: number; body: Uint8Array }
export interface NativeAnswer { status: number; type?: string; retryAfter?: string; body?: Uint8Array }

const text = (bytes: Uint8Array) => Buffer.from(bytes).toString('base64')

export function ownServerNative(options: {
  bound?: { server: string; username: string; pubkey: string } | null
  seed?: string | null
  answer?: (call: NativeCall) => NativeAnswer | string | Promise<NativeAnswer | string>
  chunk?: number
}) {
  const chunk = options.chunk ?? 192 * 1024
  const listeners = new Set<(event: { data: unknown }) => void>()
  const frames: Record<string, any>[] = []
  const calls: NativeCall[] = []
  const open = new Map<string, { call: NativeCall; parts: Uint8Array[]; confirm?: (seq: number) => void }>()
  let adopted = false
  const native = {
    options, frames, calls, open,
    /** Sends any frame, as a late or foreign one would arrive. */
    push(frame: unknown) {
      const data = typeof frame === 'string' ? frame : JSON.stringify(frame)
      queueMicrotask(() => listeners.forEach((listener) => listener({ data })))
    },
    addEventListener: (_: 'message', listener: (event: { data: unknown }) => void) => { listeners.add(listener) },
    postMessage(raw: string) {
      const frame = JSON.parse(raw)
      frames.push(frame)
      const reply = (op: string, more: object = {}) => native.push({ v: 1, id: frame.id, op, ...more })
      const state = open.get(frame.id)
      switch (frame.op) {
        case 'bind':
          if (options.bound === undefined) return
          return options.bound ? reply('bound', options.bound) : reply('error', { code: 'refused' })
        case 'adopt':
          if (adopted || !options.seed) return reply('error', { code: 'refused' })
          adopted = true
          open.set(frame.id, { call: frame, parts: [] })
          return void respond(frame.id, { status: 200, body: new TextEncoder().encode(options.seed) })
        case 'open':
          open.set(frame.id, { call: { ...frame, body: new Uint8Array(0) }, parts: [] })
          return frame.size > 0 ? reply('ready') : void run(frame.id)
        case 'data': {
          if (!state || frame.seq !== state.parts.length) return reply('error', { code: 'refused' })
          state.parts.push(new Uint8Array(Buffer.from(frame.data, 'base64')))
          const have = Buffer.concat(state.parts)
          if (have.length < state.call.size) return reply('ack', { seq: frame.seq })
          state.call.body = new Uint8Array(have)
          return void run(frame.id)
        }
        case 'ack': return state?.confirm?.(frame.seq)
        case 'cancel': return void open.delete(frame.id)
      }
    },
  }
  async function run(id: string) {
    const { call } = open.get(id)!
    calls.push(call)
    const answer = await options.answer?.(call) ?? { status: 200 }
    if (!open.has(id)) return
    if (typeof answer !== 'string') return respond(id, answer)
    open.delete(id)
    native.push({ v: 1, id, op: 'error', code: answer })
  }
  async function respond(id: string, { status, type, retryAfter, body = new Uint8Array(0) }: NativeAnswer) {
    native.push({ v: 1, id, op: 'head', status, type, retryAfter })
    for (let seq = 0; ; seq++) {
      const last = (seq + 1) * chunk >= body.length
      const confirmed = new Promise<number>((resolve) => { if (open.has(id)) open.get(id)!.confirm = resolve })
      native.push({ v: 1, id, op: 'data', seq, data: text(body.subarray(seq * chunk, (seq + 1) * chunk)), last })
      if (last) break
      if (await confirmed !== seq || !open.has(id)) return
    }
    open.delete(id)
  }
  return native
}

export function installOwnServer(native: ReturnType<typeof ownServerNative> | null) {
  const target = window as unknown as Record<string, unknown>
  if (native) target.silentSuiteAndroidServer = native
  else delete target.silentSuiteAndroidServer
}
