import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { SyncEngine, SyncListingTooLargeError, SyncPageDeferred } from './sync.js';
import type { SyncStatus, SyncChangeEvent, SyncEngineOptions } from './types.js';
import { COLLECTION_TYPE_CALENDAR, COLLECTION_TYPE_TASKS } from './constants.js';

// ── Mock Etebase SDK ──

function createMockItem(uid: string, isDeleted = false) {
  return {
    uid,
    isDeleted,
    getMeta: vi.fn().mockReturnValue({}),
    getContent: vi.fn().mockResolvedValue(new Uint8Array()),
  };
}

function createMockListResponse(
  items: ReturnType<typeof createMockItem>[],
  stoken = 'stoken-1',
  done = true,
) {
  return {
    data: items,
    stoken,
    done,
  };
}

function createMockAccount(listResponse?: ReturnType<typeof createMockListResponse>) {
  const mockItemManager = {
    list: vi.fn().mockResolvedValue(
      listResponse ?? createMockListResponse([]),
    ),
    fetch: vi.fn(),
    create: vi.fn(),
    batch: vi.fn(),
    transaction: vi.fn(),
  };

  const mockCollection = {
    uid: 'col-1',
    getMeta: vi.fn().mockReturnValue({}),
    getContent: vi.fn().mockResolvedValue(new Uint8Array()),
  };

  const mockCollectionManager = {
    fetch: vi.fn().mockResolvedValue(mockCollection),
    getItemManager: vi.fn().mockReturnValue(mockItemManager),
    list: vi.fn(),
    create: vi.fn(),
    upload: vi.fn(),
  };

  const account = {
    getCollectionManager: vi.fn().mockReturnValue(mockCollectionManager),
    save: vi.fn().mockResolvedValue('session-data'),
    logout: vi.fn().mockResolvedValue(undefined),
  };

  return { account, mockCollectionManager, mockItemManager, mockCollection };
}

function defaultOptions(overrides?: Partial<SyncEngineOptions>): SyncEngineOptions {
  return {
    serverUrl: 'https://etebase.example.com',
    pollIntervalMs: 60_000, // Long poll interval to avoid triggering in tests
    maxReconnectDelayMs: 30_000,
    enableOfflineQueue: true,
    ...overrides,
  };
}

// ── Tests ──

