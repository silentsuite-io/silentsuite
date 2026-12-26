/*
* Copyright © 2013 – 2015 Ricki Hirner (bitfire web engineering).
* All rights reserved. This program and the accompanying materials
* are made available under the terms of the GNU Public License v3.0
* which accompanies this distribution, and is available at
* http://www.gnu.org/licenses/gpl.html
*/

//! Upload and remote listing policy for Android's SyncManager. One listing per
//! collection and run, after uploads. Adapters own SDK, provider and durable state.
//! The steps are async so that a caller can do the adapter's work between two polls, all on
//! its own thread. There is no executor and nothing here waits for anything else.

#![forbid(unsafe_code)]
// A run never moves to another thread, so its futures need no Send bound.
#![allow(async_fn_in_trait)]

pub mod restore;
pub mod runner;
pub mod upload;

use std::collections::HashSet;

const MAX_ITEM_PAGES: usize = 20_000;

pub struct Item<'a> {
    pub uid: &'a str,
    pub etag: &'a str,
    pub deleted: bool,
}

#[derive(Clone, Copy)]
pub enum Collection {
    Calendar,
    Tasks,
    AddressBook { writable: bool },
}

#[derive(Default)]
pub struct Local<'a> {
    /// Accepted upload for this UID, only while its snapshot still reports pending.
    pub pending_upload_etag: Option<&'a str>,
    /// Includes pending deletions and edits to recurring exceptions.
    pub pending: bool,
    /// Set only for a local contact, never a group or the cached server copy.
    pub contact_etag: Option<&'a str>,
}

#[derive(Debug, PartialEq, Eq)]
pub enum Action {
    /// Apply a live item or tombstone. Reuse still requires the provider's own
    /// checks (matching revision, birthday mode, pending labels, etc.).
    /// On task replay leave a matching stored revision alone and still persist the cache.
    Apply { may_reuse: bool },
    /// Keep the provider edit. Contacts still need decoding, category projection
    /// and group membership staging before the cache can be updated.
    KeepEdit,
}

pub enum Applied<E> {
    /// Provider work and persistItem (including its equal-etag check) succeeded.
    Persisted,
    /// Invalid item or oversized provider row. The listing decides whether to
    /// mark it failed or propagate the original error for tasks.
    Invalid(E),
}

/// All errors, including cancellation, abort the run. Check cancellation before
/// each item and before committing. Never translate storage errors into bad rows.
pub trait Destination {
    type Error;

    fn check_run(&mut self) -> Result<(), Self::Error>;
    /// May borrow an accepted upload revision from this item, or a revision from the provider.
    async fn local<'a>(&'a mut self, item: &'a Item<'_>) -> Result<Local<'a>, Self::Error>;
    async fn apply(
        &mut self,
        item: &Item<'_>,
        action: Action,
    ) -> Result<Applied<Self::Error>, Self::Error>;
    async fn mark_failure(&mut self, uid: &str) -> Result<(), Self::Error>;
    async fn save_cursor(&mut self, cursor: &str) -> Result<(), Self::Error>;
    /// Reconcile memberships even when the collection token skipped the fetch.
    async fn post_process(&mut self) -> Result<(), Self::Error>;
    /// Certify via onListingCompleted only after a fully resolved done page.
    async fn complete(&mut self, cursor: Option<&str>) -> Result<(), Self::Error>;
    async fn clear_failure(&mut self, uid: &str) -> Result<(), Self::Error>;
}

pub struct Listing {
    collection: Collection,
    rebuild: bool,
    blocked: HashSet<String>,
    unresolved: HashSet<String>,
    cursor: Option<String>,
    seen: HashSet<String>,
    pages: usize,
}

#[must_use]
pub enum Progress {
    More(Listing),
    Skipped,
    Complete,
    Unresolved(usize),
    Stalled,
}

impl Listing {
    /// Supply the failed UID set read at run start (empty for tasks).
    pub fn new(
        collection: Collection,
        shared: Option<String>,
        rebuild: bool,
        blocked: HashSet<String>,
    ) -> Self {
        let cursor = if rebuild || !blocked.is_empty() {
            None
        } else {
            shared
        };
        Self {
            collection,
            rebuild,
            unresolved: blocked.clone(),
            blocked,
            seen: cursor.iter().cloned().collect(),
            cursor,
            pages: 0,
        }
    }

    fn replaying(&self) -> bool {
        self.rebuild || !self.blocked.is_empty()
    }

    /// Call before each fetch. Only More requests a page. An unchanged token
    /// still requires finalization, but cannot certify a listing.
    pub async fn before_fetch<D: Destination>(
        self,
        remote_ctag: Option<&str>,
        dest: &mut D,
    ) -> Result<Progress, D::Error> {
        if self.replaying() || self.cursor() != remote_ctag {
            return Ok(Progress::More(self));
        }
        self.finish(false, dest).await
    }

