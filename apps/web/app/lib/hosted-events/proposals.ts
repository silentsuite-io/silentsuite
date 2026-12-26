import { z } from 'zod'
import { openQueuePayload, sealQueuePayload } from '../data-cache'
import { HostedError, type HostedScope, type HostedSession, type HostedSource } from '../hosted-caldav/client'
import { identifier } from '../hosted-caldav/fields'
import { calendarId, expired, stale, type Operation, type Snapshot } from './events'

const receipt = z.object({
  opId: identifier,
  phase: z.enum(['queued', 'dispatched', 'applied', 'conflict', 'denied', 'unsupported', 'unknown']),
  result: z.union([z.object({ resourceId: identifier, version: identifier }),
    z.object({ resourceId: identifier, removed: z.literal(true) })]).nullable(),
})

export type Proposal = {
  body: Operation
  title: string
  phase: 'local' | z.infer<typeof receipt>['phase']
}

const prefix = (session: HostedSession) => 'ss-hosted-edit-v1:' + session.fingerprint + ':'
const keyOf = (session: HostedSession, id: string, proposal: Proposal) => prefix(session) + id + ':' + proposal.body.opId
const aad = (session: HostedSession, key: string) => JSON.stringify([session.origin, session.userId, key])

export function purge(session: HostedSession, keep: string[] = []) {
  const start = prefix(session)
  for (const key of Object.keys(localStorage)) {
    if (key.startsWith(start) && !keep.some(id => key.startsWith(start + id + ':'))) localStorage.removeItem(key)
  }
}

export function forget(session: HostedSession, id: string, proposal: Proposal) {
  localStorage.removeItem(keyOf(session, id, proposal))
}

export async function persist(session: HostedSession, id: string, proposal: Proposal, check: () => void) {
  const key = keyOf(session, id, proposal)
  const previous = localStorage.getItem(key)
  if (proposal.phase !== 'local' && !previous) return
  const sealed = await sealQueuePayload(JSON.stringify(proposal), aad(session, key), session.epoch)
  check()
  if (!sealed) throw new Error('Unlock encrypted storage to save this change.')
  if (localStorage.getItem(key) === previous) localStorage.setItem(key, JSON.stringify(sealed))
}

export async function restore(session: HostedSession, id: string, scope: HostedScope) {
  const proposals: Proposal[] = []
  for (const key of Object.keys(localStorage)) {
    if (!key.startsWith(prefix(session) + id + ':')) continue
    const saved = localStorage.getItem(key)
    if (!saved) continue
    const result = await openQueuePayload(JSON.parse(saved), aad(session, key), session.epoch)
    scope.assertCurrent()
    // Its key ended with an earlier browser session. The calendar must stay usable without this draft.
    // It is not deleted: another open tab may still hold the key.
    if (result.kind === 'unreadable') continue
    if (result.kind !== 'opened') throw new HostedError(0)
    if (result.resealed && localStorage.getItem(key) === saved) localStorage.setItem(key, JSON.stringify(result.resealed))
    proposals.push(JSON.parse(result.plaintext))
  }
  return proposals
}

export function held(p: Proposal) {
  return ['conflict', 'denied', 'unsupported', 'unknown'].includes(p.phase)
}

// Look up the durable receipt first, even for "local". A previous POST may have lost its response.
export async function reconcile(read: HostedScope, write: () => HostedScope, source: HostedSource,
  data: Snapshot, proposal: Proposal): Promise<Proposal['phase']> {
  const { body } = proposal
  const path = '/sources/' + source.sourceId
  let response
  try {
    response = await read.post(path + '/operation-status', { opId: body.opId }, receipt)
  } catch (error) {
    if (!(error instanceof HostedError && error.status === 404)) throw error
    if (proposal.phase !== 'local') return 'unknown'
    read.assertCurrent()
    if (expired(source) || source.epoch !== body.epoch) return 'denied'
    if (stale(source) || data.stale) return 'local'
    if (!source.rights.includes(body.action) || source.atCapacity) return 'denied'
    if (body.action !== 'create') {
      const current = data.members.get(body.resourceId)
      if (!current || current.event.revision !== body.baseVersion) return 'conflict'
      if (current.scheduled || !current.record.meta.capabilities[body.action]) return 'denied'
    }
    try {
      response = await write().post(path + '/operations', body, receipt, 202)
    } catch (failure) {
      if (failure instanceof HostedError) {
        if ([404, 409].includes(failure.status)) return 'conflict'
        if ([400, 413, 422].includes(failure.status)) return 'unsupported'
        if (failure.status === 403) return 'denied'
      }
      throw failure
    }
  }
  if (response.opId !== body.opId || (response.phase === 'applied' && (!response.result ||
      (body.action !== 'create' && response.result.resourceId !== body.resourceId) ||
      ('removed' in response.result) !== (body.action === 'delete')))) throw new HostedError(0)
  return response.phase
}
