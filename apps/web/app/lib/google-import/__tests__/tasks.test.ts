import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const auth = vi.hoisted(() => ({ signIn: vi.fn(), release: vi.fn(), token: vi.fn() }))
vi.mock('../oauth', () => ({
  signInWithGoogle: auth.signIn,
  getGoogleAccessToken: auth.token,
  clearGoogleAccessToken: vi.fn(),
}))

import { loadGoogleTasks } from '../importer'

const first = { id: 'same', title: 'Family lunch', notes: 'Bring cake', due: '2026-12-29T00:00:00.000Z' }
function source(title = first.title) {
  const pages = [
    { items: [{ id: 'a/b', title: 'Family' }], nextPageToken: 'two' },
    { items: [{ id: 'b', title: 'Work' }] },
    { items: [{ ...first, title }, { id: 'old', deleted: true }], nextPageToken: 'more' },
    { items: [{ id: 'done', title: 'Booked', hidden: true, status: 'completed', completed: '2026-12-25T10:00:00.000Z' }] },
    { items: [first] },
  ]
  return vi.fn(async (_url: string, _init: RequestInit) => Response.json(pages.shift()))
}
beforeEach(() => {
  vi.stubEnv('NEXT_PUBLIC_GOOGLE_TASKS_IMPORT', 'true')
  vi.clearAllMocks()
  auth.token.mockReturnValue('temporary')
  auth.signIn.mockResolvedValue({ token: auth.token, release: auth.release })
})

afterEach(() => { vi.unstubAllEnvs() })

describe('one-time Google Tasks import', () => {
  it('rejects a disabled build before asking Google for permission', async () => {
    vi.stubEnv('NEXT_PUBLIC_GOOGLE_TASKS_IMPORT', undefined)
    const fetcher = source()
    await expect(loadGoogleTasks({ clientId: 'client', fetcher: fetcher as typeof fetch })).rejects.toThrow('unavailable')
    expect(auth.signIn).not.toHaveBeenCalled()
    expect(fetcher).not.toHaveBeenCalled()
  })

  it('uses only Tasks read access, reads all pages and releases the grant before preview', async () => {
    const fetcher = source()
    const result = await loadGoogleTasks({ clientId: 'client', fetcher: fetcher as typeof fetch })
    expect(auth.signIn).toHaveBeenCalledWith(expect.objectContaining({ scopes: ['https://www.googleapis.com/auth/tasks.readonly'] }))
    expect(auth.release).toHaveBeenCalledOnce()
    expect(fetcher).toHaveBeenCalledTimes(5)
    for (const [url, init] of fetcher.mock.calls) {
      expect(new URL(url).origin).toBe('https://tasks.googleapis.com')
      expect(init).toMatchObject({ method: 'GET', cache: 'no-store', credentials: 'omit', headers: { Authorization: 'Bearer temporary' } })
    }
    const urls = fetcher.mock.calls.map(([url]) => new URL(url))
    expect(urls[0]!.pathname).toBe('/tasks/v1/users/@me/lists')
    expect(urls[1]!.searchParams.get('pageToken')).toBe('two')
    expect(urls[2]!.pathname).toBe('/tasks/v1/lists/a%2Fb/tasks')
    expect(urls[2]!.searchParams.get('showAssigned')).toBe('false')
    expect(urls[2]!.searchParams.get('showDeleted')).toBe('false')
    expect(urls[2]!.searchParams.get('showHidden')).toBe('true')
    expect(urls[2]!.searchParams.get('showCompleted')).toBe('true')
    expect(urls[3]!.searchParams.get('pageToken')).toBe('more')
    expect(result.map(l => [l.name, l.tasks.length])).toEqual([['Family', 2], ['Work', 1]])
    const [one, done] = result[0]!.tasks
    expect(one).toMatchObject({ title: first.title, description: first.notes, completed: false, due_ical: { value: '20261229' } })
    expect(done).toMatchObject({ completed: true, completed_at: new Date('2026-12-25T10:00:00Z') })
    expect(one!.uid).not.toBe(result[1]!.tasks[0]!.uid)
    const changed = await loadGoogleTasks({ clientId: 'client', fetcher: source('Renamed') as typeof fetch })
    expect(changed[0]!.tasks[0]!.uid).toBe(one!.uid)
  })

  it('discards results after cancellation or an account switch', async () => {
    const controller = new AbortController()
    controller.abort()
    const fetcher = source()
    await expect(loadGoogleTasks({ clientId: 'client', signal: controller.signal, fetcher: fetcher as typeof fetch })).rejects.toThrow()
    expect(fetcher).not.toHaveBeenCalled()
    auth.token.mockReturnValueOnce('temporary').mockReturnValue(null)
    await expect(loadGoogleTasks({ clientId: 'client', fetcher: fetcher as typeof fetch })).rejects.toThrow()
    expect(auth.release).toHaveBeenCalledTimes(2)
  })

  it('fails the whole preview when a later list fails without disclosing its contents', async () => {
    const fetcher = source().mockResolvedValueOnce(Response.json({ items: [{ id: 'x' }] }))
      .mockResolvedValueOnce(new Response('private task', { status: 403 }))
    await expect(loadGoogleTasks({ clientId: 'client', fetcher: fetcher as typeof fetch })).rejects.toMatchObject({ status: 403, message: 'Google refused access to this data.' })
    expect(auth.release).toHaveBeenCalledOnce()
  })
})
