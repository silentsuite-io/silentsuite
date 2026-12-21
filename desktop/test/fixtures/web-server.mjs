// Serve the production web build and preserve the browser Host and Origin when
// forwarding same-origin sync requests. Cross-origin clients contact sync directly.
import { readFileSync } from 'node:fs'
import { createServer, request } from 'node:https'
import { createRequire } from 'node:module'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { SYNC_A, WEB_ORIGIN } from './origins.mjs'

const cert = name => readFileSync(path.join(process.argv[2], name))
const ca = cert('ca.pem')
const web = new URL('../../../apps/web/', import.meta.url)
const next = createRequire(web)('next')
const app = next({ dir: fileURLToPath(web), dev: false })
await app.prepare()
const handle = app.getRequestHandler()
createServer({ cert: cert('leaf.pem'), key: cert('leaf.key') }, (req, res) => {
  if (!req.url.startsWith('/api/v1/')) return handle(req, res)
  const upstream = request(SYNC_A + req.url, { ca, method: req.method, headers: req.headers }, response => {
    res.writeHead(response.statusCode, response.headers)
    response.pipe(res)
  })
  upstream.on('error', () => res.destroy())
  req.pipe(upstream)
}).listen(Number(new URL(WEB_ORIGIN).port), '127.0.0.1')
