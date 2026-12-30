'use client'

import { useEffect } from 'react'
import { isAndroidBundle } from '@/app/lib/android-bundle'
import { provideAndroidSessionSecret } from '@/app/lib/android-session-secret'

/**
 * UI-less document of Android Background refresh. Only the app's headless host view loads it and
 * only that view has the `silentsuiteRefresh` channel; anywhere else it renders nothing and does
 * nothing. It has no queue dispatcher and no provider operation; every host call carries the lease.
 */
interface RefreshChannel {
  postMessage(message: string): void
  addEventListener(type: 'message', listener: (event: { data: unknown }) => void): void
}

type Adopted = {
  ok: true; lease: string; session: string; offlineBinding: string; sessionSecret?: string; types: string[]
  reminders: { calendar: string; tasks: string }; maxPages: number; deadlineMs: number
}
type Reply = { ok: boolean }

export default function BackgroundRefreshPage() {
  useEffect(() => {
    const channel = (window as unknown as { silentsuiteRefresh?: RefreshChannel }).silentsuiteRefresh
    const token = /^#t=([A-Za-z0-9_-]{43})$/.exec(window.location.hash)?.[1]
    // The token is single use; drop it from the address before anything else runs.
    history.replaceState(null, '', window.location.pathname)
    if (!isAndroidBundle || !channel || !token) return
    const controller = new AbortController()
    // The host answers in order, one request at a time: the adoption first, then each reminder step.
    const waiting: ((data: string) => void)[] = []
    let adopted = false
    channel.addEventListener('message', (event) => {
      if (typeof event.data !== 'string') return
      if (!adopted) {
        adopted = true
        void run(channel, event.data, controller.signal, (message) => new Promise<string>((resolve) => {
          waiting.push(resolve)
          channel.postMessage(message)
        }))
        return
      }
      waiting.shift()?.(event.data)
    })
    channel.postMessage(JSON.stringify({ v: 1, op: 'adopt', token }))
    return () => controller.abort()
  }, [])
  return null
}

async function run(channel: RefreshChannel, raw: string, signal: AbortSignal, ask: (message: string) => Promise<string>) {
  let reply: Adopted | { ok: false }
  try { reply = JSON.parse(raw) } catch { return }
  if (!reply.ok) return
  const adopted = reply
  provideAndroidSessionSecret(adopted.sessionSecret ?? null)
  const [{ createRefreshRun, REFRESH_TYPES }, { runBackgroundRefresh }, { publishReminders }] = await Promise.all([
    import('@/app/lib/background-refresh'), import('@/app/stores/use-etebase-store'), import('@/app/lib/android-reminders'),
  ])
  const types = (Object.keys(REFRESH_TYPES) as (keyof typeof REFRESH_TYPES)[]).filter(type => adopted.types.includes(type))
  const refresh = createRefreshRun(types)
  const deadline = Date.now() + adopted.deadlineMs
  const active = () => !signal.aborted && Date.now() < deadline
  let code: Parameters<typeof refresh.result>[0]
  try {
    const started = await runBackgroundRefresh({
      session: adopted.session, offlineBinding: adopted.offlineBinding, types, maxPages: adopted.maxPages,
      // A recorded failure makes the run inactive: the engine defers its open reads and the copy
      // chain skips writes it had not started (B9).
      host: refresh.host, active: () => active() && !refresh.halted(), committed: refresh.committed,
    })
    if (!active()) code = signal.aborted ? 'aborted' : 'deadline'
    else if (!started) code = refresh.unstarted()
    else {
      refresh.finish(started)
      await transferReminders()
    }
  } catch (error) {
    const { classifyFailure } = await import('@/app/lib/background-refresh')
    code = active() ? classifyFailure(error) : signal.aborted ? 'aborted' : 'deadline'
  }
  if (!signal.aborted) channel.postMessage(JSON.stringify({ v: 1, op: 'report', lease: adopted.lease, result: refresh.result(code) }))

  // B7: the existing begin, stage, commit transfer over the host-only path, only for a type whose
  // listing completed with nothing omitted and whose copy committed in this run, and only to replace
  // a schedule the open app already stored (the host offers its revision; "" means none).
  async function transferReminders() {
    const [{ useCalendarStore }, { useTaskStore }] = await Promise.all([
      import('@/app/stores/use-calendar-store'), import('@/app/stores/use-task-store'),
    ])
    const client = {
      async request({ operation, args }: { operation: string; args: Record<string, unknown> }) {
        const answer = JSON.parse(await ask(JSON.stringify({ v: 1, op: operation, ...args, lease: adopted.lease }))) as Reply
        if (!answer.ok) throw new Error('Refused')
        // The run lease stands in for the visible bridge's batch lease.
        return { lease: adopted.lease }
      },
      close() {},
    } as unknown as Parameters<typeof publishReminders>[0]
    for (const type of ['calendar', 'tasks'] as const) {
      const offered = adopted.reminders[type]
      if (!active() || !refresh.remindersReplaceable(type, offered)) continue
      const items = type === 'calendar' ? useCalendarStore.getState().events : useTaskStore.getState().tasks
      await publishReminders(client, type, offered, items, '', active)
    }
  }
}