    pub fn cursor(&self) -> Option<&str> {
        self.cursor.as_deref()
    }

    /// None skips both provider and cache, preserving the upload base and any failure.
    pub fn action(&self, item: &Item<'_>, local: Local<'_>) -> Option<Action> {
        let blocked = self.blocked.contains(item.uid);
        if local.pending_upload_etag == Some(item.etag) {
            return None;
        }
        // Only the provider can validate a repair and preserve a conflicting edit
        // before restoring the original. KeepEdit alone would cache unreadable data.
        if blocked {
            if local.pending && item.deleted {
                return None;
            }
            return Some(Action::Apply { may_reuse: false });
        }
        let protect = match self.collection {
            Collection::AddressBook { writable } => {
                writable
                    && (self.replaying()
                        || (!item.deleted && local.contact_etag == Some(item.etag)))
            }
            Collection::Calendar | Collection::Tasks => self.replaying(),
        };
        if local.pending && protect {
            // A live revision becomes the next upload base. A deletion must never replace it.
            return (!item.deleted).then_some(Action::KeepEdit);
        }
        let reusable = match self.collection {
            Collection::Tasks => self.replaying(),
            Collection::Calendar | Collection::AddressBook { .. } => {
                !self.blocked.is_empty() && !self.rebuild
            }
        };
        Some(Action::Apply {
            // A dirty read-only contact must still be restored even at the listed revision.
            may_reuse: reusable && !item.deleted && !local.pending,
        })
    }

    /// Consumes the current request. On error restart from durable state.
    pub async fn apply_page<D: Destination>(
        mut self,
        items: &[Item<'_>],
        cursor: Option<&str>,
        done: bool,
        dest: &mut D,
    ) -> Result<Progress, D::Error> {
        for item in items {
            dest.check_run()?;
            let local = dest.local(item).await?;
            if let Some(action) = self.action(item, local) {
                match dest.apply(item, action).await? {
                    Applied::Persisted => {
                        self.unresolved.remove(item.uid);
                    }
                    Applied::Invalid(error) => {
                        if matches!(self.collection, Collection::Tasks) {
                            return Err(error);
                        }
                        dest.check_run()?;
                        dest.mark_failure(item.uid).await?;
                        self.unresolved.insert(item.uid.to_owned());
                    }
                }
            }
        }

        dest.check_run()?;
        // SyncManager checkpoints applied pages before PagedListingGuard, even
        // during a rebuild. A retry must retain its old cursor until certification.
        if self.blocked.is_empty() && self.unresolved.is_empty() {
            if let Some(token) = cursor {
                dest.save_cursor(token).await?;
            }
        }
        self.pages += 1;
        if !done {
            let Some(token) = cursor else {
                return Ok(Progress::Stalled);
            };
            if self.pages >= MAX_ITEM_PAGES || !self.seen.insert(token.to_owned()) {
                return Ok(Progress::Stalled);
            }
            self.cursor = Some(token.to_owned());
            return Ok(Progress::More(self));
        }

        self.cursor = cursor.map(str::to_owned);
        self.finish(true, dest).await
    }

    async fn finish<D: Destination>(self, done: bool, dest: &mut D) -> Result<Progress, D::Error> {
        dest.check_run()?;
        if !self.unresolved.is_empty() {
            for uid in self.blocked.difference(&self.unresolved) {
                dest.clear_failure(uid).await?;
            }
            return Ok(Progress::Unresolved(self.unresolved.len()));
        }
        dest.post_process().await?;
        dest.check_run()?;
        if !done {
            return Ok(Progress::Skipped);
        }
        dest.complete(self.cursor()).await?;
        if !self.blocked.is_empty() {
            if let Some(token) = self.cursor() {
                dest.save_cursor(token).await?;
            }
            for uid in &self.blocked {
                dest.clear_failure(uid).await?;
            }
        }
        Ok(Progress::Complete)
    }
}

#[cfg(test)]
mod random_tests;
#[cfg(test)]
mod tests;

/// The test adapters never wait, so the first poll finishes every call.
#[cfg(test)]
trait Now: std::future::Future + Sized {
    fn now(self) -> Self::Output {
        let mut context = std::task::Context::from_waker(std::task::Waker::noop());
        match std::pin::pin!(self).poll(&mut context) {
            std::task::Poll::Ready(output) => output,
            std::task::Poll::Pending => panic!("a test adapter waited"),
        }
    }
}

#[cfg(test)]
impl<F: std::future::Future> Now for F {}
