// Imported into sw.js (next.config.js importScripts). On activate it removes what earlier
// workers stored and no route uses now, and it keeps the "app-shell" pages of
// pwa-runtime-caching.js current, for a new build and a new language.

// The pages of the "app-shell" route in pwa-runtime-caching.js.
const APP_PAGE = /^\/(?:calendar|contacts|tasks|notes|settings)(?:\/|$)/

function isAppPage(url) {
  return url.origin === self.location.origin && !url.pathname.includes('/api/v1/') && (url.pathname === '/' || APP_PAGE.test(url.pathname))
}

function isHtml(response) {
  return Boolean(response) && (response.headers.get('Content-Type') || '').startsWith('text/html')
}

// Earlier workers kept other origins in "cross-origin" and a sync server on this origin in
// "apis", which the network-only routes now take. "start-url" held next-pwa's copy of the
// start page, which now goes to "app-shell" (next.config.js).
const UNUSED_CACHES = ['cross-origin', 'apis', 'start-url']

// Query values other than Next's own `_rsc`, which names the page data.
function hasQueryValues(url) {
  return [...url.searchParams.keys()].some((key) => key !== '_rsc')
}

// What next-pwa's own caches held that pwa-runtime-caching.js no longer stores there.
// Pages now load through "app-shell" or from the network only, so "pages" keeps no page,
// no entry with a query string and no sync server reply under a base path
// (app/lib/notification-alarms.ts drops those on sign-out too). The page data caches keep
// nothing whose address carries query values.
const DROPPED = {
  pages: (url, html) => html || url.search !== '' || url.pathname.includes('/api/v1/'),
  'pages-rsc': hasQueryValues,
  'pages-rsc-prefetch': hasQueryValues,
}

// Drops the entries of one cache that `drop(url, html)` selects. An entry whose delete
// fails is kept, with its expiration record, until the next activation. Returns the
// entries left and the app pages dropped.
async function dropEntries(name, drop) {
  const kept = new Set()
  const appPages = []
  if (!(await caches.has(name))) return { kept, appPages }
  const cache = await caches.open(name)
  for (const request of await cache.keys()) {
    const url = new URL(request.url)
    const html = isHtml(await cache.match(request).catch(() => null))
    if (!drop(url, html) || !(await cache.delete(request).then(() => true, () => false))) {
      kept.add(request.url)
      continue
    }
    if (url.search === '' && html && isAppPage(url)) appPages.push(url.origin + url.pathname)
  }
  return { kept, appPages }
}

// Deletes the unused caches and the entries above, with their expiration records.
// Returns the app pages dropped.
async function dropUnusedEntries() {
  const kept = new Map(UNUSED_CACHES.map((name) => [name, new Set()]))
  await Promise.all(UNUSED_CACHES.map((name) => caches.delete(name).catch(() => {})))
  const appPages = []
  for (const [name, drop] of Object.entries(DROPPED)) {
    const result = await dropEntries(name, drop).catch(() => null)
    if (!result) continue
    kept.set(name, result.kept)
    appPages.push(...result.appPages)
  }
  await dropExpirationRecords(kept).catch(() => {})
  return appPages
}

// next-pwa's expiration plugin (Workbox) records each stored URL in the IndexedDB
// database "workbox-expiration", store "cache-entries", as { cacheName, url }. For each
// cache name in `kept`, remove its records whose URL is not in kept.get(name). Opening
// never creates the database.
function dropExpirationRecords(kept) {
  if (typeof indexedDB === 'undefined') return Promise.resolve()
  return new Promise((resolve) => {
    const open = indexedDB.open('workbox-expiration')
    open.onupgradeneeded = () => open.transaction.abort()
    open.onerror = () => resolve()
    open.onsuccess = () => {
      const db = open.result
      if (!db.objectStoreNames.contains('cache-entries')) {
        db.close()
        resolve()
        return
      }
      const transaction = db.transaction('cache-entries', 'readwrite')
      transaction.oncomplete = transaction.onerror = transaction.onabort = () => {
        db.close()
        resolve()
      }
      transaction.objectStore('cache-entries').openCursor().onsuccess = (event) => {
        const cursor = event.target.result
        if (!cursor) return
        const { cacheName, url } = cursor.value
        if (kept.has(cacheName) && !kept.get(cacheName).has(url)) cursor.delete()
        cursor.continue()
      }
    }
  })
}

// The pages of this site kept in "app-shell".
async function appShellPages() {
  if (!(await caches.has('app-shell'))) return []
  return (await (await caches.open('app-shell')).keys())
    .map((request) => request.url)
    .filter((url) => isAppPage(new URL(url)) && !new URL(url).search)
}

