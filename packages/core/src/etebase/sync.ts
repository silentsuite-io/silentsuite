import * as Etebase from 'etebase';
import { admitCollections } from './collection-key-pins.js';
import type { CollectionType } from './constants.js';
import type { SyncStatus, SyncChangeEvent, SyncEngineOptions, ChangeType } from './types.js';

type SyncEventHandler = (event: SyncChangeEvent) => void;
type StatusChangeHandler = (status: SyncStatus, restored?: boolean) => void;
type PollResult = boolean | 'deferred';

/** A newer local write or replacement read won the race to publish this page. */
export class SyncPageDeferred extends Error {}

function combinedResult(results: PromiseSettledResult<PollResult>[]): PollResult {
  let outcome: PollResult = true;
  for (const result of results) {
    if (result.status === 'rejected') {
      if (!(result.reason instanceof SyncPageDeferred)) return false;
      outcome = 'deferred';
    } else {
      if (result.value === false) return false;
      if (result.value === 'deferred') outcome = 'deferred';
    }
  }
  return outcome;
}

/**
 * Fired after a successful pagination round trip when the engine has
 * advanced the stoken for a collection. Callers can persist the new
 * stoken to durable storage so the next process start resumes from
 * here instead of re-fetching the whole collection.
 */
export interface StokenAdvanceEvent {
  collectionType: CollectionType;
  collectionUid: string;
  /** The new stoken returned by the server. null means "no items yet". */
  stoken: string | null;
}

type StokenAdvanceHandler = (event: StokenAdvanceEvent) => void;

export interface PreparedSyncPage {
  check(): void;
  publish(): void;
}

export interface AcceptedSyncPage {
  collection: Etebase.Collection;
  items: Etebase.Item[];
  previous: string | null;
  next: string | null;
  done: true;
  snapshot: boolean;
}

type StagedPage = PreparedSyncPage & { acknowledge(): void; accepted: AcceptedSyncPage };

export interface SyncPageConsumer {
  /** Synchronous capture after publication, including empty advances. */
  accepted?(type: CollectionType, pages: AcceptedSyncPage[], group: boolean): void;
  needsDomainSnapshot?(type: CollectionType): boolean;
  domainSnapshotApplied?(type: CollectionType): void;
  /** Report a failed read that still owns the tracked collection. */
  /** Called as soon as this collection's read fails, before sibling collections settle. */
  collectionReadFailed?(type: CollectionType, uid: string, error?: unknown): void;
  /**
   * Report a tracked collection that the poll's fresh read found deleted, or could not
   * find (a 404: no longer shared with this account). The server keeps a deleted
   * collection as a tombstone and still accepts item writes into it, so removing it from
   * view is left to the caller; the poll goes on as before.
   */
  collectionDeleted?(type: CollectionType, uid: string): void;
  /**
   * Report a tracked collection that the poll's fresh read found live, on every poll, so a
   * caller can drop what an earlier read reported, such as a one-off 404.
   */
  collectionLive?(type: CollectionType, uid: string): void;
  /**
   * `error` is the first failure of that stage in the poll. It is passed only so the consumer can
   * classify it into a fixed code; it may hold server text and must not be kept.
   */
  observeStage?(type: CollectionType, stage: 'download' | 'apply', succeeded: boolean, startedAt: number, error?: unknown): void;
  owns?(type: CollectionType): boolean;
  active?(): boolean;
  /** Capture the local read witness before any network request starts. */
  begin(type: CollectionType, uid: string): ((items: Etebase.Item[], snapshot: boolean, current: () => boolean) => Promise<void | PreparedSyncPage>) | undefined;
}

type ObservedStage = 'download' | 'apply';
type ObserveCollectionStage = (stage: ObservedStage, succeeded: boolean, error?: unknown) => void;

interface TrackedCollection {
  listedMetadataToken?: string;
  recover?: boolean;
  /** Consecutive failed reads, and the earliest time a scheduled poll reads again (readTimeoutsMs types only). */
  failures?: number;
  retryAt?: number;
  collectionType: CollectionType;
  collectionUid: string;
  stoken: string | null;
}

const DEFAULT_POLL_INTERVAL_MS = 30_000;
const MAX_RECONNECT_DELAY_MS = 30_000;
const BASE_RECONNECT_DELAY_MS = 1_000;
const MAX_COLLECTION_RETRY_DELAY_MS = 5 * 60_000;