describe('SyncEngine', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('delivers an edit just after a completed poll on the next default tick while both clients stay open', async () => {
    const sender = createMockAccount();
    const receiver = createMockAccount();
    const engine = new SyncEngine({ serverUrl: 'https://etebase.example.com' });
    engine.trackCollection(COLLECTION_TYPE_CALENDAR, 'col-1');
    const changed = vi.fn();
    engine.onChange(changed);
    sender.mockItemManager.batch.mockImplementation(async items => {
      receiver.mockItemManager.list.mockResolvedValue(createMockListResponse(items, 'stoken-2'));
    });
    try {
      // @ts-expect-error - partial SDK fixture
      await engine.start(receiver.account);
      await vi.advanceTimersByTimeAsync(1);
      await sender.mockItemManager.batch([createMockItem('edit')]);
      const acknowledged = Date.now();
      await vi.advanceTimersByTimeAsync(29_998);
      expect(changed).not.toHaveBeenCalled();
      expect(receiver.mockItemManager.list).toHaveBeenCalledOnce();
      await vi.advanceTimersByTimeAsync(1);
      expect(changed).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
        itemUids: ['edit'], timestamp: acknowledged + 29_999,
      }));
      expect(receiver.mockItemManager.list).toHaveBeenCalledTimes(2);
    } finally {
      engine.stop();
    }
  });

  // ── Construction ──

  it('records terminal poll outcomes once and hands the inner result to the manual refresh', async () => {
    const { account, mockItemManager, mockCollectionManager } = createMockAccount();
    const pollResult = vi.fn();
    const initialResult = vi.fn();
    const engine = new SyncEngine(defaultOptions(), pollResult);
    engine.trackCollection(COLLECTION_TYPE_CALENDAR, 'col-1');
    mockCollectionManager.fetch.mockRejectedValueOnce(new Error('offline'));
    // @ts-expect-error - partial SDK fixture
    await engine.start(account, initialResult);
    expect(initialResult).toHaveBeenCalledExactlyOnceWith(false);
    for (let attempt = 0; attempt < 2; attempt++) {
      mockItemManager.list.mockRejectedValueOnce(new Error('offline'));
      await engine.syncNow();
    }
    const manual = vi.fn();
    mockItemManager.list.mockRejectedValueOnce(new Error('offline'));
    await engine.syncNow(manual);
    expect(manual).toHaveBeenCalledExactlyOnceWith(false);
    await engine.syncNow();
    expect(pollResult.mock.calls).toEqual([[false], [false], [true]]);
    expect(engine.getStatus()).toBe('synced');
    engine.stop();
  });

  it('fails a stalled contacts metadata or list read after its timeout and recovers on the backoff poll', async () => {
    const { account, mockItemManager, mockCollectionManager } = createMockAccount();
    const pollResult = vi.fn();
    const initialResult = vi.fn();
    const engine = new SyncEngine(defaultOptions({ readTimeoutsMs: { 'etebase.vcard': 30_000 } }), pollResult);
    engine.trackCollection('etebase.vcard', 'col-1');
    let releaseLate!: (value: ReturnType<typeof createMockListResponse>) => void;
    mockItemManager.list.mockReturnValueOnce(new Promise((resolve) => { releaseLate = resolve; }));
    // @ts-expect-error - partial SDK fixture
    const started = engine.start(account, initialResult);
    await vi.advanceTimersByTimeAsync(29_999);
    expect(initialResult).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    await started;
    expect(initialResult).toHaveBeenCalledExactlyOnceWith(false);
    expect(engine.getStatus()).toBe('error');

    // The late page is ignored; handleSyncError's first backoff poll reads again and recovers.
    releaseLate(createMockListResponse([createMockItem('late')]));
    mockCollectionManager.fetch.mockReturnValueOnce(new Promise(() => {}));
    await vi.advanceTimersByTimeAsync(1_000 + 30_000);
    expect(pollResult).toHaveBeenLastCalledWith(false);
    expect(engine.getStatus()).toBe('error');
    await vi.advanceTimersByTimeAsync(2_000);
    expect(pollResult).toHaveBeenLastCalledWith(true);
    expect(engine.getStatus()).toBe('synced');
    engine.stop();
  });

  it('backs off a failing contacts collection while a healthy sibling keeps the normal cadence', async () => {
    const meta = { getMeta: vi.fn().mockReturnValue({}), getContent: vi.fn().mockResolvedValue(new Uint8Array()) };
    const contactsFetch = vi.fn<() => Promise<unknown>>(() => Promise.reject(Object.assign(new Error('offline'), { name: 'NetworkError' })));
    const calendarFetch = vi.fn(async () => ({ uid: 'cal', stoken: 's', ...meta }));
    const list = vi.fn().mockResolvedValue(createMockListResponse([]));
    const account = {
      getCollectionManager: () => ({
        fetch: (uid: string) => uid === 'cal' ? calendarFetch() : contactsFetch(),
        getItemManager: () => ({ list }),
      }),
    };
    const pollResult = vi.fn();
    const engine = new SyncEngine(defaultOptions({ pollIntervalMs: 30_000, readTimeoutsMs: { 'etebase.vcard': 30_000 } }), pollResult);
    engine.trackCollection(COLLECTION_TYPE_CALENDAR, 'cal');
    engine.trackCollection('etebase.vcard', 'con');
    // @ts-expect-error - partial SDK fixture
    await engine.start(account);
    expect(contactsFetch).toHaveBeenCalledTimes(1);

    // Contacts retry after 30 s, then 60 s, then 120 s; the calendar is read on every poll.
    const contactsReadsAt: number[] = [];
    for (let poll = 1; poll <= 7; poll++) {
      const before = contactsFetch.mock.calls.length;
      await vi.advanceTimersByTimeAsync(30_000);
      if (contactsFetch.mock.calls.length > before) contactsReadsAt.push(poll);
    }
    expect(calendarFetch).toHaveBeenCalledTimes(8);
    expect(contactsReadsAt).toEqual([1, 3, 7]);
    expect(pollResult).toHaveBeenLastCalledWith(false);

    // A stalled read also counts as a failure (8 min delay is capped at 5 min, 10 polls).
    contactsFetch.mockImplementationOnce(() => new Promise(() => {}));
    const stalled = engine.syncNow();
    await vi.advanceTimersByTimeAsync(30_000);
    await stalled;
    // Manual sync bypassed the wait above, timed out after 30 s, and backed off again.
    expect(contactsFetch).toHaveBeenCalledTimes(5);
    const healthyBefore = calendarFetch.mock.calls.length;
    await vi.advanceTimersByTimeAsync(4 * 30_000);
    expect(contactsFetch).toHaveBeenCalledTimes(5);
    expect(calendarFetch.mock.calls.length).toBe(healthyBefore + 4);

    // Manual Retry reads at once; a success resets the backoff to the normal cadence.
    contactsFetch.mockImplementation(async () => ({ uid: 'con', stoken: 'c', ...meta }));
    await engine.syncNow();
    expect(contactsFetch).toHaveBeenCalledTimes(6);
    expect(pollResult).toHaveBeenLastCalledWith(true);
    await vi.advanceTimersByTimeAsync(2 * 30_000);
    expect(contactsFetch).toHaveBeenCalledTimes(8);
    expect(engine.getStatus()).toBe('synced');
    engine.stop();
  });

  it('keeps a held contacts retry and the single poll timer across a foreground return', async () => {
    const meta = { getMeta: vi.fn().mockReturnValue({}), getContent: vi.fn().mockResolvedValue(new Uint8Array()) };
    const contactsFetch = vi.fn<() => Promise<unknown>>(() => Promise.reject(Object.assign(new Error('offline'), { name: 'NetworkError' })));
    const calendarFetch = vi.fn(async () => ({ uid: 'cal', stoken: 's', ...meta }));
    const account = {
      getCollectionManager: () => ({
        fetch: (uid: string) => uid === 'cal' ? calendarFetch() : contactsFetch(),
        getItemManager: () => ({ list: vi.fn().mockResolvedValue(createMockListResponse([])) }),
      }),
    };
    const engine = new SyncEngine(defaultOptions({ pollIntervalMs: 30_000, readTimeoutsMs: { 'etebase.vcard': 30_000 } }));
    engine.trackCollection(COLLECTION_TYPE_CALENDAR, 'cal');
    engine.trackCollection('etebase.vcard', 'con');
    const startedAt = Date.now();
    try {
      // @ts-expect-error - partial SDK fixture
      await engine.start(account);
      await vi.advanceTimersByTimeAsync(30_000);
      // Two contacts failures beside a healthy calendar: the next contacts read waits until 90 s.
      expect(contactsFetch).toHaveBeenCalledTimes(2);
      expect(calendarFetch).toHaveBeenCalledTimes(2);
      expect(vi.getTimerCount()).toBe(1);

      // The tab was hidden: wall time moves past the poll interval while the timer is throttled.
      vi.setSystemTime(Date.now() + 31_000);
      // Same gate as the provider's foreground return before simulateSyncCycle('foreground').
      expect(await engine.waitForStalePoll()).toBe(true);
      expect(engine.canCatchUp()).toBe(true);
      await engine.syncOnReturn();

      // At 61 s the contacts read is still held until 90 s.
      expect(Date.now() - startedAt).toBe(61_000);
      expect(calendarFetch).toHaveBeenCalledTimes(3);
      const contactsAt61 = contactsFetch.mock.calls.length;
      expect.soft(contactsFetch).toHaveBeenCalledTimes(2); // hold survives the foreground catch-up
      expect(vi.getTimerCount()).toBe(1); // no second poll timer

      // Returning replaces the timer. The next tick at 91 s is the
      // first eligible poll at or after 90 s. Exactly one contacts read resumes there,
      // so a hold that never lifts cannot pass.
      const calendarBefore = calendarFetch.mock.calls.length;
      await vi.advanceTimersByTimeAsync(30_000);
      expect(Date.now() - startedAt).toBe(91_000);
      expect(contactsFetch.mock.calls.length).toBe(contactsAt61 + 1);
      expect(contactsFetch).toHaveBeenCalledTimes(3);
      expect(calendarFetch.mock.calls.length).toBe(calendarBefore + 1);
      expect(vi.getTimerCount()).toBe(1);
    } finally {
      engine.stop();
    }
  });

  it('slows grouped contacts reads during a total outage, keeps manual Retry, and resets on success', async () => {
    const { account, mockCollectionManager } = createMockAccount();
    const fetch = mockCollectionManager.fetch.mockRejectedValue(new Error('offline'));
    const reads = (uid: string) => fetch.mock.calls.filter(([id]) => id === uid).length;
    const publish = vi.fn();
    const domainSnapshotApplied = vi.fn();
    const pollResult = vi.fn();
    const engine = new SyncEngine(defaultOptions({
      pollIntervalMs: 30_000, readTimeoutsMs: { 'etebase.vcard': 30_000 },
    }), pollResult, {
      begin: () => async () => ({ check: vi.fn(), publish }),
      domainSnapshotApplied,
      needsDomainSnapshot: () => true,
    });
    engine.trackCollection(COLLECTION_TYPE_CALENDAR, 'cal');
    engine.trackCollection('etebase.vcard', 'con');
    try {
      // @ts-expect-error - partial SDK fixture
      await engine.start(account);
      // Five scheduled checks in two minutes read contacts at 0, 30 and 90 s only.
      const contactsReads = [reads('con')];
      for (let poll = 1; poll <= 4; poll++) {
        await vi.advanceTimersByTimeAsync(30_000);
        contactsReads.push(reads('con'));
      }
      expect(contactsReads).toEqual([1, 2, 2, 3, 3]);
      expect(reads('cal')).toBe(5);
      expect(pollResult).toHaveBeenLastCalledWith(false);
      expect(publish).not.toHaveBeenCalled();
      expect(domainSnapshotApplied).not.toHaveBeenCalled();

      // Manual Retry reads the held contacts at once.
      await engine.syncNow();
      expect(reads('con')).toBe(4);

      // A successful read publishes both domains and returns contacts to the normal cadence.
      fetch.mockImplementation(async (uid: string) => ({ uid, stoken: 's', getMeta: () => ({}), getContent: async () => new Uint8Array() }));
      await engine.syncNow();
      expect(reads('con')).toBe(5);
      expect(pollResult).toHaveBeenLastCalledWith(true);
      expect(domainSnapshotApplied).toHaveBeenCalledWith('etebase.vcard');
      fetch.mockRejectedValue(new Error('offline'));
      await vi.advanceTimersByTimeAsync(30_000);
      expect(reads('con')).toBe(6);
      await vi.advanceTimersByTimeAsync(30_000);
      expect(reads('con')).toBe(7);
    } finally {
      engine.stop();
    }
  });

  it('holds no failing contacts read when every ungrouped collection failed, leaving the reconnect backoff in charge', async () => {
    const contactsFetch = vi.fn(() => Promise.reject(Object.assign(new Error('offline'), { name: 'NetworkError' })));
    const calendarFetch = vi.fn(() => Promise.reject(Object.assign(new Error('offline'), { name: 'NetworkError' })));
    const account = {
      getCollectionManager: () => ({
        fetch: (uid: string) => uid === 'cal' ? calendarFetch() : contactsFetch(),
        getItemManager: () => ({ list: vi.fn() }),
      }),
    };
    const engine = new SyncEngine(defaultOptions({ pollIntervalMs: 30_000, readTimeoutsMs: { 'etebase.vcard': 30_000 } }));
    engine.trackCollection(COLLECTION_TYPE_CALENDAR, 'cal');
    engine.trackCollection('etebase.vcard', 'con');
    // @ts-expect-error - partial SDK fixture
    await engine.start(account);
    expect(engine.getStatus()).toBe('error');
    // handleSyncError retries after 1 s and 2 s; contacts are read every time.
    await vi.advanceTimersByTimeAsync(1_000);
    await vi.advanceTimersByTimeAsync(2_000);
    expect(calendarFetch).toHaveBeenCalledTimes(3);
    expect(contactsFetch).toHaveBeenCalledTimes(3);
    engine.stop();
  });

  it('skips a held address book group whole, publishing none of its staged siblings', async () => {
    const meta = { getMeta: vi.fn().mockReturnValue({}), getContent: vi.fn().mockResolvedValue(new Uint8Array()) };
    const failing = vi.fn<() => Promise<unknown>>(() => Promise.reject(Object.assign(new Error('offline'), { name: 'NetworkError' })));
    const fetches: Record<string, () => Promise<unknown>> = {
      cal: async () => ({ uid: 'cal', stoken: 's', ...meta }),
      book1: async () => ({ uid: 'book1', stoken: 'b', ...meta }),
      book2: failing,
    };
    const fetchSpy = vi.fn((uid: string) => fetches[uid]!());
    const account = {
      getCollectionManager: () => ({ fetch: fetchSpy, getItemManager: () => ({ list: vi.fn().mockResolvedValue(createMockListResponse([])) }) }),
    };
    const begin = vi.fn((_type: string, _uid: string) => async () => ({ check: vi.fn(), publish: vi.fn() }));
    const domainSnapshotApplied = vi.fn();
    const engine = new SyncEngine(defaultOptions({ pollIntervalMs: 30_000, readTimeoutsMs: { 'etebase.vcard': 30_000 } }), undefined, {
      begin, domainSnapshotApplied, needsDomainSnapshot: (type: string) => type === 'etebase.vcard',
    } as never);
    engine.trackCollection(COLLECTION_TYPE_CALENDAR, 'cal');
    engine.trackCollection('etebase.vcard', 'book1');
    engine.trackCollection('etebase.vcard', 'book2');
    // @ts-expect-error - partial SDK fixture
    await engine.start(account);
    expect(domainSnapshotApplied).not.toHaveBeenCalledWith('etebase.vcard');
    const bookReads = () => fetchSpy.mock.calls.filter(([uid]) => uid !== 'cal').length;
    // The first retry comes one poll later and fails again, doubling the hold to 60 s.
    await vi.advanceTimersByTimeAsync(30_000);
    const readsAfterFailure = bookReads();
    expect(readsAfterFailure).toBe(4);

    // The next timer poll holds book2, so book1 is not read or staged either.
    begin.mockClear();
    await vi.advanceTimersByTimeAsync(30_000);
    expect(bookReads()).toBe(readsAfterFailure);
    expect(fetchSpy.mock.calls.filter(([uid]) => uid === 'cal').length).toBeGreaterThan(1);
    expect(begin).not.toHaveBeenCalledWith('etebase.vcard', expect.anything());
    expect(domainSnapshotApplied).not.toHaveBeenCalledWith('etebase.vcard');
    engine.stop();
  });

  it('hands the first failure of a stage to the consumer so it can classify it', async () => {
    const { account, mockItemManager } = createMockAccount();
    const failure = Object.assign(new Error('503 private text'), { name: 'TemporaryServerError', status: 503 });
    mockItemManager.list.mockRejectedValueOnce(failure);
    const observeStage = vi.fn();
    const engine = new SyncEngine(defaultOptions(), undefined, { begin: () => undefined, observeStage });
    engine.trackCollection(COLLECTION_TYPE_CALENDAR, 'col-1');
    engine.setStoken('col-1', 'prior');
    // @ts-expect-error - partial SDK fixture
    await engine.start(account, vi.fn());
    expect(observeStage).toHaveBeenCalledWith(COLLECTION_TYPE_CALENDAR, 'download', false, expect.any(Number), failure);
    observeStage.mockClear();
    await engine.syncNow();
    expect(observeStage.mock.calls.every(([, , succeeded, , error]) => succeeded && error === undefined)).toBe(true);
    engine.stop();
  });

  it('limits requests across ordinary reads and a larger staged group', async () => {
    const { account, mockCollectionManager, mockItemManager } = createMockAccount();
    let active = 0;
    let peak = 0;
    async function read<T>(result: T): Promise<T> {
      peak = Math.max(peak, ++active);
      await Promise.resolve();
      active--;
      return result;
    }
    mockCollectionManager.fetch.mockImplementation((uid: string) => read({ uid, stoken: 'metadata' }));
    mockItemManager.list.mockImplementation(() => read(createMockListResponse([])));
    const applied = vi.fn();
    const engine = new SyncEngine(defaultOptions(), undefined, {
      begin: () => async () => ({ check: vi.fn(), publish: vi.fn() }),
      needsDomainSnapshot: type => type === COLLECTION_TYPE_CALENDAR,
      domainSnapshotApplied: applied,
    });
    for (let i = 0; i < 12; i++) {
      engine.trackCollection(i < 7 ? COLLECTION_TYPE_CALENDAR : COLLECTION_TYPE_TASKS, String(i));
    }
    // @ts-expect-error - partial SDK fixture
    await engine.start(account);
    expect(peak).toBe(4);
    expect(mockItemManager.list).toHaveBeenCalledTimes(12);
    expect(applied).toHaveBeenCalledWith(COLLECTION_TYPE_CALENDAR);
    engine.stop();
  });

  it('abandons a listing that reaches maxListPages before anything of it is applied', async () => {
    const { account, mockCollectionManager, mockItemManager } = createMockAccount();
    mockCollectionManager.fetch.mockResolvedValue({ uid: 'col-1', stoken: 'metadata' });
    let page = 0;
    mockItemManager.list.mockImplementation(async () => createMockListResponse([createMockItem(`item-${page}`)], `cursor-${++page}`, false));
    const apply = vi.fn(async () => ({ check: vi.fn(), publish: vi.fn() }));
    const accepted = vi.fn();
    const observeStage = vi.fn();
    const engine = new SyncEngine(defaultOptions({ maxListPages: 3 }), undefined, {
      begin: () => apply, accepted, observeStage, owns: () => true,
    });
    engine.trackCollection(COLLECTION_TYPE_CALENDAR, 'col-1');
    engine.setStoken('col-1', 'kept-cursor');
    // @ts-expect-error - partial SDK fixture
    await engine.start(account);
    // The third page still says "not done": a fourth would be needed, so nothing is applied.
    expect(mockItemManager.list).toHaveBeenCalledTimes(3);
    expect(apply).not.toHaveBeenCalled();
    expect(accepted).not.toHaveBeenCalled();
    expect(engine.getStoken('col-1')).toBe('kept-cursor');
    expect(observeStage).toHaveBeenCalledWith(COLLECTION_TYPE_CALENDAR, 'download', false, expect.any(Number), expect.any(SyncListingTooLargeError));
    engine.stop();
  });

  it('uses a fresh metadata match only for scheduled deltas and still reports empty pages', async () => {
    const { account, mockCollectionManager, mockItemManager } = createMockAccount();
    const collection = { uid: 'col-1', stoken: 'metadata' };
    mockCollectionManager.fetch.mockResolvedValue(collection);
    const accepted = vi.fn();
    const observeStage = vi.fn();
    const engine = new SyncEngine(defaultOptions(), undefined, {
      begin: () => async () => ({ check: vi.fn(), publish: vi.fn() }),
      accepted, observeStage, owns: () => true,
    });
    engine.trackCollection(COLLECTION_TYPE_CALENDAR, collection.uid);
    engine.setStoken(collection.uid, 'metadata');
    // @ts-expect-error - partial SDK fixture
    await engine.start(account);
    accepted.mockClear();
    observeStage.mockClear();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(mockCollectionManager.fetch).toHaveBeenCalledTimes(2);
    expect(mockItemManager.list).toHaveBeenCalledTimes(1);
    expect(accepted).toHaveBeenCalledWith(COLLECTION_TYPE_CALENDAR, [{
      collection, items: [], previous: 'stoken-1', next: 'stoken-1', done: true, snapshot: false,
    }], false);
    expect(observeStage.mock.calls.map(([, stage, ok]) => [stage, ok])).toEqual([['download', true], ['apply', true]]);
    collection.stoken = 'changed';
    await vi.advanceTimersByTimeAsync(60_000);
    expect(mockItemManager.list).toHaveBeenCalledTimes(2);
    await engine.syncNow();
    expect(mockItemManager.list).toHaveBeenCalledTimes(3);
    await engine.refreshSnapshots();
    expect(mockItemManager.list).toHaveBeenCalledTimes(4);
    expect(mockItemManager.list).toHaveBeenLastCalledWith({ stoken: undefined });
    engine.stop();
  });

  it('uses scheduled read rules on return and replaces the old timer without delaying manual Retry', async () => {
    const { account, mockCollectionManager, mockItemManager } = createMockAccount();
    mockCollectionManager.fetch.mockResolvedValue({ uid: 'col-1', stoken: 'metadata' });
    const engine = new SyncEngine(defaultOptions({ pollIntervalMs: 30_000 }));
    engine.trackCollection(COLLECTION_TYPE_CALENDAR, 'col-1');
    // @ts-expect-error - partial SDK fixture
    await engine.start(account);
    await vi.advanceTimersByTimeAsync(29_999);
    vi.setSystemTime(Date.now() + 1_001);
    expect(await engine.waitForStalePoll()).toBe(true);
    await engine.syncOnReturn();
    expect(mockCollectionManager.fetch).toHaveBeenCalledTimes(2);
    expect(mockItemManager.list).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(1);
    await vi.advanceTimersByTimeAsync(29_999);
    expect(mockCollectionManager.fetch).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(1);
    expect(mockCollectionManager.fetch).toHaveBeenCalledTimes(3);
    expect(vi.getTimerCount()).toBe(1);
    await engine.syncNow();
    expect(mockItemManager.list).toHaveBeenCalledTimes(2);
    engine.stop();
  });

  it('retries incomplete lists and keeps listing when metadata has no token', async () => {
    const { account, mockCollectionManager, mockItemManager } = createMockAccount();
    mockCollectionManager.fetch.mockResolvedValue({ uid: 'col-1', stoken: 'metadata' });
    mockItemManager.list.mockResolvedValueOnce(createMockListResponse([], 'partial', false))
      .mockRejectedValueOnce(new Error('offline'));
    const engine = new SyncEngine(defaultOptions());
    engine.trackCollection(COLLECTION_TYPE_CALENDAR, 'col-1');
    // @ts-expect-error - partial SDK fixture
    await engine.start(account);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(mockItemManager.list).toHaveBeenCalledTimes(3);
    mockCollectionManager.fetch.mockResolvedValue({ uid: 'col-1', stoken: null });
    await vi.advanceTimersByTimeAsync(120_000);
    expect(mockItemManager.list).toHaveBeenCalledTimes(5);
    engine.stop();
  });

  describe('constructor', () => {
    it('sets default options', () => {
      const engine = new SyncEngine({ serverUrl: 'https://example.com' });

      expect(engine.options.serverUrl).toBe('https://example.com');
      expect(engine.options.pollIntervalMs).toBe(30_000);
      expect(engine.options.maxReconnectDelayMs).toBe(30_000);
      expect(engine.options.enableOfflineQueue).toBe(true);
    });

    it('allows overriding options', () => {
      const engine = new SyncEngine({
        serverUrl: 'https://example.com',
        pollIntervalMs: 5_000,
        maxReconnectDelayMs: 10_000,
        enableOfflineQueue: false,
      });

      expect(engine.options.pollIntervalMs).toBe(5_000);
      expect(engine.options.maxReconnectDelayMs).toBe(10_000);
      expect(engine.options.enableOfflineQueue).toBe(false);
    });

    it('starts with offline status', () => {
      const engine = new SyncEngine(defaultOptions());
      expect(engine.getStatus()).toBe('offline');
    });
  });

  // ── Event emission ──

  describe('event emission', () => {
    it('emits change events when items are synced', async () => {
      const items = [createMockItem('item-1'), createMockItem('item-2')];
      const { account } = createMockAccount(createMockListResponse(items));

      const engine = new SyncEngine(defaultOptions());
      engine.trackCollection(COLLECTION_TYPE_CALENDAR, 'col-1');

      const changes: SyncChangeEvent[] = [];
      engine.onChange((event) => changes.push(event));

      // @ts-expect-error - mock account doesn't fully implement Etebase.Account
      await engine.start(account);

      expect(changes).toHaveLength(1);
      expect(changes[0]!.collectionType).toBe(COLLECTION_TYPE_CALENDAR);
      expect(changes[0]!.collectionUid).toBe('col-1');
      expect(changes[0]!.itemUids).toEqual(['item-1', 'item-2']);
      expect(changes[0]!.changeType).toBe('updated');
      expect(changes[0]!.timestamp).toBeGreaterThan(0);

      engine.stop();
    });

    it('emits separate events for updated and deleted items', async () => {
      const items = [
        createMockItem('item-1', false),
        createMockItem('item-2', true),
        createMockItem('item-3', false),
      ];
      const { account } = createMockAccount(createMockListResponse(items));

      const engine = new SyncEngine(defaultOptions());
      engine.trackCollection(COLLECTION_TYPE_CALENDAR, 'col-1');

      const changes: SyncChangeEvent[] = [];
      engine.onChange((event) => changes.push(event));

      // @ts-expect-error - mock account doesn't fully implement Etebase.Account
      await engine.start(account);

      expect(changes).toHaveLength(2);

      const updated = changes.find((c) => c.changeType === 'updated');
      const deleted = changes.find((c) => c.changeType === 'deleted');

      expect(updated).toBeDefined();
      expect(updated!.itemUids).toEqual(['item-1', 'item-3']);

      expect(deleted).toBeDefined();
      expect(deleted!.itemUids).toEqual(['item-2']);

      engine.stop();
    });

    it('does not emit change events when there are no items', async () => {
      const { account } = createMockAccount(createMockListResponse([]));

      const engine = new SyncEngine(defaultOptions());
      engine.trackCollection(COLLECTION_TYPE_CALENDAR, 'col-1');

      const changes: SyncChangeEvent[] = [];
      engine.onChange((event) => changes.push(event));

      // @ts-expect-error - mock account doesn't fully implement Etebase.Account
      await engine.start(account);

      expect(changes).toHaveLength(0);

      engine.stop();
    });

    it('emits status events through lifecycle', async () => {
      const { account } = createMockAccount();

      const engine = new SyncEngine(defaultOptions());
      engine.trackCollection(COLLECTION_TYPE_CALENDAR, 'col-1');

      const statuses: SyncStatus[] = [];
      engine.onStatusChange((status) => statuses.push(status));

      // @ts-expect-error - mock account doesn't fully implement Etebase.Account
      await engine.start(account);

      // Should have gone through syncing → synced
      expect(statuses).toContain('syncing');
      expect(statuses).toContain('synced');

      engine.stop();

      // After stop, should be offline
      expect(statuses).toContain('offline');
    });

    it('allows unsubscribing from change events', async () => {
      const items = [createMockItem('item-1')];
      const { account } = createMockAccount(createMockListResponse(items));

      const engine = new SyncEngine(defaultOptions());
      engine.trackCollection(COLLECTION_TYPE_CALENDAR, 'col-1');

      const changes: SyncChangeEvent[] = [];
      const unsub = engine.onChange((event) => changes.push(event));
      unsub();

      // @ts-expect-error - mock account doesn't fully implement Etebase.Account
      await engine.start(account);

      expect(changes).toHaveLength(0);

      engine.stop();
    });

    it('allows unsubscribing from status events', async () => {
      const { account } = createMockAccount();

      const engine = new SyncEngine(defaultOptions());

      const statuses: SyncStatus[] = [];
      const unsub = engine.onStatusChange((status) => statuses.push(status));
      unsub();

      // @ts-expect-error - mock account doesn't fully implement Etebase.Account
      await engine.start(account);

      expect(statuses).toHaveLength(0);

      engine.stop();
    });

    it('does not break when a change handler throws', async () => {
      const items = [createMockItem('item-1')];
      const { account } = createMockAccount(createMockListResponse(items));

      const engine = new SyncEngine(defaultOptions());
      engine.trackCollection(COLLECTION_TYPE_CALENDAR, 'col-1');

      const received: SyncChangeEvent[] = [];
      engine.onChange(() => {
        throw new Error('handler boom');
      });
      engine.onChange((event) => received.push(event));

      // @ts-expect-error - mock account doesn't fully implement Etebase.Account
      await engine.start(account);

      // Second handler should still receive the event
      expect(received).toHaveLength(1);

      engine.stop();
    });

    it('does not break when a status handler throws', async () => {
      const { account } = createMockAccount();

      const engine = new SyncEngine(defaultOptions());

      const received: SyncStatus[] = [];
      engine.onStatusChange(() => {
        throw new Error('status boom');
      });
      engine.onStatusChange((status) => received.push(status));

      // @ts-expect-error - mock account doesn't fully implement Etebase.Account
      await engine.start(account);

      expect(received.length).toBeGreaterThan(0);

      engine.stop();
    });
  });

  // ── Status transitions ──

  describe('status transitions', () => {
    it('transitions synced → syncing → synced on syncNow', async () => {
      const { account } = createMockAccount();

      const engine = new SyncEngine(defaultOptions());
      engine.trackCollection(COLLECTION_TYPE_CALENDAR, 'col-1');

      const statuses: SyncStatus[] = [];
      engine.onStatusChange((s) => statuses.push(s));

      // @ts-expect-error - mock account doesn't fully implement Etebase.Account
      await engine.start(account);

      // Reset
      statuses.length = 0;

      await engine.syncNow();

      // Should go syncing → synced
      expect(statuses).toEqual(['syncing', 'synced']);

      engine.stop();
    });

    it('reports startup failure when the only collection listing fails', async () => {
      const { account, mockItemManager } = createMockAccount();
      mockItemManager.list.mockRejectedValueOnce(new Error('network error'));

      const engine = new SyncEngine(defaultOptions());
      engine.trackCollection(COLLECTION_TYPE_CALENDAR, 'col-1');

      const statuses: SyncStatus[] = [];
      engine.onStatusChange((s) => statuses.push(s));

      // @ts-expect-error - mock account doesn't fully implement Etebase.Account
      await engine.start(account);

      expect(statuses).toEqual(['syncing', 'error']);

      engine.stop();
    });

    it('transitions to offline on stop', async () => {
      const { account } = createMockAccount();

      const engine = new SyncEngine(defaultOptions());

      // @ts-expect-error - mock account doesn't fully implement Etebase.Account
      await engine.start(account);

      const statuses: SyncStatus[] = [];
      engine.onStatusChange((s) => statuses.push(s));

      engine.stop();

      expect(statuses).toEqual(['offline']);
      expect(engine.getStatus()).toBe('offline');
    });

    it('does not emit duplicate status events', async () => {
      const { account } = createMockAccount();

      const engine = new SyncEngine(defaultOptions());

      const statuses: SyncStatus[] = [];
      engine.onStatusChange((s) => statuses.push(s));

      // Start twice to see if there are dups
      // @ts-expect-error - mock account doesn't fully implement Etebase.Account
      await engine.start(account);
      engine.stop();

      // syncing, synced, offline - no duplicates
      for (let i = 1; i < statuses.length; i++) {
        expect(statuses[i]).not.toBe(statuses[i - 1]);
      }
    });
  });

  // ── Exponential backoff ──

  describe('exponential backoff', () => {
    it('replaces a pending normal poll with backoff on total manual failure, then recovers', async () => {
      const { account, mockItemManager } = createMockAccount();
      const engine = new SyncEngine(defaultOptions());
      engine.trackCollection(COLLECTION_TYPE_CALENDAR, 'col-1');
      // @ts-expect-error - mock
      await engine.start(account);
      expect(engine.getStatus()).toBe('synced');
      expect(vi.getTimerCount()).toBe(1);

      await vi.advanceTimersByTimeAsync(500);
      mockItemManager.list.mockRejectedValueOnce(new Error('network error'));
      mockItemManager.list.mockRejectedValueOnce(new Error('network error'));
      await expect(engine.syncNow()).resolves.toBeUndefined();
      expect(engine.getStatus()).toBe('error');
      expect(vi.getTimerCount()).toBe(1);
      await vi.advanceTimersByTimeAsync(1_000);
      expect(mockItemManager.list).toHaveBeenCalledTimes(3);
      expect(engine.getStatus()).toBe('error');
      expect(vi.getTimerCount()).toBe(1);
      await vi.advanceTimersByTimeAsync(1_999);
      expect(mockItemManager.list).toHaveBeenCalledTimes(3);
      await vi.advanceTimersByTimeAsync(1);
      expect(mockItemManager.list).toHaveBeenCalledTimes(4);
      expect(engine.getStatus()).toBe('synced');
      expect(vi.getTimerCount()).toBe(1);
      await vi.advanceTimersByTimeAsync(59_999);
      expect(mockItemManager.list).toHaveBeenCalledTimes(4);
      await vi.advanceTimersByTimeAsync(1);
      expect(mockItemManager.list).toHaveBeenCalledTimes(5);
      engine.stop();
    });

    it('reports a total collection fetch failure and backs off', async () => {
      const { account, mockCollectionManager, mockItemManager } = createMockAccount();
      mockCollectionManager.fetch.mockRejectedValue(new Error('server unavailable'));
      const engine = new SyncEngine(defaultOptions());
      engine.trackCollection(COLLECTION_TYPE_CALENDAR, 'col-1');
      engine.trackCollection(COLLECTION_TYPE_CALENDAR, 'col-2');
      // @ts-expect-error - mock
      await engine.start(account);
      expect(engine.getStatus()).toBe('error');
      expect(mockItemManager.list).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1_000);
      expect(mockCollectionManager.fetch).toHaveBeenCalledTimes(4);
      engine.pause();
      expect(vi.getTimerCount()).toBe(0);
      engine.stop();
    });

    it('applies nothing and keeps its stoken when a collection fails its integrity check', async () => {
      const { account, mockCollectionManager, mockItemManager } = createMockAccount();
      mockCollectionManager.fetch.mockRejectedValue(Object.assign(new Error('mac verification failed.'), { name: 'IntegrityError' }));
      const deleted = vi.fn();
      const live = vi.fn();
      const engine = new SyncEngine(defaultOptions(), undefined, { begin: () => undefined, collectionDeleted: deleted, collectionLive: live });
      engine.trackCollection(COLLECTION_TYPE_CALENDAR, 'col-1');
      engine.setStoken('col-1', 'prior');
      const advance = vi.fn();
      engine.onStokenAdvance(advance);
      // @ts-expect-error - mock
      await engine.start(account);
      expect(engine.getStatus()).toBe('error');
      expect(engine.getStoken('col-1')).toBe('prior');
      expect(advance).not.toHaveBeenCalled();
      expect(deleted).not.toHaveBeenCalled();
      expect(live).not.toHaveBeenCalled();
      expect(mockItemManager.list).not.toHaveBeenCalled();
      engine.stop();
    });

    it('treats a missing collection as settled and keeps its current stoken', async () => {
      const { account, mockCollectionManager, mockItemManager } = createMockAccount();
      mockCollectionManager.fetch.mockRejectedValue(Object.assign(new Error('missing'), { name: 'NotFoundError' }));
      const engine = new SyncEngine(defaultOptions());
      engine.trackCollection(COLLECTION_TYPE_CALENDAR, 'col-1');
      engine.setStoken('col-1', 'prior');
      const advance = vi.fn();
      engine.onStokenAdvance(advance);
      const initialResult = vi.fn();
      // @ts-expect-error - mock
      await engine.start(account, initialResult);
      expect(initialResult).toHaveBeenCalledExactlyOnceWith(false);
      expect(engine.getStatus()).toBe('synced');
      expect(engine.getStoken('col-1')).toBe('prior');
      expect(advance).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1_000);
      expect(mockCollectionManager.fetch).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(59_000);
      expect(mockCollectionManager.fetch).toHaveBeenCalledTimes(2);
      expect(mockItemManager.list).not.toHaveBeenCalled();
      engine.stop();
    });

    it('delivers healthy changes when another tracked collection fails', async () => {
      const { account, mockItemManager } = createMockAccount(createMockListResponse([createMockItem('item')]));
      mockItemManager.list.mockRejectedValueOnce(new Error('server unavailable'));
      const engine = new SyncEngine(defaultOptions());
      engine.trackCollection(COLLECTION_TYPE_CALENDAR, 'col-1');
      engine.trackCollection(COLLECTION_TYPE_CALENDAR, 'col-2');
      engine.setStoken('col-1', 'prior');
      const change = vi.fn();
      engine.onChange(change);
      const initialResult = vi.fn();
      // @ts-expect-error - mock
      await engine.start(account, initialResult);
      expect(initialResult).toHaveBeenCalledExactlyOnceWith(false);
      expect(engine.getStatus()).toBe('synced');
      expect(change).toHaveBeenCalledWith(expect.objectContaining({ collectionUid: 'col-2', itemUids: ['item'] }));
      expect(engine.getStoken('col-1')).toBe('prior');
      expect(engine.getStoken('col-2')).toBe('stoken-1');
      engine.stop();
    });
  });

  // ── Collection tracking ──

  describe('collection tracking', () => {
    it('tracks and untracks collections', () => {
      const engine = new SyncEngine(defaultOptions());

      engine.trackCollection(COLLECTION_TYPE_CALENDAR, 'col-1');
      engine.trackCollection(COLLECTION_TYPE_CALENDAR, 'col-2');

      // No public API to check tracked count, but we can verify
      // syncing doesn't crash after untracking
      engine.untrackCollection('col-1');

      // Should not throw
      expect(() => engine.untrackCollection('nonexistent')).not.toThrow();
    });
  });

  // ── syncNow ──

  describe('syncNow', () => {
    it('does nothing when account is not set', async () => {
      const engine = new SyncEngine(defaultOptions());

      // Should not throw
      await engine.syncNow();

      expect(engine.getStatus()).toBe('offline');
    });

    it('does nothing when engine is destroyed', async () => {
      const { account } = createMockAccount();
      const engine = new SyncEngine(defaultOptions());

      // @ts-expect-error - mock
      await engine.start(account);
      engine.stop();

      const statuses: SyncStatus[] = [];
      engine.onStatusChange((s) => statuses.push(s));

      await engine.syncNow();

      // Should not have changed status from offline
      expect(statuses).toHaveLength(0);
    });
  });

  // ── Stop ──

  describe('stop', () => {
    it('clears poll timer', async () => {
      const { account } = createMockAccount();

      const engine = new SyncEngine(
        defaultOptions({ pollIntervalMs: 1_000 }),
      );
      engine.trackCollection(COLLECTION_TYPE_CALENDAR, 'col-1');

      // @ts-expect-error - mock
      await engine.start(account);

      engine.stop();

      // Advance timers - should not trigger any more syncs
      const { account: account2, mockCollectionManager } = createMockAccount();
      // Even after advancing, the stopped engine shouldn't call anything
      await vi.advanceTimersByTimeAsync(10_000);

      expect(engine.getStatus()).toBe('offline');
    });

    it('can be called multiple times safely', () => {
      const engine = new SyncEngine(defaultOptions());

      expect(() => {
        engine.stop();
        engine.stop();
        engine.stop();
      }).not.toThrow();
    });
  });

  // ── Pagination ──

  describe('pagination', () => {
    it('handles paginated responses (done=false)', async () => {
      const page1Items = [createMockItem('item-1')];
      const page2Items = [createMockItem('item-2')];

      const mockItemManager = {
        list: vi
          .fn()
          .mockResolvedValueOnce(createMockListResponse(page1Items, 'stoken-1', false))
          .mockResolvedValueOnce(createMockListResponse(page2Items, 'stoken-2', true)),
      };

      const mockCollection = {
        uid: 'col-1',
        getMeta: vi.fn().mockReturnValue({}),
      };

      const mockCollectionManager = {
        fetch: vi.fn().mockResolvedValue(mockCollection),
        getItemManager: vi.fn().mockReturnValue(mockItemManager),
      };

      const account = {
        getCollectionManager: vi.fn().mockReturnValue(mockCollectionManager),
      };

      const engine = new SyncEngine(defaultOptions());
      engine.trackCollection(COLLECTION_TYPE_CALENDAR, 'col-1');

      const changes: SyncChangeEvent[] = [];
      engine.onChange((event) => changes.push(event));

      // @ts-expect-error - mock
      await engine.start(account);

      // Should have received events from both pages
      expect(changes).toHaveLength(2);
      expect(changes[0]!.itemUids).toEqual(['item-1']);
      expect(changes[1]!.itemUids).toEqual(['item-2']);

      engine.stop();
    });
  });

  // ── Stoken persistence hooks ──

  describe('stoken seeding and persistence', () => {
    it('seeds the stoken via setStoken before start so the first list passes it through', async () => {
      const { account, mockItemManager } = createMockAccount();

      const engine = new SyncEngine(defaultOptions());
      engine.trackCollection(COLLECTION_TYPE_CALENDAR, 'col-1');
      engine.setStoken('col-1', 'stk-persisted');

      // @ts-expect-error - mock account doesn't fully implement Etebase.Account
      await engine.start(account);

      expect(mockItemManager.list).toHaveBeenCalledWith(
        expect.objectContaining({ stoken: 'stk-persisted' }),
      );

      engine.stop();
    });

    it('setStoken on an unknown collection is a no-op', () => {
      const engine = new SyncEngine(defaultOptions());
      // No tracked collection — should not throw.
      expect(() => engine.setStoken('nope', 'stk')).not.toThrow();
      expect(engine.getStoken('nope')).toBeNull();
    });

    it('getStoken reflects the latest server-returned stoken', async () => {
      const items = [createMockItem('item-1')];
      const { account } = createMockAccount(createMockListResponse(items, 'stk-after-sync'));

      const engine = new SyncEngine(defaultOptions());
      engine.trackCollection(COLLECTION_TYPE_CALENDAR, 'col-1');

      // @ts-expect-error - mock
      await engine.start(account);

      expect(engine.getStoken('col-1')).toBe('stk-after-sync');

      engine.stop();
    });

    it('emits onStokenAdvance when the server returns a new stoken', async () => {
      const items = [createMockItem('item-1')];
      const { account } = createMockAccount(createMockListResponse(items, 'stk-advanced'));

      const engine = new SyncEngine(defaultOptions());
      engine.trackCollection(COLLECTION_TYPE_CALENDAR, 'col-1');

      const advances: { collectionUid: string; stoken: string | null }[] = [];
      engine.onStokenAdvance((event) => {
        advances.push({ collectionUid: event.collectionUid, stoken: event.stoken });
      });

      // @ts-expect-error - mock
      await engine.start(account);

      expect(advances).toHaveLength(1);
      expect(advances[0]!.collectionUid).toBe('col-1');
      expect(advances[0]!.stoken).toBe('stk-advanced');

      engine.stop();
    });

    it('does not emit onStokenAdvance when the stoken is unchanged', async () => {
      const { account, mockItemManager } = createMockAccount();
      // Both calls return the same stoken
      mockItemManager.list.mockResolvedValue(createMockListResponse([], 'stk-same'));

      const engine = new SyncEngine(defaultOptions({ pollIntervalMs: 60_000 }));
      engine.trackCollection(COLLECTION_TYPE_CALENDAR, 'col-1');
      // Pre-seed with the same stoken so the first response doesn't count as advance.
      engine.setStoken('col-1', 'stk-same');

      const advances: { stoken: string | null }[] = [];
      engine.onStokenAdvance((event) => advances.push({ stoken: event.stoken }));

      // @ts-expect-error - mock
      await engine.start(account);

      expect(advances).toHaveLength(0);

      engine.stop();
    });

    it('falls back to a full fetch when the server rejects a stale stoken', async () => {
      const { account, mockItemManager } = createMockAccount();
      const listMock = mockItemManager.list;
      listMock.mockReset();
      // First call (with stoken=stale) rejects; second call (with no stoken) succeeds.
      listMock
        .mockRejectedValueOnce(new Error('invalid sync token (stoken)'))
        .mockResolvedValueOnce(createMockListResponse([createMockItem('item-1')], 'stk-fresh'));

      const engine = new SyncEngine(defaultOptions());
      engine.trackCollection(COLLECTION_TYPE_CALENDAR, 'col-1');
      engine.setStoken('col-1', 'stk-stale');

      const advances: { stoken: string | null }[] = [];
      engine.onStokenAdvance((event) => advances.push({ stoken: event.stoken }));

      // @ts-expect-error - mock
      await engine.start(account);

      // Two list calls: stale stoken, then no stoken
      expect(listMock).toHaveBeenCalledTimes(2);
      expect(listMock.mock.calls[0]![0]).toEqual({ stoken: 'stk-stale' });
      expect(listMock.mock.calls[1]![0]).toEqual({ stoken: undefined });

      // Engine should converge on the fresh stoken
      expect(engine.getStoken('col-1')).toBe('stk-fresh');

      // We expect at least two stoken advances: clear-to-null (fallback)
      // followed by the new stoken from the successful refetch.
      expect(advances.length).toBeGreaterThanOrEqual(2);
      expect(advances[0]!.stoken).toBeNull();
      expect(advances[advances.length - 1]!.stoken).toBe('stk-fresh');

      engine.stop();
    });

    it('does not swallow non-stoken errors in syncCollection', async () => {
      const { account, mockItemManager } = createMockAccount();
      mockItemManager.list.mockRejectedValue(new Error('connection refused'));

      const engine = new SyncEngine(defaultOptions());
      engine.trackCollection(COLLECTION_TYPE_CALENDAR, 'col-1');
      engine.setStoken('col-1', 'stk-x');

      // @ts-expect-error - mock
      await engine.start(account);

      // The original error does not trigger the stoken-stale fallback.
      expect(engine.getStatus()).toBe('error');
      expect(mockItemManager.list).toHaveBeenCalledTimes(1);
      // Stoken should remain unchanged on a non-stale error.
      expect(engine.getStoken('col-1')).toBe('stk-x');

      engine.stop();
    });

    it('allows unsubscribing from stoken advance events', async () => {
      const items = [createMockItem('item-1')];
      const { account } = createMockAccount(createMockListResponse(items, 'stk-x'));

      const engine = new SyncEngine(defaultOptions());
      engine.trackCollection(COLLECTION_TYPE_CALENDAR, 'col-1');

      const advances: unknown[] = [];
      const unsub = engine.onStokenAdvance((e) => advances.push(e));
      unsub();

      // @ts-expect-error - mock
      await engine.start(account);

      expect(advances).toHaveLength(0);

      engine.stop();
    });

    it('does not break when a stoken-advance handler throws', async () => {
      const items = [createMockItem('item-1')];
      const { account } = createMockAccount(createMockListResponse(items, 'stk-x'));

      const engine = new SyncEngine(defaultOptions());
      engine.trackCollection(COLLECTION_TYPE_CALENDAR, 'col-1');

      const received: unknown[] = [];
      engine.onStokenAdvance(() => {
        throw new Error('handler boom');
      });
      engine.onStokenAdvance((e) => received.push(e));

      // @ts-expect-error - mock
      await engine.start(account);

      expect(received).toHaveLength(1);

      engine.stop();
    });
  });

  // ── Pause / resume ──

  describe('pause and resume', () => {
    it('does not poll while paused', async () => {
      const { account, mockItemManager } = createMockAccount();
      const engine = new SyncEngine(defaultOptions({ pollIntervalMs: 1_000 }));
      engine.trackCollection(COLLECTION_TYPE_CALENDAR, 'col-1');

      // @ts-expect-error - mock
      await engine.start(account);
      expect(mockItemManager.list).toHaveBeenCalledTimes(1);

      engine.pause();
      expect(engine.isPaused()).toBe(true);

      // Advance well past several poll intervals — no new list calls
      await vi.advanceTimersByTimeAsync(5_000);
      expect(mockItemManager.list).toHaveBeenCalledTimes(1);
    });

    it('syncNow is a no-op while paused', async () => {
      const { account, mockItemManager } = createMockAccount();
      const engine = new SyncEngine(defaultOptions());
      engine.trackCollection(COLLECTION_TYPE_CALENDAR, 'col-1');

      // @ts-expect-error - mock
      await engine.start(account);
      mockItemManager.list.mockClear();

      engine.pause();
      await engine.syncNow();

      expect(mockItemManager.list).not.toHaveBeenCalled();
    });

    it('resumes polling on resume()', async () => {
      const { account, mockItemManager } = createMockAccount();
      const engine = new SyncEngine(defaultOptions({ pollIntervalMs: 1_000 }));
      engine.trackCollection(COLLECTION_TYPE_CALENDAR, 'col-1');

      // @ts-expect-error - mock
      await engine.start(account);
      engine.pause();
      mockItemManager.list.mockClear();

      engine.resume();
      expect(engine.isPaused()).toBe(false);

      // Next poll interval should fire
      await vi.advanceTimersByTimeAsync(1_000);
      expect(mockItemManager.list).toHaveBeenCalledTimes(1);

      engine.stop();
    });

    it('pause is idempotent and resume is a no-op when not paused', async () => {
      const { account } = createMockAccount();
      const engine = new SyncEngine(defaultOptions());

      // @ts-expect-error - mock
      await engine.start(account);

      engine.pause();
      engine.pause(); // no-op
      expect(engine.isPaused()).toBe(true);

      engine.resume();
      engine.resume(); // no-op
      expect(engine.isPaused()).toBe(false);

      engine.stop();
    });

    it('pause does not change reported status', async () => {
      const { account } = createMockAccount();
      const engine = new SyncEngine(defaultOptions());
      engine.trackCollection(COLLECTION_TYPE_CALENDAR, 'col-1');

      // @ts-expect-error - mock
      await engine.start(account);
      expect(engine.getStatus()).toBe('synced');

      engine.pause();
      // We deliberately do NOT flip status to 'offline' on pause — the user
      // is still online, we're just deferring polls.
      expect(engine.getStatus()).toBe('synced');

      engine.stop();
    });

    it.each(['synced', 'error'] as const)('reports a poll that ends %s while paused and leaves scheduling to resume()', async (outcome) => {
      const { account, mockItemManager } = createMockAccount();
      const engine = new SyncEngine(defaultOptions({ pollIntervalMs: 5_000 }));
      engine.trackCollection(COLLECTION_TYPE_CALENDAR, 'col-1');
      // @ts-expect-error - mock
      await engine.start(account);
      const statuses: SyncStatus[] = [];
      engine.onStatusChange((status) => { statuses.push(status); });
      let finish!: () => void;
      mockItemManager.list.mockImplementationOnce(() => new Promise((resolve, reject) => {
        finish = () => outcome === 'synced' ? resolve(createMockListResponse([])) : reject(new Error('offline'));
      }));
      await vi.advanceTimersByTimeAsync(5_000);
      expect(mockItemManager.list).toHaveBeenCalledTimes(2);

      engine.pause();
      finish();
      await vi.advanceTimersByTimeAsync(20_000);
      expect(mockItemManager.list).toHaveBeenCalledTimes(2);
      expect(vi.getTimerCount()).toBe(0);
      expect(statuses).toEqual(['syncing', outcome]);

      engine.resume();
      expect(vi.getTimerCount()).toBe(1);
      await vi.advanceTimersByTimeAsync(5_000);
      expect(mockItemManager.list).toHaveBeenCalledTimes(3);
      expect(engine.getStatus()).toBe('synced');
      engine.stop();
    });

    it.each([['succeeds', 5_000], ['fails', 1_000]] as const)('keeps one timer when a poll older than resume() %s late', async (outcome, nextPollMs) => {
      const { account, mockItemManager } = createMockAccount();
      const engine = new SyncEngine(defaultOptions({ pollIntervalMs: 5_000 }));
      engine.trackCollection(COLLECTION_TYPE_CALENDAR, 'col-1');
      // @ts-expect-error - mock
      await engine.start(account);
      let finish!: () => void;
      mockItemManager.list.mockImplementationOnce(() => new Promise((resolve, reject) => {
        finish = () => outcome === 'succeeds' ? resolve(createMockListResponse([])) : reject(new Error('offline'));
      }));
      await vi.advanceTimersByTimeAsync(5_000);
      engine.pause();
      engine.resume();
      expect(vi.getTimerCount()).toBe(1);

      finish();
      await vi.advanceTimersByTimeAsync(0);
      expect(vi.getTimerCount()).toBe(1);
      await vi.advanceTimersByTimeAsync(nextPollMs - 1);
      expect(mockItemManager.list).toHaveBeenCalledTimes(2);
      await vi.advanceTimersByTimeAsync(1);
      expect(mockItemManager.list).toHaveBeenCalledTimes(3);
      expect(vi.getTimerCount()).toBe(1);
      engine.stop();
    });
  });
});

