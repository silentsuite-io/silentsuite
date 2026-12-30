import { createHash } from 'node:crypto'
import { runInNewContext } from 'node:vm'
import { describe, expect, it, vi } from 'vitest'
import { GOOGLE_MESSAGE_TYPE } from '@/app/lib/cloud-backup/google'
import { GET } from '../route'

vi.mock('next-intl/server', () => ({ getLocale: async () => 'de', getTranslations: async () => (key: string) => key }))

const ORIGIN = 'https://app.example.test'

async function run(address: { hash?: string; search?: string }, opened = true) {
  const response = await GET()
  const html = await response.text()
  const scripts = new DOMParser().parseFromString(html, 'text/html').scripts
  expect(scripts).toHaveLength(1)
  const script = scripts[0]!.textContent!
  const steps: unknown[][] = []
  const step = (name: string) => (...args: unknown[]) => { steps.push([name, ...args]) }
  runInNewContext(script, {
    URLSearchParams,
    location: { hash: '', search: '', origin: ORIGIN, pathname: '/google-drive-callback', ...address },
    history: { replaceState: step('replaceState') },
    window: { opener: opened ? { postMessage: step('postMessage') } : null, close: step('close') },
  })
  return { response, html, script, steps: JSON.parse(JSON.stringify(steps)) }
}

const cleared = ['replaceState', null, '', '/google-drive-callback']

describe('where Google sends its window back', () => {
  it('runs only its own pinned script, loads nothing and is not stored', async () => {
    const { response, html, script } = await run({})
    expect(html).not.toMatch(/\bsrc=|https?:|<form/i)
    expect(html).toContain('<html lang="de">')
    expect(response.headers.get('content-security-policy')).toBe(
      `default-src 'none'; script-src 'sha256-${createHash('sha256').update(script).digest('base64')}'; base-uri 'none'; frame-ancestors 'none'; form-action 'none'`)
    expect(response.headers.get('cache-control')).toBe('no-store')
    expect(response.headers.get('referrer-policy')).toBe('no-referrer')
  })

  it.each([{ hash: '#state=s&code=4%2Fc&scope=x' }, { search: '?state=s&code=4%2Fc&scope=x' }])('clears the address, answers our own origin only and closes: %o', async (address) => {
    expect((await run(address)).steps).toEqual([
      cleared,
      ['postMessage', { type: GOOGLE_MESSAGE_TYPE, state: 's', code: '4/c', error: null }, ORIGIN],
      ['close'],
    ])
  })

  it('passes a refusal on', async () => {
    expect((await run({ hash: '#error=access_denied&state=s' })).steps[1][1]).toEqual({ type: GOOGLE_MESSAGE_TYPE, state: 's', code: null, error: 'access_denied' })
  })

  it('still clears the address when nobody opened it', async () => {
    expect((await run({ hash: '#state=s&code=c' }, false)).steps).toEqual([cleared, ['close']])
  })
})