/** A tracked collection's metadata or list request did not settle within its read timeout. */
export class SyncReadTimeoutError extends Error {
  constructor() {
    super('Sync read timed out');
    this.name = 'SyncReadTimeoutError';
  }
}

/** A listing reached `maxListPages`; nothing of it was applied. */
export class SyncListingTooLargeError extends Error {
  constructor() {
    super('Sync listing too large');
    this.name = 'SyncListingTooLargeError';
  }
}

/**
 * Polling-based sync engine for Etebase collections.
 *
 * Tracks sync state, fetches remote changes using sync tokens,
 * pushes local changes, and emits change events for Zustand stores.
 *
 * Note: WebSocket push is not yet supported by the Etebase REST API.
 * When server support is added, this engine can be extended to use
 * WebSocket for real-time push notifications instead of polling.
 */
export class SyncEngine {
  private account: Etebase.Account | null = null;
  private status: SyncStatus = 'offline';
  private settledStatus: SyncStatus = 'offline';
  private trackedCollections: Map<string, TrackedCollection> = new Map();
  private pollTimer: ReturnType<typeof setTimeout> | null = null;
  private changeHandlers: Set<SyncEventHandler> = new Set();
  private statusHandlers: Set<StatusChangeHandler> = new Set();
  private stokenAdvanceHandlers: Set<StokenAdvanceHandler> = new Set();
  private activeReads = 0;
  private readonly waitingReads: (() => void)[] = [];
  private activePoll?: Promise<PollResult>;
  private pollsStarted = 0;
  private lastPollAt = -Infinity;
  private reconnectAttempt = 0;
  private isDestroyed = false;
  private paused = false;

  readonly options: Required<SyncEngineOptions>;
  private readonly readTimeoutsMs: Readonly<Record<string, number>>;

  constructor(options: SyncEngineOptions, private readonly onPollResult?: (success: boolean) => void, private readonly consumer?: SyncPageConsumer) {
    this.readTimeoutsMs = { ...options.readTimeoutsMs };
    this.options = {
      serverUrl: options.serverUrl,
      pollIntervalMs: options.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS,
      maxReconnectDelayMs: options.maxReconnectDelayMs ?? MAX_RECONNECT_DELAY_MS,
      enableOfflineQueue: options.enableOfflineQueue ?? true,
      readTimeoutsMs: this.readTimeoutsMs,
      maxListPages: options.maxListPages ?? 10_000,
    };
  }

  /**
   * Set the authenticated Etebase account and start syncing.
   */
  async start(account: Etebase.Account, onInitialResult?: (success: boolean) => void): Promise<void> {
    this.account = account;
    this.lastPollAt = -Infinity;
    // A deferred first read has no settled poll to restore. Keep manual sync available.
    this.settledStatus = 'synced';
    this.isDestroyed = false;
    this.reconnectAttempt = 0;
    await this.runSyncCycle(onInitialResult);
  }

  /**
   * Stop syncing and clean up.
   */
  stop(): void {
    this.isDestroyed = true;
    if (this.pollTimer) {
      clearTimeout(this.pollTimer);
      this.pollTimer = null;
    }
    this.setStatus('offline');
  }

  /**
   * Get the current sync status.
   */
  getStatus(): SyncStatus {
    return this.status;
  }

  /**
   * Track a collection type for sync.
   */
  trackCollection(collectionType: CollectionType, collectionUid: string): void {
    this.trackedCollections.set(collectionUid, {
      collectionType,
      collectionUid,
      stoken: null,
    });
  }

  /**
   * Seed the stoken for a tracked collection from durable storage.
   * Call this before `start()` to resume incremental sync from where
   * the previous process left off.
   *
   * No-op if the collection is not tracked. Existing stoken is overwritten.
   */
  setStoken(collectionUid: string, stoken: string | null): void {
    const tracked = this.trackedCollections.get(collectionUid);
    if (!tracked) return;
    this.trackedCollections.set(collectionUid, { collectionType: tracked.collectionType, collectionUid, stoken });
  }

  /**
   * Read the in-memory stoken for a tracked collection. Returns null
   * if the collection is unknown or has never synced.
   */
  getStoken(collectionUid: string): string | null {
    const tracked = this.trackedCollections.get(collectionUid);
    return tracked?.stoken ?? null;
  }

