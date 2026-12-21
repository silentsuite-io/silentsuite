import 'fake-indexeddb/auto'
import { afterEach, beforeEach, expect, it } from 'vitest'
import { useEtebaseStore } from '../../stores/use-etebase-store'
import { queueGuard, resetRealOfflineQueue, TEST_FINGERPRINT } from '../../stores/__tests__/offline-queue-store-test-utils'
import { enqueue, getAll, putKeptEntries, replay, type QueueEntry } from '../offline-queue'
import { ensureEncryptedEnvelope, ensureFingerprint, sealQueuePayload, _resetForTests } from '../data-cache'

const source = 'one'
const target = 'two'
const epoch = () => queueGuard().accountEpoch
const view = () => useEtebaseStore.getState().fetchAllItems('tasks', epoch(), true)
const base = ['changed', 'gone', 'moved', 'copy', 'same-id']

beforeEach(async () => {
  // Synthetic content-bearing entries exercise create/move shapes. Production
  // still refuses to store plaintext in the queue.
  await resetRealOfflineQueue()
  const state = useEtebaseStore.getInitialState()
  useEtebaseStore.setState({
    ...state, account: {}, accountFingerprint: TEST_FINGERPRINT, offlineReplayBlocked: true,
    collections: { ...state.collections, tasks: [{ uid: source }, { uid: target }], contacts: [{ uid: source }] },
    itemCache: new Map(base.map(uid => [uid, { getContent: async () => 'server', etag: 'r', encryptedItem: { lastEtag: 'r' } }])),
    itemTypeMap: new Map(base.map(uid => [uid, 'tasks' as const])),
    itemCollectionMap: new Map(base.map(uid => [uid, uid === 'copy' ? target : source])),
  }, true)
})

afterEach(async () => {
  useEtebaseStore.setState(useEtebaseStore.getInitialState(), true)
  await _resetForTests()
})

it('projects queued and failed work without changing server objects or duplicating a checkpointed move', async () => {
  const task = { collectionType: 'tasks', collectionUid: source } as const
  await enqueue({ ...task, type: 'create', tempId: 'temp', content: 'first' }, queueGuard())
  await enqueue({ ...task, type: 'update', tempId: 'temp', content: 'second' }, queueGuard())
  await enqueue({ ...task, type: 'delete', itemUid: 'gone' }, queueGuard())
  await enqueue({ ...task, type: 'move', itemUid: 'moved', targetCollectionUid: target,
    confirmedTargetUid: 'copy', replayPhase: 'target-confirmed', content: 'destination' }, queueGuard())
  const failed: QueueEntry = { ...task, id: 'failed', createdAt: 1, retryCount: 5, status: 'failed',
    accountFingerprint: TEST_FINGERPRINT, type: 'update', itemUid: 'changed', content: 'retry me' }
  await putKeptEntries([failed], queueGuard())
  await enqueue({ ...task, type: 'delete', itemUid: 'same-id' }, queueGuard('someone else'))

  expect(await view()).toEqual([
    expect.objectContaining({ uid: 'changed', content: 'retry me', revision: null }),
    expect.objectContaining({ uid: 'moved', collectionUid: target, content: 'destination', revision: null }),
    expect.objectContaining({ uid: 'same-id', content: 'server', revision: 'r' }),
    expect.objectContaining({ uid: 'temp', content: 'second', revision: null }),
  ])
  const raw = await useEtebaseStore.getState().fetchAllItems('tasks', epoch())
  expect(raw.map(row => row.uid)).toEqual(base)
  expect(raw.every(row => row.content === 'server' && row.revision === 'r')).toBe(true)
  useEtebaseStore.setState({ accountFingerprint: 'someone else' })
  expect((await view()).map(row => row.uid)).toEqual(base.slice(0, -1))
})

it('opens a sealed favorite only for its own account and item', async () => {
  await ensureFingerprint(TEST_FINGERPRINT, epoch())
  expect(await ensureEncryptedEnvelope(epoch())).toBe(true)
  const sealed = await sealQueuePayload(JSON.stringify({
    v: 1, kind: 'favorite', body: { content: 'favorite' },
    base: { revision: 'r', digest: '0'.repeat(64) }, prior: [],
  }), TEST_FINGERPRINT + '|contacts|original', epoch())
  for (const itemUid of ['original', 'other']) {
    await enqueue({ type: 'sealed-update', collectionType: 'contacts', collectionUid: source, itemUid, sealed: sealed!, rev: 1 }, queueGuard())
  }
  expect(await useEtebaseStore.getState().fetchAllItems('contacts', epoch(), true)).toEqual([
    expect.objectContaining({ uid: 'original', content: 'favorite', revision: null }),
  ])
})

it('keeps the overlay without spending a remote retry if retiring the old base fails', async () => {
  await enqueue({ type: 'delete', collectionType: 'tasks', collectionUid: source, itemUid: 'gone' }, queueGuard())
  await replay(async () => ({
    remoteMutationConfirmed: true,
    beforeAcknowledgement: async () => { throw new Error('storage unavailable') },
  }), queueGuard())
  expect(await getAll(queueGuard())).toMatchObject([{ itemUid: 'gone', retryCount: 0 }])
  expect((await view()).some(row => row.uid === 'gone')).toBe(false)
})