describe('deleted collections', () => {
  it('reports a tracked collection the poll reads as deleted, and polls on as before', async () => {
    const { account, mockCollection, mockItemManager } = createMockAccount(createMockListResponse([createMockItem('kept')]));
    Object.assign(mockCollection, { isDeleted: true });
    const deleted = vi.fn();
    const result = vi.fn();
    const engine = new SyncEngine(defaultOptions(), undefined, { begin: () => undefined, collectionDeleted: deleted });
    engine.trackCollection(COLLECTION_TYPE_CALENDAR, 'col-1');
    // @ts-expect-error partial SDK fixture
    await engine.start(account, result);
    expect(deleted).toHaveBeenCalledExactlyOnceWith(COLLECTION_TYPE_CALENDAR, 'col-1');
    expect(result).toHaveBeenCalledExactlyOnceWith(true);
    expect(mockItemManager.list).toHaveBeenCalledTimes(1);
    engine.stop();
  });

  it('reports a tracked collection the poll cannot find (no longer shared), which stays an incomplete poll', async () => {
    const { account, mockCollectionManager, mockItemManager } = createMockAccount();
    mockCollectionManager.fetch.mockRejectedValue(Object.assign(new Error('missing'), { name: 'NotFoundError' }));
    const deleted = vi.fn(() => { throw new Error('consumer failure'); });
    const result = vi.fn();
    const engine = new SyncEngine(defaultOptions(), undefined, { begin: () => undefined, collectionDeleted: deleted });
    engine.trackCollection(COLLECTION_TYPE_CALENDAR, 'col-1');
    // @ts-expect-error partial SDK fixture
    await engine.start(account, result);
    expect(deleted).toHaveBeenCalledExactlyOnceWith(COLLECTION_TYPE_CALENDAR, 'col-1');
    expect(result).toHaveBeenCalledExactlyOnceWith(false);
    expect(engine.getStatus()).toBe('synced');
    expect(mockItemManager.list).not.toHaveBeenCalled();
    engine.stop();
  });

  it('reports nothing for a live collection, and a throwing report does not fail the poll', async () => {
    const { account, mockCollection } = createMockAccount();
    const deleted = vi.fn(() => { throw new Error('consumer failure'); });
    const result = vi.fn();
    const engine = new SyncEngine(defaultOptions(), undefined, { begin: () => undefined, collectionDeleted: deleted });
    engine.trackCollection(COLLECTION_TYPE_CALENDAR, 'col-1');
    // @ts-expect-error partial SDK fixture
    await engine.start(account, result);
    expect(deleted).not.toHaveBeenCalled();
    Object.assign(mockCollection, { isDeleted: true });
    await engine.syncNow(result);
    expect(deleted).toHaveBeenCalledTimes(1);
    expect(result.mock.calls).toEqual([[true], [true]]);
    expect(engine.getStatus()).toBe('synced');
    engine.stop();
  });

  it('reports a tracked collection the poll reads live on every poll, and never as deleted too', async () => {
    const { account, mockCollection } = createMockAccount();
    const live = vi.fn(() => { throw new Error('consumer failure'); });
    const deleted = vi.fn();
    const result = vi.fn();
    const engine = new SyncEngine(defaultOptions(), undefined, { begin: () => undefined, collectionDeleted: deleted, collectionLive: live });
    engine.trackCollection(COLLECTION_TYPE_CALENDAR, 'col-1');
    // @ts-expect-error partial SDK fixture
    await engine.start(account, result);
    await engine.syncNow(result);
    expect(live.mock.calls).toEqual([[COLLECTION_TYPE_CALENDAR, 'col-1'], [COLLECTION_TYPE_CALENDAR, 'col-1']]);
    Object.assign(mockCollection, { isDeleted: true });
    await engine.syncNow(result);
    expect(live).toHaveBeenCalledTimes(2);
    expect(deleted).toHaveBeenCalledTimes(1);
    expect(result.mock.calls).toEqual([[true], [true], [true]]);
    engine.stop();
  });

  it('does not report a collection untracked while its read was running', async () => {
    const { account, mockCollection, mockCollectionManager } = createMockAccount();
    Object.assign(mockCollection, { isDeleted: true });
    const deleted = vi.fn();
    const engine = new SyncEngine(defaultOptions(), undefined, { begin: () => undefined, collectionDeleted: deleted });
    engine.trackCollection(COLLECTION_TYPE_CALENDAR, 'col-1');
    mockCollectionManager.fetch.mockImplementationOnce(async () => {
      engine.untrackCollection('col-1');
      return mockCollection;
    });
    // @ts-expect-error partial SDK fixture
    await engine.start(account);
    expect(deleted).not.toHaveBeenCalled();
    engine.stop();
  });
});