  /**
   * Remove a collection from tracking.
   */
  untrackCollection(collectionUid: string): void {
    this.trackedCollections.delete(collectionUid);
  }

  /**
   * Subscribe to change events.
   */
  onChange(handler: SyncEventHandler): () => void {
    this.changeHandlers.add(handler);
    return () => {
      this.changeHandlers.delete(handler);
    };
  }

  /**
   * Subscribe to status changes.
   */
  onStatusChange(handler: StatusChangeHandler): () => void {
    this.statusHandlers.add(handler);
    return () => {
      this.statusHandlers.delete(handler);
    };
  }

  /**
   * Subscribe to stoken-advance events. Fired each time the engine
   * successfully advances the stoken for a collection so callers can
   * persist it. Returns an unsubscribe function.
   */
  onStokenAdvance(handler: StokenAdvanceHandler): () => void {
    this.stokenAdvanceHandlers.add(handler);
    return () => {
      this.stokenAdvanceHandlers.delete(handler);
    };
  }

  /**
   * Manually trigger a sync cycle.
   */
  async syncNow(onRefreshResult?: (success: boolean) => void): Promise<void> {
    // The outer refresh owns its whole attempt, including this inner poll.
    await this.runSyncCycle(onRefreshResult ?? this.onPollResult);
  }

  /** A later timer poll can cover a foreground wake while discovery is still running. */
  get pollGeneration(): number { return this.pollsStarted; }

  /** A foreground wake replaces the timer tick. Only an explicit Retry may bypass read holds. */
  async syncOnReturn(onRefreshResult?: (success: boolean) => void): Promise<void> {
    if (!this.account || !this.canCatchUp()) return;
    if (this.pollTimer !== null) {
      clearTimeout(this.pollTimer);
      this.pollTimer = null;
    }
    await this.runSyncCycle(onRefreshResult ?? this.onPollResult, true);
  }

  /** Decide freshness at return time. A read already underway may miss a later edit. */
  async waitForStalePoll(): Promise<boolean> {
    if (this.isDestroyed || this.paused || !this.account ||
        Date.now() - this.lastPollAt < this.options.pollIntervalMs) return false;
    const poll = this.activePoll;
    if (poll && await poll.catch(() => false) === false) return false;
    return this.canCatchUp();
  }

  /** Recheck after waiting for other work. Leave failures to the retry timer. */
  canCatchUp(): boolean {
    return !this.isDestroyed && !this.paused && !this.activePoll && !this.reconnectAttempt &&
      (this.consumer?.active?.() ?? true);
  }

  private async runSyncCycle(observer?: (success: boolean) => void, scheduled = false): Promise<PollResult> {
    if (!this.account || this.isDestroyed || this.paused) return 'deferred';
    this.setStatus('syncing');
    let success: PollResult = false;
    try {
      success = await this.syncAll(scheduled);
      // A poll can end after pause(). Its outcome still counts; schedulePoll() waits for resume().
      if (!this.isDestroyed) {
        if (success === 'deferred') this.setStatus(this.settledStatus, true);
        else {
          this.lastPollAt = Date.now();
          // Retaining complete local coverage does not make a failed poll fresh.
          this.setStatus(!success && this.consumer?.accepted ? 'error' : 'synced');
          this.reconnectAttempt = 0;
        }
        this.schedulePoll();
      }
    } catch {
      this.handleSyncError();
    }
    if (success !== 'deferred') this.reportOutcome(observer, success);
    return success;
  }

  private reportOutcome(observer: ((success: boolean) => void) | undefined, success: boolean): void {
    if (!observer || this.isDestroyed) return;
    try { observer(success); } catch { /* Diagnostics must not interrupt sync. */ }
  }

  /**
   * Pause the polling loop. Use during local-heavy work like a large import
   * so the 30s poll doesn't fire `itemManager.list` (which decrypts results
   * on the main thread) while the import is encrypting items on the same
   * thread. Reversible via `resume()`. No-op if already paused or destroyed.
   */
  pause(): void {
    if (this.isDestroyed || this.paused) return;
    this.paused = true;
    if (this.pollTimer) {
      clearTimeout(this.pollTimer);
      this.pollTimer = null;
    }
  }

