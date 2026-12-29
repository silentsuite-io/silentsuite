// Pictures of the web app with the made-up account of the native apps' demo mode, to compare the native
// apps with. Runs in GitHub Actions only: .github/workflows/native-parity-shots.yml. Start it again with
// a push to its branch, `gh run rerun`, or its manual trigger, which can also limit it to some pictures.
//   node capture.mjs <folder with the test certificates> <python with the server's packages> <output folder>
import { randomBytes } from 'node:crypto'
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'

import { SYNC_A, WEB_ORIGIN } from '../../desktop/test/fixtures/origins.mjs'
import { startFixtures } from '../../desktop/test/fixtures/start.mjs'
import { loadPlaywright } from '../../desktop/test/lib.mjs'
import { createAccount, USER } from './account.mjs'
import { measure } from './measure.mjs'
import { empty, signedIn, signedOut } from './states.mjs'

const [ca, python, out] = process.argv.slice(2)
// The native demo takes the date of the computer: set that to this one for the pictures of the apps.
const CLOCK = '2026-12-24T10:05:00+01:00'
const ZONE = 'Europe/Berlin'
const now = Date.parse(CLOCK)
const sizes = [
  { width: 1280, height: 800, scale: 1 },
  { width: 768, height: 800, scale: 1 },
].filter(({ width, scale }) => !process.env.SIZES || process.env.SIZES.split(',').includes(scale === 1 ? `${width}` : `${width}@${scale}x`))
const only = process.env.ONLY && new RegExp(process.env.ONLY)
const password = randomBytes(16).toString('hex')

const pictures = []
const failures = []
const refused = new Set()
const styles = new Map()

mkdirSync(out, { recursive: true })
const work = mkdtempSync(path.join(tmpdir(), 'parity-'))
const fixtures = await startFixtures({ work, ca, python, webApp: true })
const browser = await loadPlaywright().chromium.launch({
  channel: 'chromium',
  // The scroll bars are part of the look. No name but those of the test server leads anywhere.
  ignoreDefaultArgs: ['--hide-scrollbars'],
  args: ['--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE *.ss-fixture.test'],
})

async function openPage({ width, height, scale }) {
  const context = await browser.newContext({
    viewport: { width, height }, deviceScaleFactor: scale, colorScheme: 'light', locale: 'en-US', timezoneId: ZONE,
    serviceWorkers: 'block', ignoreHTTPSErrors: true,
  })
  await context.clock.setFixedTime(now)
  await context.route('**/*', route => {
    const { origin } = new URL(route.request().url())
    if (origin === WEB_ORIGIN) return route.continue()
    refused.add(origin)
    return route.abort()
  })
  await context.routeWebSocket(() => true, socket => {
    refused.add(new URL(socket.url()).origin)
    socket.close()
  })
  const page = await context.newPage()
  page.setDefaultTimeout(15000)
  page.on('pageerror', error => {
    // The app asks for the service worker that is blocked here.
    if (!error.message.includes("reading 'waiting'")) console.log(`page error at ${page.url()}: ${error.message}`)
  })
  return page
}

/** Until nothing loads and the text has stopped changing. */
async function settle(page) {
  await page.waitForFunction(() => document.fonts.status === 'loaded'
    && ![...document.querySelectorAll('.skeleton-shimmer, .animate-spin, [aria-busy=true]')].some(one => one.checkVisibility()))
  let before
  for (let same = 0, tries = 0; same < 2 && tries < 40; tries++) {
    const text = await page.evaluate(() => document.body.innerText)
    same = text === before ? same + 1 : 0
    before = text
    await page.waitForTimeout(150)
  }
}

/** Makes the window so tall that nothing scrolls. Returns whether that changed it. */
async function grow(page, { width, height }) {
  let tall = height
  for (let round = 0; round < 6; round++) {
    const missing = await page.evaluate(() => Math.max(0, ...[...document.querySelectorAll('*')]
      .filter(one => one.checkVisibility() && one.clientHeight > 100
        && (one === document.scrollingElement || /auto|scroll/.test(getComputedStyle(one).overflowY)))
      .map(one => one.scrollHeight - one.clientHeight)))
    if (missing <= 1) break
    tall = Math.min(4000, tall + missing + 8)
    await page.setViewportSize({ width, height: tall })
    await page.waitForTimeout(200)
  }
  return tall > height
}

async function shoot(page, state, size, name, height) {
  for (const theme of ['light', 'dark']) {
    await page.emulateMedia({ colorScheme: theme })
    await page.waitForFunction(dark => document.documentElement.classList.contains('dark') === dark, theme === 'dark')
    await page.waitForTimeout(100)
    await page.evaluate(() => {
      for (const animation of document.getAnimations()) if (animation.effect.getComputedTiming().endTime !== Infinity) animation.finish()
    })
    const stem = `${name}-${theme}-${size.width}`
    const file = `${stem}${size.scale === 1 ? '' : `@${size.scale}x`}.png`
    await page.screenshot({ path: path.join(out, file), animations: 'disabled' })
    const [area, ...rest] = name.split('-')
    const picture = { file, area, state: rest.join('-'), what: state.what, theme, width: size.width, height, scale: size.scale,
      path: new URL(page.url()).pathname }
    if (size.scale === 1) {
      picture.elements = (await page.evaluate(measure)).map(({ style, ...element }) => {
        const key = JSON.stringify(style)
        if (!styles.has(key)) styles.set(key, styles.size)
        return { ...element, style: styles.get(key) }
      })
    } else {
      picture.elementsFrom = `${stem}.png`
    }
    pictures.push(picture)
  }
  await page.emulateMedia({ colorScheme: 'light' })
}