describe('awaited page application', () => {
  it('retains the last cursor after rejection and replaces from the complete readable snapshot', async () => {
    const { account, mockItemManager } = createMockAccount();
    const apply = vi.fn().mockRejectedValueOnce(new Error('interrupted')).mockResolvedValue(undefined);
    const engine = new SyncEngine(defaultOptions(), undefined, { begin: () => apply });
    engine.trackCollection(COLLECTION_TYPE_CALENDAR, 'col-1');
    engine.setStoken('col-1', 'initial');
    mockItemManager.list.mockResolvedValueOnce(createMockListResponse([createMockItem('edited')], 'lost'));
    // @ts-expect-error partial SDK fixture
    await engine.start(account);
    expect(engine.getStoken('col-1')).toBe('initial');
    mockItemManager.list.mockResolvedValueOnce(createMockListResponse([createMockItem('first')], 'next', false))
      .mockResolvedValueOnce(createMockListResponse([createMockItem('second')], 'final'));
    await engine.syncNow();
    expect(mockItemManager.list.mock.calls.map(([options]) => options.stoken)).toEqual(['initial', undefined, 'next']);
    expect(apply.mock.calls.map(([items, full]) => [items.map((item: { uid: string }) => item.uid), full]))
      .toEqual([[['edited'], false], [['first', 'second'], true]]);
    expect(engine.getStoken('col-1')).toBe('final');
    engine.stop();
  });

  it('cannot acknowledge a removed collection after its awaited apply resumes', async () => {
    const { account } = createMockAccount(createMockListResponse([createMockItem('changed'), createMockItem('removed', true)]));
    let resume!: () => void;
    let entered!: () => void;
    const applying = new Promise<void>(resolve => { entered = resolve; });
    const pause = new Promise<void>(resolve => { resume = resolve; });
    const engine = new SyncEngine(defaultOptions(), undefined, { begin: () => async (items, snapshot, current) => {
      expect(snapshot).toBe(false);
      expect(items.map(i => i.isDeleted)).toEqual([false, true]);
      entered();
      await pause;
      expect(current()).toBe(false);
    } });
    engine.trackCollection(COLLECTION_TYPE_CALENDAR, 'col-1');
    engine.setStoken('col-1', 'seed');
    // @ts-expect-error partial SDK fixture
    const poll = engine.start(account);
    await applying;
    expect(engine.getStoken('col-1')).toBe('seed');
    engine.untrackCollection('col-1');
    engine.trackCollection(COLLECTION_TYPE_CALENDAR, 'col-1');
    resume();
    await poll;
    expect(engine.getStoken('col-1')).toBeNull();
    engine.stop();
  });
});

