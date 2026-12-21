import type { CollectionType } from './constants.js';

export type SyncStatus = 'synced' | 'syncing' | 'offline' | 'error';

export type ChangeType = 'created' | 'updated' | 'deleted';

export interface SyncChangeEvent {
  collectionType: CollectionType;
  collectionUid: string;
  itemUids: string[];
  changeType: ChangeType;
  timestamp: number;
}

export type CollectionAccessLevel = 'admin' | 'readWrite' | 'readOnly';

export interface SyncEngineOptions {
  serverUrl: string;
  pollIntervalMs?: number;
  maxReconnectDelayMs?: number;
  enableOfflineQueue?: boolean;
  /**
   * Per collection type (e.g. 'etebase.vcard'): fail a metadata or list request that has not
   * settled after this many ms. A collection of such a type that fails while a sibling syncs is
   * then read by timer polls only after a growing delay (manual syncs read it at once).
   */
  readTimeoutsMs?: Record<string, number>;
  /**
   * Pages one collection listing may take. A listing that would need more is abandoned before any
   * of it is applied and fails with `SyncListingTooLargeError`. Default: far above any real collection.
   */
  maxListPages?: number;
}

/**
 * Etebase item metadata. The Etebase type specs use `name`, `mtime`, and an
 * optional `type`; unknown keys written by other clients are preserved.
 */
export interface ItemMeta {
  name?: string;
  mtime?: number;
  type?: string;
  [key: string]: unknown;
}