  /**
   * Resume polling after `pause()`. Re-arms the poll timer so the next
   * sync cycle fires after `pollIntervalMs`. No-op if not paused or destroyed.
   */
  resume(): void {
    if (this.isDestroyed || !this.paused) return;
    this.paused = false;
    if (this.account) {
      this.schedulePoll();
    }
  }

  /**
   * Whether polling is currently paused.
   */
  isPaused(): boolean {
    return this.paused;
  }

  // ── Internal ──

  private setStatus(status: SyncStatus, restored = false): void {
    if (status !== 'syncing') this.settledStatus = status;
    if (this.status !== status) {
      this.status = status;
      for (const handler of this.statusHandlers) {
        try {
          if (restored) handler(status, true);
          else handler(status);
        } catch {
          // Don't let subscriber errors break the engine
        }
      }
    }
  }

  private emitChange(event: SyncChangeEvent): void {
    for (const handler of this.changeHandlers) {
      try {
        handler(event);
      } catch {
        // Don't let subscriber errors break the engine
      }
    }
  }

  private emitStokenAdvance(event: StokenAdvanceEvent): void {
    for (const handler of this.stokenAdvanceHandlers) {
      try {
        handler(event);
      } catch {
        // Don't let subscriber errors break the engine
      }
    }
  }

  /** Force a fresh baseline without allowing an older read to overwrite it. */
  async refreshSnapshots(types?: readonly CollectionType[]): Promise<PollResult> {
    if (!this.consumer?.owns || !this.account || this.isDestroyed) return false;
    const selected = [...this.trackedCollections.values()].filter(t => this.consumer!.owns!(t.collectionType) &&
      (!types || types.includes(t.collectionType)));
    for (const t of selected) {
      this.trackedCollections.set(t.collectionUid, { ...t, recover: true });
    }
    await this.activePoll?.catch(() => false);
    if (this.isDestroyed) return 'deferred';
    return this.runSyncCycle();
  }

  private observeStage(type: CollectionType, stage: ObservedStage, succeeded: boolean, startedAt: number, error?: unknown): void {
    if (this.isDestroyed || this.paused || !(this.consumer?.active?.() ?? true)) return;
    try { this.consumer?.observeStage?.(type, stage, succeeded, startedAt, error); } catch { /* Optional diagnostics. */ }
  }

  get appliesSnapshots(): boolean { return !!this.consumer?.owns; }

  private syncAll(scheduled: boolean): Promise<PollResult> {
    if (!this.activePoll) {
      this.pollsStarted++;
      this.activePoll = this.runCollections(scheduled).finally(() => { this.activePoll = undefined; });
    }
    return this.activePoll;
  }

  private accepted(type: CollectionType, pages: AcceptedSyncPage[], group = false): void {
    // Local storage failures never turn an applied server page into a failed poll.
    try { this.consumer?.accepted?.(type, pages, group); } catch { /* Optional local copy. */ }
  }