describe('snapshot recovery and overlap', () => {
  it('replaces omissions from an expired history and keeps subsequent unchanged polls incremental', async () => {
    const {account, mockItemManager} = createMockAccount();
    const rows = new Set(['deleted-during-gap']);
    const engine = new SyncEngine(defaultOptions(), undefined, {
      begin: () => async (items, snapshot) => {
        if (snapshot) rows.clear();
        for (const item of items) rows.add(item.uid);
      },
    });
    engine.trackCollection(COLLECTION_TYPE_CALENDAR, 'col-1');
    engine.setStoken('col-1', 'expired');
    mockItemManager.list.mockRejectedValueOnce(new Error('stoken rejected'))
      .mockResolvedValueOnce(createMockListResponse([createMockItem('readable')], 'fresh'))
      .mockResolvedValueOnce(createMockListResponse([createMockItem('later')], 'newest'))
      .mockResolvedValueOnce(createMockListResponse([], 'newest'));
    // @ts-expect-error partial SDK fixture
    await engine.start(account);
    await engine.syncNow();
    await engine.syncNow();
    expect([...rows]).toEqual(['readable', 'later']);
    expect(mockItemManager.list.mock.calls.map(([options]) => options.stoken)).toEqual(['expired', undefined, 'fresh', 'newest']);
    engine.stop();
  });

  it('shows live siblings during recovery without accepting an incomplete snapshot', async () => {
    const { account, mockCollectionManager } = createMockAccount(createMockListResponse([createMockItem('item')]));
    mockCollectionManager.fetch.mockRejectedValueOnce(Object.assign(new Error('gone'), { name: 'NotFoundError' }));
    const published: string[] = [];
    const accepted = vi.fn();
    const domainSnapshotApplied = vi.fn();
    const engine = new SyncEngine(defaultOptions(), undefined, {
      accepted, domainSnapshotApplied, needsDomainSnapshot: () => true,
      begin: (_type, uid) => async () => ({ check() {}, publish() { published.push(uid); } }),
    });
    for (const uid of ['gone', 'live']) engine.trackCollection(COLLECTION_TYPE_CALENDAR, uid);
    // @ts-expect-error partial SDK fixture
    await engine.start(account);
    expect(published).toEqual(['live']);
    expect(domainSnapshotApplied).not.toHaveBeenCalled();
    expect(accepted).not.toHaveBeenCalled();
    expect(engine.getStoken('live')).toBeNull();
    engine.stop();
  });

  it('holds every collection in a failed domain until all sibling snapshots succeed', async () => {
    const { account, mockCollectionManager } = createMockAccount();
    mockCollectionManager.fetch.mockImplementation(async (uid: string) => ({uid}));
    let fail = true;
    mockCollectionManager.getItemManager.mockImplementation(({uid}: {uid: string}) => ({
      list: async () => {
        if (uid === 'b' && fail) throw new Error('offline');
        return createMockListResponse([createMockItem(uid)], 'final-' + uid);
      },
    }));
    const published: string[] = [];
    let failedDomain = true;
    const engine = new SyncEngine(defaultOptions(), undefined, {
      needsDomainSnapshot: () => failedDomain,
      domainSnapshotApplied: () => { failedDomain = false; },
      begin: (_type, uid) => async () => ({check() {}, publish() { published.push(uid); }}),
    });
    for (const uid of ['a','b']) engine.trackCollection(COLLECTION_TYPE_CALENDAR, uid);
    // @ts-expect-error partial SDK fixture
    await engine.start(account);
    expect(published).toEqual([]);
    expect(engine.getStoken('a')).toBeNull();
    fail = false;
    await engine.syncNow();
    expect(published.sort()).toEqual(['a','b']);
    expect(engine.getStoken('a')).toBe('final-a');
    expect(failedDomain).toBe(false);
    engine.stop();
  });

  it('invalidates an older paused apply before manual reconciliation reads again', async () => {
    const {account} = createMockAccount(createMockListResponse([createMockItem('record')]));
    let entered!: () => void;
    let resume!: () => void;
    const waiting = new Promise<void>(resolve => { entered = resolve; });
    const pause = new Promise<void>(resolve => { resume = resolve; });
    const publications: boolean[] = [];
    const engine = new SyncEngine(defaultOptions(), undefined, {
      owns: () => true,
      begin: () => async (_items, full, current) => {
        if (!full) { entered(); await pause; }
        return {
          check() { if (!current()) throw new Error('read superseded'); },
          publish() { publications.push(full); },
        };
      },
    });
    engine.trackCollection(COLLECTION_TYPE_CALENDAR, 'col-1');
    engine.setStoken('col-1', 'seed');
    // @ts-expect-error partial SDK fixture
    const initialResult = vi.fn();
    const initial = engine.start(account, initialResult);
    await waiting;
    const manual = engine.refreshSnapshots();
    resume();
    await initial;
    expect(await manual).toBe(true);
    expect(publications).toEqual([true]);
    expect(initialResult).not.toHaveBeenCalled();
    engine.stop();
  });
});