async function capture(page, states, size) {
  for (const state of states) {
    if (size.width === 768 && !['calendar-week', 'calendar-add', 'calendar-rename', 'calendar-picker', 'calendar-month', 'calendar-new', 'calendar-new-all-day', 'calendar-reminders', 'calendar-reminders-all-day', 'calendar-edit', 'calendar-repeat', 'calendar-series-question',
      'contacts-list', 'contacts-detail', 'contacts-edit', 'contacts-edit-structured', 'contacts-edit-more',
      'notes-list', 'notes-filter', 'notes-editor', 'notes-preview', 'notes-move', 'notes-new-menu', 'notes-actions', 'notes-delete',
      'tasks-list', 'tasks-edit', 'tasks-move', 'tasks-open', 'tasks-label-suggestions', 'tasks-label-color', 'signin-form', 'signin-reveal', 'settings-account', 'settings-calendar', 'settings-region', 'settings-appearance', 'settings-security', 'settings-sharing', 'settings-sharing-all', 'settings-import', 'settings-import-guide', 'settings-import-guide-calendar', 'settings-experimental', 'settings-export', 'settings-extras'].includes(state.name)) continue
    if (only && !only.test(state.name)) continue
    try {
      await page.mouse.move(0, 0)
      if (state.path) await page.goto(WEB_ORIGIN + state.path)
      await settle(page)
      await state.open?.(page)
      if (!state.pointer) await page.mouse.move(0, 0)
      await settle(page)
      await shoot(page, state, size, state.name, size.height)
      if (state.whole && size.scale === 1) {
        if (await grow(page, size)) await shoot(page, state, size, `${state.name}-full`, page.viewportSize().height)
        await page.setViewportSize({ width: size.width, height: size.height })
      }
      await state.after?.(page)
      // The final contact removal saves on blur. Let the write settle before navigation.
      if (state.after && state.name.startsWith('contacts-edit-')) await settle(page)
    } catch (error) {
      failures.push({ state: state.name, width: size.width, scale: size.scale, error: error.message.split('\n').slice(0, 6).join('\n') })
      console.log(`${state.name} at ${size.width}@${size.scale}: ${error.message}`)
      mkdirSync(path.join(out, 'failed'), { recursive: true })
      await page.screenshot({ path: path.join(out, 'failed', `${state.name}-${size.width}@${size.scale}x.png`) }).catch(() => {})
      await page.setViewportSize({ width: size.width, height: size.height })
    }
  }
}

async function signIn(page) {
  await page.goto(`${WEB_ORIGIN}/login`)
  await settle(page)
  // Most users have closed the first steps. One picture shows them.
  await page.evaluate(() => localStorage.setItem('silentsuite-onboarding-checklist', '{"dismissed":true}'))
  await page.getByLabel('Email address').fill(USER)
  await page.getByLabel('Password', { exact: true }).fill(password)
  await page.getByRole('button', { name: 'Log in', exact: true }).click()
  await page.waitForURL('**/calendar', { timeout: 60000 })
  await settle(page)
}

async function round(states, size, isSignedIn = true) {
  const page = await openPage(size)
  try {
    if (isSignedIn) await signIn(page)
    await capture(page, states, size)
  } catch (error) {
    failures.push({ state: 'sign in', width: size.width, scale: size.scale, error: error.message })
    console.log(error)
    mkdirSync(path.join(out, 'failed'), { recursive: true })
    await page.screenshot({ path: path.join(out, 'failed', `sign-in-${size.width}@${size.scale}x.png`) }).catch(() => {})
  } finally {
    await page.context().close()
  }
}

try {
  const fill = await createAccount(SYNC_A, password, now, CLOCK.slice(0, 10))
  for (const size of sizes) {
    await round(signedOut, size, false)
    await round(empty, size)
  }
  await fill()
  for (const size of sizes) await round(signedIn, size)
} finally {
  await browser.close()
  await fixtures.stop()
}

const line = value => JSON.stringify(value)
writeFileSync(path.join(out, 'index.json'), `{
"about": ${line('box is x, y, width, height in CSS pixels of the window. in is the index of the surrounding element in the same list. '
    + 'style is the index in styles, with computed values; four values stand for top | right | bottom | left. '
    + 'Pictures at scale 2 have the elements of the picture named in elementsFrom.')},
"webCommit": ${line(process.env.WEB_COMMIT ?? null)},
"clock": ${line(CLOCK)}, "timeZone": ${line(ZONE)}, "locale": "en-US", "account": ${line(USER)},
"browser": ${line(browser.version())},
"failures": ${line(failures)},
"styles": [
${[...styles.keys()].join(',\n')}
],
"pictures": [
${pictures.map(line).join(',\n')}
]
}
`)

console.log(`${pictures.length} pictures, ${failures.length} failures`)
console.log(`refused: ${[...refused].join(', ') || 'nothing'}`)
// The app may not even have tried to reach anything but the test server.
if (failures.length || refused.size || !pictures.length) process.exitCode = 1
