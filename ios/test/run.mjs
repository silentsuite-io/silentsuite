import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { copyFileSync, existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { startFixtures } from '../../desktop/test/fixtures/start.mjs'
import { APP_ORIGIN, HOSTED_SYNC } from '../../desktop/test/fixtures/origins.mjs'
import { FIXTURE_PASSWORD, lines, second } from '../../desktop/test/lib.mjs'

const [work, device] = process.argv.slice(2)
const evidence = join(process.env.RUNNER_TEMP, 'ios-evidence')
const opt = { work, ca: join(work, 'ca'), python: join(process.env.RUNNER_TEMP, 'ios-venv/bin/python') }
const status = {}
const args = ['-project', 'ios/SilentSuite.xcodeproj', '-scheme', 'SilentSuite',
  '-destination', 'platform=iOS Simulator,id=' + device, '-derivedDataPath', join(work, 'build'),
  '-parallel-testing-enabled', 'NO', 'CODE_SIGNING_ALLOWED=YES', 'CODE_SIGN_IDENTITY=-', 'DEVELOPMENT_TEAM=', 'SWIFT_ACTIVE_COMPILATION_CONDITIONS=IOS_FIXTURE']
const run = (tool, ...argv) => execFileSync(tool, argv, { stdio: 'inherit' })
const log = name => lines(join(work, 'logs', name + '.jsonl'))
const hosted = 'internal-qa-ios-hosted@example.test'

function screenshots(result) {
  const out = result + '-attachments'
  run('xcrun', 'xcresulttool', 'export', 'attachments', '--path', result, '--output-path', out)
  const manifest = JSON.parse(readFileSync(join(out, 'manifest.json')))
  for (const test of manifest) {
    for (const attachment of test.attachments) {
      const match = /^(Login|Calendar)(?:[_.]|$)/.exec(attachment.suggestedHumanReadableName)
      if (match && attachment.exportedFileName.endsWith('.png')) {
        copyFileSync(join(out, attachment.exportedFileName), join(evidence, match[1] + '.png'))
      }
    }
  }
}

function scenario(name, verify) {
  status[name] = false
  const result = join(work, name + '.xcresult')
  const before = log('billing').length
  const start = log('sync-a').length
  try {
    run('xcodebuild', 'test-without-building', ...args, '-only-testing:SilentSuiteUITests/SignIn/test' + name,
      '-resultBundlePath', result)
    const billing = log('billing').slice(before)
    const sync = log('sync-a').slice(start)
    assert(sync.some(e => e.origin === APP_ORIGIN), 'Missing WebKit origin')
    assert(sync.every(e => !e.origin || e.origin === APP_ORIGIN), 'Unexpected sync origin')
    verify(billing, sync)
    if (name === 'Hosted') {
      console.log("Second client verified the encrypted event")
    }
    status[name] = true
  } finally {
    if (name === 'Hosted' && existsSync(result)) {
      const container = execFileSync('xcrun', ['simctl', 'get_app_container', device, 'io.silentsuite.ios', 'data'], { encoding: 'utf8' }).trim()
      const tmp = join(container, 'tmp')
      const reports = readdirSync(tmp).filter(name => /^keychain-[A-F0-9-]+\.txt$/i.test(name))
      assert(reports.length, 'Keychain probe absent')
      for (const name of reports) {
        const report = readFileSync(join(tmp, name), 'utf8')
        if (/^Keychain add=-?\d+ read=-?\d+ match=(true|false) delete=-?\d+$/.test(report)) console.log(report)
      }
      screenshots(result)
      if (status[name]) {
        for (const screen of ['Login', 'Calendar']) assert(existsSync(join(evidence, screen + '.png')))
      }
    }
    // Limit diagnostics to the known test origins and request counts.
    for (const server of ['sync-a', 'sync-b', 'billing']) {
      const rows = log(server)
      console.log(server, 'identity checks', rows.filter(e => e.authenticated && e.path.endsWith('/whoami/')).length, rows.length, 'expected origin', rows.filter(e => e.origin === APP_ORIGIN).length,
        'null origin', rows.filter(e => e.origin === 'null').length)
    }
  }
  run('xcrun', 'simctl', 'uninstall', device, 'io.silentsuite.ios')
}

const fixtures = await startFixtures(opt)
try {
  writeFileSync('ios/SilentSuiteUITests/Fixture.txt', FIXTURE_PASSWORD, { flag: 'wx' })
  second(opt, 'signup', HOSTED_SYNC, hosted)
  run('xcodebuild', 'build-for-testing', '-quiet', ...args)
  const packaged = join(work, 'build/Build/Products/Release-iphonesimulator/SilentSuite.app/WebBundle/manifest.json')
  run('codesign', '--verify', join(packaged, '../..'))
  run('codesign', '--display', '--verbose=2', join(packaged, '../..'))
  const manifest = JSON.parse(readFileSync(packaged))
  assert.equal(manifest.profile, 'ios-store')
  assert.equal(manifest.config, 'fixture')
  scenario('Hosted', (billing, sync) => {
    assert(billing.every(e => e.origin === APP_ORIGIN && !e.cookieNames.length &&
      e.path === '/subscription/summary' && ['OPTIONS', 'POST'].includes(e.method)))
    assert(billing.some(e => e.method === 'OPTIONS'))
    assert(billing.filter(e => e.method === 'POST').length >= 2)
    assert(sync.filter(e => e.path.endsWith('/whoami/') && e.authenticated).length >= 2)
    assert.deepEqual(second(opt, 'find', HOSTED_SYNC, hosted, 'Lunch').matches, ['Lunch'])
  })
} finally {
  writeFileSync(join(evidence, 'status.json'), JSON.stringify(status))
  await fixtures.stop()
}