it('defers a whole failed-domain snapshot from zero and preserves a real sibling failure', async () => {
  const {account, mockCollectionManager} = createMockAccount();
  let collide = true;
  let broken = false;
  const cursors: (string | undefined)[] = [];
  mockCollectionManager.fetch.mockImplementation(async (uid: string) => ({uid}));
  mockCollectionManager.getItemManager.mockImplementation(({uid}: {uid: string}) => ({
    list: async ({stoken}: {stoken?: string}) => {
      if (uid === 'other' && broken) throw new Error('offline');
      if (uid !== 'other') cursors.push(stoken);
      return createMockListResponse([createMockItem(uid)], 'next');
    },
  }));
  const publish = vi.fn();
  const outcome = vi.fn();
  const engine = new SyncEngine(defaultOptions(), outcome, {
    needsDomainSnapshot: type => type === COLLECTION_TYPE_CALENDAR,
    begin: (_type, uid) => async () => ({
      check() { if (uid === 'b' && collide) throw new SyncPageDeferred(); },
      publish() { publish(uid); },
    }),
  });
  for (const uid of ['a','b']) {
    engine.trackCollection(COLLECTION_TYPE_CALENDAR, uid);
    engine.setStoken(uid, 'old');
  }
  engine.trackCollection('etebase.vcard','other');
  // @ts-expect-error partial SDK fixture
  await engine.start(account, outcome);
  expect(outcome).not.toHaveBeenCalled();
  expect(engine.getStatus()).toBe('synced');
  expect(publish.mock.calls).toEqual([['other']]);
  expect(engine.getStoken('a')).toBe('old');
  broken = true;
  await engine.syncNow();
  expect(outcome.mock.calls).toEqual([[false]]);
  expect(engine.getStoken('b')).toBe('old');
  broken = false;
  collide = false;
  await engine.syncNow();
  expect(cursors).toEqual(Array(6).fill(undefined));
  expect(engine.getStoken('a')).toBe('next');
  expect(engine.getStoken('b')).toBe('next');
  expect(outcome.mock.calls).toEqual([[false], [true]]);
  engine.stop();
});

