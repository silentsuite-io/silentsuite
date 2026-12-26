import { describe, expect, it } from 'vitest'
import { normalizeServerUrl, withProtocol } from '@/app/lib/server-url'

describe('server URL normalization compatibility', () => {
  it.each([
    ['', ''],
    ['   ', ''],
    ['server.example', 'https://server.example'],
    [' server.example/path/ ', 'https://server.example/path/'],
    ['https://server.example', 'https://server.example'],
    ['http://localhost:9000/base', 'http://localhost:9000/base'],
    ['HTTPS://SERVER.EXAMPLE', 'HTTPS://SERVER.EXAMPLE'],
    ['https://server.example/?bootstrap_token=one-time#part', 'https://server.example/'],
  ])('preserves normalization of %s', (input, expected) => {
    expect(normalizeServerUrl(input)).toBe(expected)
  })

  it('keeps the query for the sign-up request', () => {
    expect(withProtocol(' server.example/?bootstrap_token=one-time ')).toBe('https://server.example/?bootstrap_token=one-time')
  })
})
