import { startFixtures } from './desktop/test/fixtures/start.mjs'
import { HOSTED_SYNC, SYNC_A, HOSTS } from './desktop/test/fixtures/origins.mjs'
import { second } from './desktop/test/lib.mjs'
import { lookup } from 'node:dns/promises'
import { writeFileSync, existsSync } from 'node:fs'
import { resolve } from 'node:path'
import assert from 'node:assert/strict'
import { once } from 'node:events'

const work = resolve(process.argv[2])
const opt = {work, ca: work+'/ca', python:resolve('loopback/python/bin/python3'),
  browserBaseline:true, bundle:resolve('loopback/browser')}
for (const host of HOSTS) {
  const addresses = await lookup(host, {all:true})
  assert(addresses.length && addresses.every(a => a.address === '127.0.0.1'))
}
const user = 'internal-qa-ios-hosted@example.test'
if (process.argv[3] === 'verify') {
  assert.deepEqual(second(opt, 'find', HOSTED_SYNC, user, 'Lunch').matches, ['Lunch'])
  console.log('Second client confirmed one Lunch')
} else {
  const service = await startFixtures(opt)
  try {
    if (!existsSync(work+'/seeded')) {
      second(opt,'signup',HOSTED_SYNC,user)
      second(opt,'signup',SYNC_A,'internal-qa-ios-custom@example.test')
      writeFileSync(work+'/seeded','ok')
    }
    second(opt, 'find', HOSTED_SYNC, user, 'Lunch')
    writeFileSync(work+'/ready','ok')
    console.log('Local fixtures ready')
    await Promise.race([once(process,'SIGTERM'),once(process,'SIGINT')])
  } finally { await service.stop() }
}
