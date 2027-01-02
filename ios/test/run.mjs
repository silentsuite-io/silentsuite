import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { copyFileSync, existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { startFixtures } from '../../desktop/test/fixtures/start.mjs'
import { APP_ORIGIN, HOSTED_SYNC, SYNC_A } from '../../desktop/test/fixtures/origins.mjs'
import { FIXTURE_PASSWORD, lines, second } from '../../desktop/test/lib.mjs'

const [work, device] = process.argv.slice(2)
const evidence = join(process.env.RUNNER_TEMP, 'ios-evidence')
const opt = { work, ca: join(work, 'ca'), python: join(process.env.RUNNER_TEMP, 'ios-venv/bin/python') }
const status = {}
const run = (tool, ...argv) => execFileSync(tool, argv, { stdio: 'inherit' })
const log = name => lines(join(work, 'logs', name + '.jsonl'))
const hosted = 'internal-qa-ios-hosted@example.test'

function args(config) {
  return ['-project', 'ios/SilentSuite.xcodeproj', '-scheme', 'SilentSuite',
    '-destination', 'platform=iOS Simulator,id=' + device, '-derivedDataPath', join(work, config),
    '-parallel-testing-enabled', 'NO', ...(config === 'fixture' ? ['SWIFT_ACTIVE_COMPILATION_CONDITIONS=IOS_FIXTURE'] : [])]
}

function build(config) {
  run('xcodebuild', 'build-for-testing', '-quiet', ...args(config))
  const app = join(work, config, 'Build/Products/Release-iphonesimulator/SilentSuite.app')
  run('codesign', '--verify', app)
  run('codesign', '--display', '--verbose=2', app)
  const manifest = JSON.parse(readFileSync(join(app, 'WebBundle/manifest.json')))
  assert.equal(manifest.profile, 'ios-store')
  assert.equal(manifest.config, config)
  for (const path of Object.keys(manifest.files)) {
    assert(!/\/(signup|subscription|pricing|checkout|referral)(\/|$)|\.map$/.test(path), path)
  }
  assert.equal('/corrupt.js' in manifest.files, config === 'fixture')
}

// Only named, synthetic screenshots may leave the runner.
function screenshots(result, names, prefix = '') {
  const out = result + '-attachments'
  if (!existsSync(out)) run('xcrun', 'xcresulttool', 'export', 'attachments', '--path', result, '--output-path', out)
  const manifest = JSON.parse(readFileSync(join(out, 'manifest.json')))
  for (const test of manifest) {
    for (const attachment of test.attachments) {
      const name = attachment.suggestedHumanReadableName.split(/[_.]/)[0]
      if (names.includes(name) && attachment.exportedFileName.endsWith('.png')) {
        copyFileSync(join(out, attachment.exportedFileName), join(evidence, prefix + name + '.png'))
      }
    }
  }
}

function scenario(name, verify, test = name) {
  status[name] = false
  const result = join(work, name + '.xcresult')
  const before = log('billing').length
  const start = log('sync-a').length
  const screens = {
    Hosted: ['Calendar'], Views: ['Contacts', 'Tasks', 'Settings', 'Experimental', 'AppLock', 'Notes'], Production: ['Login', 'Keyboard'],
  }[name] ?? []
  console.log('Testing', name)
  try {
    run('xcodebuild', 'test-without-building', '-quiet', ...args(name === 'Production' ? 'production' : 'fixture'),
      '-only-testing:SilentSuiteUITests/SignIn/test' + test, '-resultBundlePath', result)
  } catch (error) {
    // Keep typed fixture inputs and raw test reports out of the workflow log.
    if (existsSync(result)) {
      const out = result + '-failure-attachments'
      run('xcrun', 'xcresulttool', 'export', 'attachments', '--path', result, '--output-path', out)
      const manifest = JSON.parse(readFileSync(join(out, 'manifest.json')))
      for (const { attachments } of manifest) {
        for (const attachment of attachments) {
          const stage = /^(Recovery|Hosted)Stage-([A-Za-z]+)(?:[_.]|$)/.exec(attachment.suggestedHumanReadableName)
          if (stage && stage[1] === name) console.error(name, 'failed during', stage[2])
        }
      }
      screenshots(result, ['Failure'], name + '-')
    }
    throw error
  } finally {
    if (screens.length && existsSync(result)) screenshots(result, screens)
  }
  for (const screen of screens) assert(existsSync(join(evidence, screen + '.png')), screen)
  const billing = log('billing').slice(before)
  const sync = log('sync-a').slice(start)
  if (name !== 'Production') assert(sync.some(e => e.origin === APP_ORIGIN), 'Missing WebKit origin')
  assert(sync.every(e => !e.origin || e.origin === APP_ORIGIN), 'Unexpected sync origin')
  assert(billing.every(e => e.origin === APP_ORIGIN && !e.cookieNames.length &&
    e.path === '/subscription/summary' && ['OPTIONS', 'POST'].includes(e.method)))
  verify(billing, sync)
  status[name] = true
  if (name !== 'Hosted') run('xcrun', 'simctl', 'uninstall', device, 'io.silentsuite.ios')
}

const noCollections = sync => assert(!sync.some(e => e.path.startsWith('/api/v1/collection/')))
const summary = billing => assert(billing.some(e => e.method === 'POST'))

const fixtures = await startFixtures(opt)
try {
  writeFileSync('ios/SilentSuiteUITests/Fixture.txt', FIXTURE_PASSWORD, { flag: 'wx' })
  second(opt, 'signup', HOSTED_SYNC, hosted)
  second(opt, 'signup', SYNC_A, 'internal-qa-ios-custom@example.test')

  // A real file under the wrong digest exercises the native integrity check.
  const path = 'ios/WebBundle/manifest.json'
  const manifest = JSON.parse(readFileSync(path))
  const sha256 = '0'.repeat(64)
  const asset = 'files/' + sha256 + '.js'
  writeFileSync(join('ios/WebBundle', asset), 'throw Error()', { flag: 'wx' })
  manifest.files['/corrupt.js'] = { asset, sha256, contentType: 'text/javascript' }
  writeFileSync(path, JSON.stringify(manifest))
  build('fixture')
  scenario('Origin', (billing, sync) => {
    assert.equal(billing.length, 0)
    assert(sync.some(e => e.method === 'OPTIONS' && e.origin === APP_ORIGIN))
    assert(log('sync-b').some(e => e.method === 'OPTIONS' && e.origin === APP_ORIGIN))
    assert(!log('sync-b').some(e => e.authenticated))
  })
  scenario('Hosted', (billing, sync) => {
    assert(billing.some(e => e.method === 'OPTIONS'))
    assert(billing.filter(e => e.method === 'POST').length >= 2)
    assert(sync.filter(e => e.path.endsWith('/whoami/') && e.authenticated).length >= 2)
    assert.deepEqual(second(opt, 'find', HOSTED_SYNC, hosted, 'Lunch').matches, ['Lunch'])
    console.log('Second client verified the encrypted event')
  })
  fixtures.changePrincipal(true)
  scenario('Mismatch', (billing, sync) => {
    assert.equal(billing.length, 0)
    noCollections(sync)
  })
  fixtures.changePrincipal(false)
  scenario('Custom', (billing, sync) => {
    assert.equal(billing.length, 0)
    assert(sync.filter(e => e.path.endsWith('/whoami/') && e.authenticated).length >= 2)
    assert(!sync.some(e => e.path.includes('/billing/')))
  })
  scenario('Temporary', summary)
  for (const state of ['unavailable', 'incomplete']) {
    fixtures.setBilling(state)
    scenario(state[0].toUpperCase() + state.slice(1), (billing, sync) => {
      summary(billing)
      noCollections(sync)
    })
  }
  for (const state of ['trialEnded', 'expired']) {
    fixtures.setBilling(state)
    scenario(state, summary, 'ReadOnly')
  }

  fixtures.setBilling('active')
  scenario('Recovery', summary)
  scenario('Views', summary)

  // Rebuild without fixture code or data. Only open the empty sign-in form.
  rmSync('ios/WebBundle', { recursive: true })
  writeFileSync('ios/SilentSuiteUITests/Fixture.txt', '')
  run(process.execPath, 'desktop/build-bundle.mjs', 'production', 'ios/WebBundle', '--ios')
  build('production')
  scenario('Production', (billing, sync) => assert.equal(billing.length + sync.length, 0))
} finally {
  writeFileSync(join(evidence, 'status.json'), JSON.stringify(status))
  await fixtures.stop()
}
