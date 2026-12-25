// Opens backup files in the built restore tool, from file:// in the installed Chrome, as a user would, and
// compares the archive it saves: chrome.mjs <silentsuite-restore.html> <folder with cases.json>
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import JSZip from 'jszip'

const CHROME = process.env.CHROME ?? {
  linux: 'google-chrome',
  darwin: '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  win32: `${process.env.ProgramFiles}\\Google\\Chrome\\Application\\chrome.exe`,
}[process.platform]

/** Starts Chrome and returns its DevTools connection. Chrome going away fails whatever is waited for. */
async function startChrome(profile) {
  const chrome = spawn(CHROME, [
    '--headless=new', '--remote-debugging-port=0', `--user-data-dir=${profile}`, '--no-first-run', '--no-default-browser-check',
  ], { stdio: ['ignore', 'ignore', 'pipe'] })
  const address = await new Promise((resolve, reject) => {
    let output = ''
    chrome.on('error', reject)
    chrome.on('exit', (code) => reject(new Error(`Chrome ended with ${code}: ${output}`)))
    chrome.stderr.on('data', (data) => {
      output += data
      const found = /DevTools listening on (ws:\S+)/.exec(output)
      if (found) resolve(found[1])
    })
  })
  const socket = new WebSocket(address)
  await new Promise((resolve, reject) => { socket.onopen = resolve; socket.onerror = reject })

  const waiting = new Set()
  /** Resolves with the first message for which `pick` returns something. */
  const message = (pick) => new Promise((resolve, reject) => waiting.add({ pick, resolve, reject }))
  const fail = (error) => { for (const { reject } of waiting) reject(error); waiting.clear() }
  socket.onclose = () => fail(new Error('Chrome closed the connection'))
  socket.onmessage = ({ data }) => {
    const received = JSON.parse(data)
    if (received.method === 'Inspector.targetCrashed') fail(new Error('The page crashed'))
    for (const entry of waiting) {
      const picked = entry.pick(received)
      if (picked === undefined) continue
      waiting.delete(entry)
      entry.resolve(picked)
    }
  }
  let lastId = 0
  const send = async (method, params = {}, sessionId = undefined) => {
    const id = ++lastId
    const answer = message((received) => (received.id === id ? received : undefined))
    socket.send(JSON.stringify({ id, method, params, sessionId }))
    const { error, result } = await answer
    if (error) throw new Error(`${method}: ${error.message}`)
    return result
  }
  return { send, message, stop: () => chrome.kill() }
}

async function openPage({ send }, file) {
  const { targetId } = await send('Target.createTarget', { url: 'about:blank' })
  const { sessionId } = await send('Target.attachToTarget', { targetId, flatten: true })
  const inPage = async (expression, { returnByValue = true } = {}) => {
    const { result, exceptionDetails } = await send('Runtime.evaluate', {
      expression, returnByValue, awaitPromise: true, userGesture: true,
    }, sessionId)
    if (exceptionDetails) throw new Error(exceptionDetails.exception?.description ?? exceptionDetails.text)
    return returnByValue ? result.value : result.objectId
  }
  await send('Inspector.enable', {}, sessionId)
  await send('Page.enable', {}, sessionId)
  await send('Page.navigate', { url: pathToFileURL(file).href }, sessionId)
  while (!await inPage(`location.protocol === 'file:' && document.readyState === 'complete'`)) { /* still loading */ }
  return {
    inPage,
    choose: async (id, chosen) => {
      const objectId = await inPage(`document.getElementById('${id}')`, { returnByValue: false })
      await send('DOM.setFileInputFiles', { objectId, files: [path.resolve(chosen)] }, sessionId)
    },
    type: async (id, text) => {
      await inPage(`document.getElementById('${id}').select()`)
      await send('Input.insertText', { text }, sessionId)
    },
    close: () => send('Target.closeTarget', { targetId }),
  }
}

/** The most memory any page process had in use, where the system says so. */
async function peakMemory({ send }) {
  if (process.platform !== 'linux') return ''
  const { processInfo } = await send('SystemInfo.getProcessInfo')
  const peaks = processInfo.filter(({ type }) => type === 'renderer')
    .map(({ id }) => Number(/VmHWM:\s+(\d+) kB/.exec(readFileSync(`/proc/${id}/status`, 'utf8'))[1]))
  return `, peak memory ${Math.round(Math.max(...peaks) / 1024)} MiB`
}

async function main() {
  // Node ends without an error when Chrome goes away while nothing waits for it, so success is only set at the end.
  process.exitCode = 1
  const [page, folder] = process.argv.slice(2)
  const cases = JSON.parse(readFileSync(path.join(folder, 'cases.json'), 'utf8'))
  assert.ok(cases.length > 0)
  // Left behind: Chrome still writes to its profile while it ends, and a CI runner is thrown away.
  const temporary = mkdtempSync(path.join(tmpdir(), 'restore-'))
  const chrome = await startChrome(path.join(temporary, 'profile'))
  try {
    console.log(`${(await chrome.send('Browser.getVersion')).product} on ${process.platform}`)
    await chrome.send('Browser.setDownloadBehavior', { behavior: 'allow', downloadPath: temporary, eventsEnabled: true })
    for (const { file, attempts, counts, leftOut, files } of cases) {
      const started = Date.now()
      const { inPage, choose, type, close } = await openPage(chrome, page)
      for (const { password, newer, problem = '' } of attempts) {
        await choose('file', path.join(folder, file))
        if (newer) await choose('newer', path.join(folder, newer))
        await type('password', password)
        const shown = await inPage(`new Promise((resolve) => {
          const text = (id) => document.getElementById(id).textContent
          document.getElementById('open').click()
          const timer = setInterval(() => {
            if (document.getElementById('fields').disabled) return
            clearInterval(timer)
            const result = !document.getElementById('result').hidden
            resolve({
              problem: text('problem'), result, newer: !document.getElementById('newer-field').hidden,
              counts: result ? [...document.querySelectorAll('#counts li')].map((item) => item.textContent) : [],
              leftOut: text('left-out'),
            })
          }, 100)
        })`)
        assert.deepEqual(shown, problem
          ? { problem, result: false, newer: true, counts: [], leftOut: '' }
          : { problem: '', result: true, newer: Boolean(newer), counts, leftOut })
      }

      const saved = chrome.message(({ method, params }) => (
        method === 'Browser.downloadProgress' && params.state !== 'inProgress' ? params.state : undefined
      ))
      await inPage(`document.getElementById('save').click()`)
      assert.equal(await saved, 'completed')
      const download = path.join(temporary, 'silentsuite-restore.zip')
      const zip = await JSZip.loadAsync(readFileSync(download))
      const found = {}
      for (const entry of Object.values(zip.files).filter(({ dir }) => !dir)) {
        found[entry.name] = createHash('sha256').update(await entry.async('nodebuffer')).digest('hex')
      }
      assert.deepEqual(found, files)
      rmSync(download)
      const size = (statSync(path.join(folder, file)).size / 1024 / 1024).toFixed(1)
      const seconds = Math.round((Date.now() - started) / 1000)
      console.log(`${file} (${size} MiB): ${Object.keys(files).length} files as expected in ${seconds} s${await peakMemory(chrome)}`)
      await close()
    }
    process.exitCode = 0
  } finally {
    chrome.stop()
  }
}

main().catch((error) => {
  console.error(error)
  process.exitCode = 1
})