  private async runCollections(scheduled: boolean): Promise<PollResult> {
    if (!this.account) return false;
    const collections = Array.from(this.trackedCollections.values());
    const startedAt = Date.now();
    const observations = new Map<CollectionType, Map<ObservedStage, { succeeded: boolean; error?: unknown }>>();
    const observe = (type: CollectionType): ObserveCollectionStage => (stage, succeeded, error) => {
      if (!this.consumer?.observeStage) return;
      const stages = observations.get(type) ?? new Map<ObservedStage, { succeeded: boolean; error?: unknown }>();
      const previous = stages.get(stage);
      // The first failure of a stage is the one reported.
      stages.set(stage, previous && !previous.succeeded ? previous : { succeeded, ...(!succeeded && { error }) });
      observations.set(type, stages);
    };
    // Timer polls respect the delay for failed reads. Manual Retry bypasses it.
    const held = (tracked: TrackedCollection) =>
      scheduled && tracked.retryAt !== undefined && Date.now() < tracked.retryAt;
    const groups = new Map<CollectionType, TrackedCollection[]>();
    const jobs: Promise<PollResult>[] = [];
    const replacing = new Set(this.consumer?.accepted
      ? collections.filter(t => t.recover).map(t => t.collectionType) : []);
    for (const tracked of collections) {
      if (replacing.has(tracked.collectionType) || this.consumer?.needsDomainSnapshot?.(tracked.collectionType)) {
        const group = groups.get(tracked.collectionType) ?? [];
        group.push(tracked);
        groups.set(tracked.collectionType, group);
      } else {
        jobs.push(held(tracked) ? Promise.resolve(false) : this.readCollection(tracked, observe(tracked.collectionType), scheduled));
      }
    }
    for (const [type, group] of groups) {
      // A held member skips the whole group before anything is staged, so its siblings
      // are never published as a complete snapshot without it.
      if (group.some(held)) {
        jobs.push(Promise.resolve(false));
        continue;
      }
      jobs.push((async () => {
        const staged: StagedPage[] = [];
        const results = await Promise.allSettled(group.map(t => this.readCollection(t, observe(type), false, staged)));
        const result = combinedResult(results);
        // A missing collection returns false. Other failures reject or defer and
        // still block the whole group, including any overlapping local edit.
        if (results.some(r => r.status === 'rejected' || r.value === 'deferred')) return result;
        try {
          for (const page of staged) page.check();
          for (const page of staged) page.publish();
          // Show live siblings without committing an incomplete offline snapshot
          // or advancing cursors before membership has been reconciled.
          if (result !== true) return result;
          this.consumer?.domainSnapshotApplied?.(type);
          if (staged.length === group.length) this.accepted(type, staged.map(page => page.accepted), true);
          for (const page of staged) page.acknowledge();
          observe(type)('apply', true);
          return true;
        } catch (error) {
          if (!(error instanceof SyncPageDeferred)) observe(type)('apply', false, error);
          throw error;
        }
      })());
    }
    const results = await Promise.allSettled(jobs);
    const outcome = combinedResult(results);
    for (const [type, stages] of observations) {
      for (const [stage, { succeeded, error }] of stages) {
        if (!succeeded || outcome === true) this.observeStage(type, stage, succeeded, startedAt, error);
      }
    }

    // Log individual collection failures without blocking others
    for (let i = 0; i < results.length; i++) {
      const result = results[i];
      if (result && result.status === 'rejected' && !(result.reason instanceof SyncPageDeferred)) {
        console.error('[SyncEngine] Failed to sync collection');
      }
    }
    if (results.length > 0 && results.every((result) => result.status === 'rejected' && !(result.reason instanceof SyncPageDeferred))) {
      // Only a thrown poll enters reconnect backoff. A failed snapshot group
      // returns false and still needs its per-collection delay on normal polls.
      for (const tracked of collections) tracked.retryAt = undefined;
      throw new Error('Every tracked collection failed to sync');
    }
    // Activity logging counts an incomplete poll even when other collections succeeded.
    return outcome;
  }

  private async readCollection(tracked: TrackedCollection, observe: ObserveCollectionStage, scheduled: boolean, staged?: StagedPage[]): Promise<PollResult> {
    if (!this.account) return false;

    const account = this.account;
    const current = () => !this.isDestroyed && (this.consumer?.active?.() ?? true) && this.account === account &&
      this.trackedCollections.get(tracked.collectionUid) === tracked;
    try {
      const result = await this.readCollectionPages(account, tracked, current, observe, scheduled, staged);
      if (result === true) {
        tracked.failures = undefined;
        tracked.retryAt = undefined;
      }
      return result;
    } catch (error) {
      if (!(error instanceof SyncPageDeferred) && current()) {
        if (this.readTimeoutsMs[tracked.collectionType]) {
          tracked.failures = (tracked.failures ?? 0) + 1;
          tracked.retryAt = Date.now() + Math.min(
            this.options.pollIntervalMs * Math.pow(2, tracked.failures - 1), MAX_COLLECTION_RETRY_DELAY_MS);
        }
        this.consumer?.collectionReadFailed?.(tracked.collectionType, tracked.collectionUid, error);
      }
      throw error;
    }
  }

