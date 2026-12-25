// @vitest-environment node
import { expect, it } from 'vitest'
import { buildRestoreTool } from '../../scripts/build-restore-tool.mjs'

it('builds one self-contained page that may not use the network', async () => {
  const html: string = await buildRestoreTool()
  const policy = /<meta http-equiv="Content-Security-Policy" content="([^"]*)">/.exec(html)?.[1]
  expect(policy?.split('; ')).toEqual([
    "default-src 'none'", "script-src 'unsafe-inline' 'wasm-unsafe-eval'", "style-src 'unsafe-inline'",
    'connect-src data:', 'worker-src blob:', "form-action 'none'", "base-uri 'none'",
  ])
  expect(html.indexOf(policy!)).toBeLessThan(html.indexOf('<script'))
  // One inline script and nothing loaded from elsewhere.
  expect(html.match(/<script/g)).toHaveLength(1)
  expect(html).toContain('<script>')
  const script = html.slice(html.indexOf('<script>'), html.indexOf('</script>'))
  const markup = html.replace(script, '')
  expect(markup).not.toMatch(/<(?:link|img|iframe|object|embed|base)\b|\s(?:src|href|action)=|@import|url\((?!#)/i)
  expect(script).not.toMatch(/(?:fetch|import|importScripts|open|WebSocket|EventSource|sendBeacon)\(\s*(?:new URL\()?["'`](?:https?|wss?):/i)
}, 30_000)