// Pages in "app-shell" come from an earlier build and would ask for scripts this worker
// no longer caches. Drop them before this worker answers any request. Returns their URLs.
async function dropAppShell() {
  if (!(await caches.has('app-shell'))) return []
  const urls = await appShellPages()
  await caches.delete('app-shell')
  return urls
}

// Fetches a page of this site (no query string) and stores it in "app-shell" with the
// rules of its route: a 200 HTML page of this origin that was not redirected. A worker
// that has learned a newer one replaced it stores nothing. A page prepared before its
// first visit skips the HTTP cache and refuses redirects. Every fetch sends this site's
// cookies: the language cookie (i18n/request.ts) picks the language the page is written
// in, and the browser sends the same cookies when the page is visited.
async function keepPage(url, signal, prepare = false) {
  const response = await fetch(url, prepare
    ? { credentials: 'same-origin', cache: 'no-store', redirect: 'error', signal }
    : { credentials: 'same-origin', signal })
  if (response.status !== 200 || response.type !== 'basic' || response.redirected || !isHtml(response)) return
  const cache = await caches.open('app-shell')
  if (self.serviceWorker && self.serviceWorker.state === 'redundant') return
  await cache.put(url, response)
}

// The renewal of the app pages that the last activation started.
let renewing

self.addEventListener('activate', (event) => {
  // Storage errors must still allow the updated worker to activate. The app pages dropped
  // from "app-shell" and "pages" are then fetched again from this build in the background,
  // so a page that opened offline before the update still does. Activation does not wait
  // for the network: the browser holds back every request until it ends. Instead the
  // worker sends itself a message, whose event keeps it running for up to 10 seconds
  // while the pages arrive.
  event.waitUntil(Promise.all([
    dropUnusedEntries().catch(() => []),
    dropAppShell().catch(() => caches.delete('app-shell').catch(() => {}).then(() => [])),
    self.clients.matchAll({ type: 'window', includeUncontrolled: true }).catch(() => []),
  ]).then(([pages, shell, windows]) => {
    // The first page in a new tab may have loaded before this worker took control.
    const open = windows.map(client => new URL(client.url))
      .filter(url => isAppPage(url) && APP_PAGE.test(url.pathname))
      .map(url => url.origin + url.pathname)
    const urls = [...new Set([...shell, ...pages, ...open])]
    if (urls.length === 0) return
    renewing = Promise.race([
      Promise.all(urls.map(url => keepPage(url).catch(() => {}))),
      new Promise(resolve => setTimeout(resolve, 10000)),
    ])
    self.registration.active?.postMessage({ type: 'RENEWING_APP_SHELL' })
  }))
})

// Moving to a page inside the app asks for the page's RSC data, not for the page, so the
// "app-shell" route never sees it. Fetch such a page once as a whole page, in the
// background and within 10 seconds, so each page opened online also opens offline.
// Prefetches are left alone.
const keeping = new Set()

self.addEventListener('fetch', (event) => {
  const { request } = event
  if (request.method !== 'GET') return
  if (request.headers.has('Next-Router-Prefetch') || request.headers.has('Next-Router-Segment-Prefetch')) return
  const url = new URL(request.url)
  if (!isAppPage(url) || !APP_PAGE.test(url.pathname)) return
  // For a direct visit with query values, fetch a clean document separately.
  if (request.headers.get('RSC') !== '1' && !(request.mode === 'navigate' && url.search)) return
  const page = url.origin + url.pathname
  if (keeping.has(page)) return
  keeping.add(page)
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), 10000)
  event.waitUntil((async () => {
    if (await (await caches.open('app-shell')).match(page)) return
    await keepPage(page, controller.signal)
  })().catch(() => {}).finally(() => {
    clearTimeout(timer)
    keeping.delete(page)
  }))
})

// The language setting (app/(app)/settings/account/language-setting.tsx) changes the
// language the server writes pages in. Fetch the kept pages again, within 10 seconds; a
// page that fails stays as it was.
self.addEventListener('message', (event) => {
  if (event.data?.type === 'RENEWING_APP_SHELL') {
    event.waitUntil(renewing)
    return
  }
  const prepare = event.data?.type === 'PREPARE_OFFLINE_SHELL'
  if (!prepare && event.data?.type !== 'REFRESH_APP_SHELL') return
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), 10000)
  event.waitUntil(appShellPages()
    .then((urls) => {
      // Deep links reuse the query-free shells. Never fetch caller-supplied
      // URLs when preparing pages the user hasn't visited.
      const pages = prepare
        ? ['/calendar', '/tasks', '/contacts', '/notes', '/settings/experimental', '/settings/extras', '/settings/appearance']
          .map(path => self.location.origin + path).filter(url => !urls.includes(url))
        : urls
      return Promise.all(pages.map(url => keepPage(url, controller.signal, prepare).catch(() => {})))
    })
    .then(() => {}, () => {})
    .finally(() => clearTimeout(timer)))
})