  // Limit individual requests across all domains. A staged group must never
  // hold a slot while waiting for sibling collections to finish.
  private async read<T>(current: () => boolean, request: () => Promise<T>, collectionType?: string): Promise<T> {
    if (this.activeReads < 4) this.activeReads++;
    else await new Promise<void>(resolve => this.waitingReads.push(resolve));
    try {
      if (!current()) throw new SyncPageDeferred('Collection changed');
      const timeoutMs = collectionType ? this.readTimeoutsMs[collectionType] : undefined;
      if (!timeoutMs) return await request();
      // A request that never settles fails this collection's poll, so the poll's
      // normal failure path (and handleSyncError's backoff) retries it. The slot is
      // released; a late response is ignored.
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        return await Promise.race([request(), new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new SyncReadTimeoutError()), timeoutMs);
        })]);
      } finally {
        clearTimeout(timer);
      }
    } finally {
      const next = this.waitingReads.shift();
      if (next) next();
      else this.activeReads--;
    }
  }

  private async readCollectionPages(
    account: Etebase.Account,
    tracked: TrackedCollection,
    current: () => boolean,
    observe: ObserveCollectionStage,
    scheduled: boolean,
    staged?: StagedPage[],
  ): Promise<PollResult> {
    const begin = () => this.consumer?.begin(tracked.collectionType, tracked.collectionUid);
    const reportRead = (gone: boolean) => {
      if (!current()) return;
      try {
        if (gone) this.consumer?.collectionDeleted?.(tracked.collectionType, tracked.collectionUid);
        else this.consumer?.collectionLive?.(tracked.collectionType, tracked.collectionUid);
      } catch { /* Reporting must not interrupt sync. */ }
    };
    const previousMetadata = tracked.listedMetadataToken;
    tracked.listedMetadataToken = undefined;
    let apply = begin();
    const collectionManager = account.getCollectionManager();

    let collection: Etebase.Collection;
    try {
      collection = await this.read(current, () => collectionManager.fetch(tracked.collectionUid), tracked.collectionType);
    } catch (err) {
      if (!current()) return 'deferred';
      observe('download', false, err);
      // Leave membership reconciliation to the caller. Report the incomplete poll
      // while allowing sibling collections to keep applying their deltas.
      if (err instanceof Etebase.NotFoundError || (err instanceof Error && err.name === 'NotFoundError')) {
        reportRead(true);
        return false;
      }
      throw err;
    }
    // A collection whose key fails its pin is never reported live and its items stay as they were.
    await admitCollections(account, [collection]);
    reportRead(collection.isDeleted);
    if (collection.isDeleted && apply && this.consumer?.accepted) return false;

    // Collection metadata includes membership changes, so its token need
    // not equal the item cursor. Remember the pre-list token only on success.
    const metadata = collection.isDeleted ? undefined : collection.stoken || undefined;
    const unchanged = scheduled && metadata && metadata === previousMetadata && tracked.stoken && !tracked.recover;
    const itemManager = collectionManager.getItemManager(collection);

    // Stoken-not-found fallback: if the server has pruned the history that
    // our persisted stoken referenced (e.g. account rotation, server-side
    // compaction, or a stale cache from a different vault), the first
    // `list()` call will throw. Drop the stoken, emit an advance event so
    // callers clear their persisted copy, and retry from scratch.
    let snapshot = !!apply && (!tracked.stoken || !!tracked.recover || !!staged);
    let cursor = snapshot ? null : tracked.stoken;
    const snapshotItems: Etebase.Item[] = [];
    const seen = new Set<string>();
    let done = false;
    while (!done) {
      if (!current()) return 'deferred';
      let response: { data: Etebase.Item[]; stoken: string | null; done: boolean };
      try {
        response = unchanged && !snapshot
          ? { data: [], stoken: cursor, done: true }
          : await this.read(current, () => itemManager.list({ stoken: cursor ?? undefined }), tracked.collectionType);
      } catch (err) {
        if (!current()) return 'deferred';
        if (cursor !== null && !snapshot && this.isStokenStaleError(err)) {
          if (apply) {
            cursor = null;
            snapshot = true;
            tracked.recover = true;
            apply = begin();
            seen.clear();
            snapshotItems.length = 0;
            continue;
          }
          cursor = null;
          console.warn(
            `[SyncEngine] Stoken rejected for ${tracked.collectionUid}, falling back to full fetch`,
          );
          tracked.stoken = null;
          this.emitStokenAdvance({
            collectionType: tracked.collectionType,
            collectionUid: tracked.collectionUid,
            stoken: null,
          });
          continue;
        }
        observe('download', false, err);
        throw err;
      }

      if (!current()) return 'deferred';
      const next = response.stoken ?? null;
      // Checked before the page is buffered or applied: a capped listing writes nothing.
      if (!response.done && seen.size + 1 >= this.options.maxListPages) {
        observe('download', false, new SyncListingTooLargeError());
        throw new SyncListingTooLargeError();
      }
      if (!response.done && (!next || next === cursor || seen.has(next))) {
        observe('download', false);
        throw new Error('Invalid sync pagination');
      }
      if (next) seen.add(next);
      cursor = next;
      if (response.done) observe('download', true);
      if (apply) {
        // A persisted delta is also one complete listing. Never put a
        // partial cursor on disk or publish it ahead of a later failed page.
        const buffered = snapshot || !!this.consumer?.accepted;
        if (buffered) for (const item of response.data) snapshotItems.push(item);
        if (buffered && !response.done) continue;
        const items = buffered ? snapshotItems : response.data;
        const accepted: AcceptedSyncPage = { collection, items, previous: tracked.stoken, next, done: true, snapshot };
        try {
          const prepared = (snapshot || items.length) && await apply(items, snapshot, current);
          if (prepared) {
            if (staged) {
              staged.push({
                accepted,
                check: () => { if (!current()) throw new SyncPageDeferred('Collection changed'); prepared.check(); },
                publish: prepared.publish,
                acknowledge: () => {
                  if (!current()) throw new SyncPageDeferred('Collection changed');
                  this.advance(tracked, next);
                  tracked.listedMetadataToken = metadata;
                  tracked.recover = false;
                },
              });
              return true;
            }
            prepared.check();
            prepared.publish();
          }
          if (current() && (prepared || !items.length)) this.accepted(tracked.collectionType, [accepted]);
        } catch (error) {
          if (!current() || error instanceof SyncPageDeferred) return 'deferred';
          tracked.recover = true;
          observe('apply', false, error);
          throw error;
        }
        if (!current()) return 'deferred';
        if (response.done) observe('apply', true);
        tracked.recover = false;
      } else if (response.data.length > 0) {
        const createdOrUpdated: string[] = [];
        const deleted: string[] = [];

        for (const item of response.data) {
          if (item.isDeleted) {
            deleted.push(item.uid);
          } else {
            createdOrUpdated.push(item.uid);
          }
        }

        if (createdOrUpdated.length > 0) {
          this.emitChange({
            collectionType: tracked.collectionType,
            collectionUid: tracked.collectionUid,
            itemUids: createdOrUpdated,
            changeType: 'updated',
            timestamp: Date.now(),
          });
        }

        if (deleted.length > 0) {
          this.emitChange({
            collectionType: tracked.collectionType,
            collectionUid: tracked.collectionUid,
            itemUids: deleted,
            changeType: 'deleted',
            timestamp: Date.now(),
          });
        }
      }

      this.advance(tracked, next);
      done = response.done;
      if (done) tracked.listedMetadataToken = metadata;
      if (!done && apply) apply = begin();
    }
    return true;
  }

  private advance(tracked: TrackedCollection, stoken: string | null): void {
    if (tracked.stoken === stoken) return;
    tracked.stoken = stoken;
    this.emitStokenAdvance({ collectionType: tracked.collectionType, collectionUid: tracked.collectionUid, stoken });
  }

  /**
   * Heuristic for "stoken refers to history we no longer have". Etebase
   * surfaces this as a 409/stoken-mismatch error; the message text is the
   * most reliable signal across the various Etebase server versions we
   * support. Conservative — we only fall back when the message clearly
   * names the stoken so we don't mask real network errors.
   */
  private isStokenStaleError(err: unknown): boolean {
    if (!err) return false;
    const msg = err instanceof Error ? err.message : String(err);
    return /stoken|sync token|history|410|gone/i.test(msg);
  }

  private schedulePoll(delay = this.options.pollIntervalMs): void {
    if (this.isDestroyed || this.paused || this.pollTimer !== null) return;
    this.pollTimer = setTimeout(() => {
      this.pollTimer = null;
      void this.runSyncCycle(this.onPollResult, true);
    }, delay);
  }

  private handleSyncError(): void {
    if (this.isDestroyed) return;
    this.setStatus('error');
    if (this.paused) return;

    // Replace the normal poll with exponential backoff after a manual failure.
    if (this.pollTimer !== null) {
      clearTimeout(this.pollTimer);
      this.pollTimer = null;
    }
    const delay = Math.min(
      BASE_RECONNECT_DELAY_MS * Math.pow(2, this.reconnectAttempt),
      this.options.maxReconnectDelayMs,
    );
    this.reconnectAttempt++;
    this.schedulePoll(delay);
  }
}
