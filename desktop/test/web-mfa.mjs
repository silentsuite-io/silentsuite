import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHmac } from 'node:crypto'
import { mkdirSync, rmSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'
import { SYNC_A, WEB_ORIGIN } from './fixtures/origins.mjs'
import { startFixtures } from './fixtures/start.mjs'
import { FIXTURE_PASSWORD, fixtureEnv, loadPlaywright, options, second } from './lib.mjs'

const { values: opt } = parseArgs({ options })
const checks = {}
let stage
const button = (root, name) => root.getByRole('button', { name, exact: true })

// Read the manual setup key exactly as a user would. Never put it in a locator.
function totp(secret, step) {
  const bits = Array.from(secret.replace(/\s/g, ''), c =>
    'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567'.indexOf(c).toString(2).padStart(5, '0')).join('')
  const key = Buffer.from(bits.match(/.{8}/g).map(byte => parseInt(byte, 2)))
  const counter = Buffer.alloc(8)
  counter.writeBigUInt64BE(BigInt(step))
  const hash = createHmac('sha1', key).update(counter).digest()
  const value = hash.readUInt32BE(hash.at(-1) & 15) & 0x7fffffff
  return String(value % 1000000).padStart(6, '0')
}

async function exercise(page, server, email) {
  const cdp = await page.context().newCDPSession(page)
  await cdp.send('WebAuthn.enable')
  const prompt = page.getByRole('dialog', { name: 'Two-factor authentication' })
  const mfa = page.getByRole('region', { name: 'Two-factor authentication' })
  const keys = page.getByRole('region', { name: 'Security keys' })
  const menu = button(page, 'User menu')
  const security = () => page.locator('nav a[href="/settings/security"]:visible').click()
  const openSettings = async () => {
    await menu.click()
    await page.getByRole('menuitem', { name: 'Account settings' }).click()
    await security()
  }
  async function login() {
    await page.getByLabel('Email address').fill(email)
    await page.getByLabel('Password', { exact: true }).fill(FIXTURE_PASSWORD)
    if (server !== WEB_ORIGIN) {
      await page.getByText('Advanced Settings', { exact: true }).click()
      await page.locator('input[type=url]').fill(server)
    }
    await button(page, 'Log in').click()
  }
  async function signInAgain() {
    await menu.click()
    await page.getByRole('menuitem', { name: 'Log out' }).click()
    await login()
    await prompt.waitFor()
  }
  async function recovery(root, code) {
    await button(root, 'Use a recovery code').click()
    await root.locator('input[autocomplete=one-time-code]').fill(code)
  }

  stage = 'password login and authenticator setup'
  await page.goto(WEB_ORIGIN + '/login')
  await login()
  await openSettings()
  await button(mfa, 'Turn on').click()
  const secret = await mfa.locator('code').innerText()
  const step = Math.floor(Date.now() / 30000)
  await mfa.locator('#mfa-enroll-code').fill(totp(secret, step))
  await button(mfa, 'Continue').click()
  await mfa.getByText('Save your recovery codes').waitFor()
  const codes = await mfa.locator('li').allTextContents()
  assert.equal(codes.length, 10)
  await mfa.getByRole('checkbox').check()
  await button(mfa, 'Done').click()
  await mfa.getByText('Recovery codes left: 10').waitFor()
  assert.equal(await keys.count(), 0)

  stage = 'recovery login before opt-in'
  await signInAgain()
  await recovery(prompt, codes[0])
  await button(prompt, 'Verify').click()
  await openSettings()
  await mfa.getByText('Recovery codes left: 9').waitFor()
  await page.locator('nav a[href="/settings/experimental"]:visible').click()
  const toggle = page.getByRole('switch', { name: 'Security keys' })
  assert.equal(await toggle.isChecked(), false)
  await toggle.check()
  await security()

  const remove = name => button(keys, 'Remove ' + name)
  let authenticatorId
  const names = ['Primary USB', 'Backup USB']
  for (const [index, name] of names.entries()) {
    stage = name + ' registration'
    // Unplug the first device so the second ceremony cannot use its credential.
    if (authenticatorId) await cdp.send('WebAuthn.removeVirtualAuthenticator', { authenticatorId })
    const device = await cdp.send('WebAuthn.addVirtualAuthenticator', {
      options: { protocol: 'ctap2', transport: 'usb', automaticPresenceSimulation: true },
    })
    authenticatorId = device.authenticatorId
    await button(keys, 'Add security key').click()
    await keys.getByLabel('Key name').fill(name)
    await recovery(keys, codes[index + 1])
    await button(keys, 'Continue').click()
    await button(keys, 'Touch your security key').click()
    await remove(name).waitFor()
    if (!index) await keys.getByText(/second key as a backup/).waitFor()

    stage = name + ' login'
    await signInAgain()
    await button(prompt, 'Use a security key').click()
    await openSettings()
    await remove(name).waitFor()
    assert.equal(await keys.getByText(/Last used/).count(), index + 1)
  }

  stage = 'cancel touch and reject reused recovery code'
  await cdp.send('WebAuthn.setAutomaticPresenceSimulation', { authenticatorId, enabled: false })
  await signInAgain()
  let verifies = 0
  page.on('request', req => {
    if (req.method() === 'POST' && req.url() === server + '/api/v1/authentication/mfa/verify/') verifies++
  })
  await button(prompt, 'Use a security key').click()
  await button(prompt, 'Touch your security key').waitFor()
  await recovery(prompt, codes[0])
  await button(prompt, 'Touch your security key').waitFor({ state: 'hidden' })
  assert.equal(verifies, 0)
  await button(prompt, 'Verify').click()
  await prompt.getByText("That code didn't work. Try again.").waitFor()
  assert.equal(verifies, 1)

  stage = 'authenticator fallback'
  // Enrollment consumed its time step. Wait for a fresh one on fast runners, plus a
  // second: a timer can fire just before the boundary and would give the used code again.
  await delay(Math.max(0, (step + 1) * 30000 + 1000 - Date.now()))
  await prompt.locator('#mfa-sign-in-code').fill(totp(secret, Math.floor(Date.now() / 30000)))
  await button(prompt, 'Verify').click()
  await openSettings()
  assert.equal(verifies, 2)

  stage = 'remove both keys'
  await remove(names[0]).click()
  await keys.getByText(/signs out all other devices/).waitFor()
  await button(keys, 'Cancel').click()
  for (const [index, name] of names.entries()) {
    await remove(name).click()
    await keys.getByText(/signs out all other devices/).waitFor()
    await recovery(keys, codes[index + 3])
    await button(keys, 'Confirm').click()
    await button(keys, 'Add security key').waitFor()
    assert.equal(await remove(name).count(), 0)
  }
  await mfa.getByText('Recovery codes left: 5').waitFor()
  await page.reload()
  await button(keys, 'Add security key').waitFor()
  assert.equal(await keys.getByRole('button', { name: /^Remove / }).count(), 0)
}

mkdirSync(opt.work)
// The existing desktop export intentionally excludes browser security settings.
const cwd = fileURLToPath(new URL('../../apps/web/', import.meta.url))
Object.assign(process.env, {
  NODE_ENV: 'production', NEXT_TELEMETRY_DISABLED: '1', NEXT_PUBLIC_SELF_HOSTED: 'true',
  NEXT_PUBLIC_ETEBASE_SERVER_URL: WEB_ORIGIN, NEXT_PUBLIC_SENTRY_DSN: '',
})
execFileSync(process.execPath, ['node_modules/next/dist/bin/next', 'build'], { cwd, stdio: 'inherit' })
const fixtures = await startFixtures({ ...opt, webApp: true })
let browser
try {
  browser = await loadPlaywright(opt['node-modules']).chromium.launch({
    channel: 'chromium', headless: true, chromiumSandbox: true, env: fixtureEnv(opt.home),
  })
  for (const [name, server] of Object.entries({ distinct: SYNC_A, same: WEB_ORIGIN })) {
    checks[name] = { passed: false }
    const page = await browser.newPage({ serviceWorkers: 'block', locale: 'en-US' })
    page.setDefaultTimeout(30000)
    await page.route('**/*', route => [WEB_ORIGIN, server].includes(new URL(route.request().url()).origin)
      ? route.continue() : route.abort())
    try {
      stage = 'fixture signup'
      const email = 'internal-qa-web-' + name + '@example.test'
      assert(second(opt, 'signup', SYNC_A, email).ok)
      await exercise(page, server, email)
      checks[name].passed = true
    } catch {
      // Playwright errors can include filled values or rendered recovery codes.
      throw new Error('Web MFA failed (' + name + ' origin): ' + stage)
    } finally { await page.close() }
  }
} finally {
  try { await browser?.close() } finally { await fixtures.stop() }
  // This suite created an exclusive workspace, including the disposable account DB.
  rmSync(path.join(opt.work, 'sync-a'), { recursive: true })
  writeFileSync(path.join(opt.work, 'web-mfa-results.json'), JSON.stringify(checks))
}