it('captures only a complete applied delta and includes empty advances and rejected-token replacements', async () => {
  const { account, mockItemManager } = createMockAccount();
  const published: string[][] = [];
  const accepted = vi.fn();
  const engine = new SyncEngine(defaultOptions(), undefined, {
    owns: () => true,
    accepted,
    begin: () => async items => ({
      check() {},
      publish() { published.push(items.map(i => i.uid)); },
    }),
  });
  const a = createMockItem('a');
  const b = createMockItem('b', true);
  mockItemManager.list.mockResolvedValueOnce(createMockListResponse([a], 'partial', false))
    .mockRejectedValueOnce(new Error('interrupted'))
    .mockResolvedValueOnce(createMockListResponse([a], 'partial', false))
    .mockResolvedValueOnce(createMockListResponse([b], 'end'))
    .mockResolvedValueOnce(createMockListResponse([], 'empty'))
    .mockRejectedValueOnce(new Error('stoken rejected'))
    .mockResolvedValueOnce(createMockListResponse([a], 'recovered'));
  engine.trackCollection(COLLECTION_TYPE_CALENDAR, 'col-1');
  engine.setStoken('col-1', 'seed');
  try {
    // @ts-expect-error partial SDK fixture
    await engine.start(account);
    expect(accepted).not.toHaveBeenCalled();
    expect(published).toEqual([]);
    expect(engine.getStoken('col-1')).toBe('seed');
    await engine.syncNow();
    expect(published).toEqual([['a', 'b']]);
    expect(accepted.mock.calls[0]![1][0]).toMatchObject({ previous: 'seed', next: 'end', items: [a, b], snapshot: false });
    await engine.syncNow();
    expect(accepted.mock.calls[1]![1][0]).toMatchObject({ previous: 'end', next: 'empty', items: [] });
    await engine.syncNow();
    expect(accepted.mock.calls[2]![1][0]).toMatchObject({ previous: 'empty', next: 'recovered', items: [a], snapshot: true });
  } finally { engine.stop(); }
});

it('captures a domain only after every staged publication succeeds', async () => {
  const { account, mockCollectionManager } = createMockAccount();
  mockCollectionManager.fetch.mockImplementation(async (uid: string) => ({ uid }));
  const accepted = vi.fn();
  let refused = true;
  const engine = new SyncEngine(defaultOptions(), undefined, {
    needsDomainSnapshot: () => true,
    accepted,
    begin: (_type, uid) => async () => ({
      check() { if (refused && uid === 'b') throw new SyncPageDeferred(); },
      publish() {},
    }),
  });
  for (const uid of ['a', 'b']) engine.trackCollection(COLLECTION_TYPE_CALENDAR, uid);
  try {
    // @ts-expect-error partial SDK fixture
    await engine.start(account);
    expect(accepted).not.toHaveBeenCalled();
    refused = false;
    await engine.syncNow();
    expect(accepted).toHaveBeenCalledTimes(1);
    expect(accepted.mock.calls[0]![1]).toHaveLength(2);
    expect(accepted.mock.calls[0]![2]).toBe(true);
  } finally { engine.stop(); }
});
