import { BackupError, openBackup, restoreFiles, type BackupProblem, type RestoreCounts } from './core'

const PROBLEMS: Record<BackupProblem, string> = {
  'not-a-backup': 'This is not a SilentSuite backup.',
  'newer-format': 'This backup was made by a newer version. Get the newer restore tool.',
  damaged: 'This backup is incomplete or damaged. Try another one.',
  'wrong-password': 'Wrong password. A backup opens with the password you had when it was made.',
  'newer-backup-unusable': 'The newer backup is damaged or from another account.',
}

function byId<T extends HTMLElement>(id: string): T {
  return document.getElementById(id) as T
}

const form = byId<HTMLFormElement>('form')
const fields = byId<HTMLFieldSetElement>('fields')
const file = byId<HTMLInputElement>('file')
const password = byId<HTMLInputElement>('password')
const newer = byId<HTMLInputElement>('newer')
const newerField = byId('newer-field')
const open = byId('open')
const problem = byId('problem')
const result = byId('result')
const counts = byId('counts')
const leftOut = byId('left-out')
const save = byId<HTMLButtonElement>('save')

let archive: Blob | null = null

function plural(count: number, one: string): string {
  return `${count.toLocaleString('en')} ${one}${count === 1 ? '' : 's'}`
}

function clearResult() {
  archive = null
  problem.textContent = ''
  result.hidden = true
}

function showResult(found: RestoreCounts, damaged: number) {
  counts.replaceChildren(...[
    plural(found.events, 'event'), plural(found.tasks, 'task'), plural(found.contacts, 'contact'), plural(found.notes, 'note'),
  ].map((text) => Object.assign(document.createElement('li'), { textContent: text })))
  leftOut.textContent = [
    found.unreadable > 0 ? `${plural(found.unreadable, 'item')} could not be read.` : '',
    damaged > 0 ? `${plural(damaged, 'item')} ${damaged === 1 ? 'was' : 'were'} already damaged on the server.` : '',
    found.other > 0 ? `${plural(found.other, 'app data item')} not included.` : '',
  ].filter(Boolean).join(' ')
  result.hidden = false
  save.focus()
}

async function bytesOf(input: HTMLInputElement): Promise<Uint8Array | undefined> {
  const chosen = input.files?.[0]
  return chosen && new Uint8Array(await chosen.arrayBuffer())
}

form.addEventListener('input', clearResult)

form.addEventListener('submit', async (event) => {
  event.preventDefault()
  clearResult()
  fields.disabled = true
  open.textContent = 'Opening…'
  try {
    const backup = await openBackup((await bytesOf(file))!, password.value, newerField.hidden ? undefined : await bytesOf(newer))
    const restored = await restoreFiles(backup)
    archive = await restored.zip.generateAsync({ type: 'blob', compression: 'STORE', streamFiles: true })
    password.value = ''
    showResult(restored.counts, backup.damaged)
  } catch (error) {
    // Only the error's kind is shown: a message could carry decrypted text.
    problem.textContent = error instanceof BackupError
      ? PROBLEMS[error.problem]
      : 'This backup could not be opened here. Try another browser or computer.'
    if (error instanceof BackupError && error.problem === 'wrong-password') newerField.hidden = false
  } finally {
    fields.disabled = false
    open.textContent = 'Open'
  }
})

save.addEventListener('click', () => {
  if (!archive) return
  const link = document.createElement('a')
  link.href = URL.createObjectURL(archive)
  link.download = 'silentsuite-restore.zip'
  link.click()
  URL.revokeObjectURL(link.href)
})
