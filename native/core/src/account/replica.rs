//! Read the private calendars mirrored by another client. These are SDK collections,
//! independent of the server's hosted calendar endpoint and its polling cursor.
//! Stage one page at a time so ordinary sync and local edits can run between pages.
use super::*;
use connections::Connected;

mod resolution;
mod wire;
use resolution::Review;

const TYPE: &str = "silentsuite.external.vevent.v1";
const CHANGES: &[CoreChange] = &[CoreChange::Calendars, CoreChange::Events];

#[derive(Default)]
pub(super) struct Watch {
    reviews: BTreeMap<String, Review>,
    read: Option<Read>,
    next: Option<Instant>,
}

#[derive(Default)]
struct Read {
    reviews: BTreeMap<String, Review>,
    roots: BTreeMap<String, Collection>,
    listed: bool,
    token: Option<String>,
    seen: HashSet<String>,
    items: BTreeMap<String, (String, Vec<u8>)>,
    bytes: usize,
    compared_bytes: usize,
    ready: BTreeMap<String, Connected>,
}

impl Watch {
    pub(super) fn ready(&self) -> bool {
        self.read.is_some()
    }

    pub(super) fn after_sync(&mut self) {
        if self.next.is_some_and(|time| Instant::now() >= time) {
            self.start();
        }
    }

    fn start(&mut self) {
        self.read = Some(Read::default());
        self.next = None;
    }

    pub(super) fn stop(&mut self) {
        self.reviews.clear();
        if self.read.take().is_some() || self.next.is_some() {
            self.next = Some(Instant::now());
        }
    }
}

impl RealAccount {
    pub(crate) fn discover_replicas(&mut self) {
        if let Some(open) = &mut self.open {
            if open.is_connected
                && open.is_listed
                && open.due.is_some()
                && !open.is_locked()
                && !open.kept.signed_in.borrow().server.hosted
            {
                open.replicas.start();
            }
        }
    }

    pub(super) fn replica_page(&mut self) {
        let Some(open) = &mut self.open else {
            return;
        };
        let Some(mut read) = open.replicas.read.take() else {
            return;
        };
        let result = if open.is_connected && !open.is_locked() {
            let me = open.kept.signed_in.borrow().username.clone();
            contained(|| read.page(open, &me)).unwrap_or(Err(Failure::Other))
        } else {
            Err(Failure::Offline)
        };
        if open.session.has_ended() {
            self.stop(&Failure::SessionEnded);
            return;
        }
        if matches!(result, Ok(false)) {
            open.replicas.read = Some(read);
            return;
        }
        // Never publish a partial read or keep showing a revoked collection.
        if result.is_err() {
            read.ready.clear();
            read.reviews.clear();
        }
        open.replicas.reviews = read.reviews;
        let delay = if result.is_ok() && read.ready.is_empty() {
            900
        } else {
            60
        };
        open.replicas.next = Some(Instant::now() + Duration::from_secs(delay));
        let mut view = lock(&self.view);
        if !view.replicas.is_empty() || !read.ready.is_empty() {
            view.replicas = read.ready;
            drop(view);
            self.tell(CHANGES);
        }
    }
}

impl Read {
    fn advance(&mut self, next: Option<&str>) -> Attempt<bool> {
        if self.seen.len() >= MOST_COLLECTION_PAGES {
            return Err(Failure::Other);
        }
        export::advance(&mut self.token, next, &mut self.seen)?;
        Ok(false)
    }

    fn page(&mut self, open: &Open, me: &str) -> Attempt<bool> {
        let manager = open
            .account
            .collection_manager()
            .map_err(|e| open.failure(&e))?;
        let options = FetchOptions::new()
            .stoken(self.token.as_deref())
            .limit(ITEMS_IN_A_PAGE);
        if !self.listed {
            let page = manager
                .list(TYPE, Some(&options))
                .map_err(|e| open.failure(&e))?;
            for root in page.data() {
                // Older servers also return memberships without a type here.
                if !root.has_explicit_type()
                    || root.is_deleted()
                    || root.access_level() != CollectionAccessLevel::Admin
                    || root.collection_type().ok().as_deref() != Some(TYPE)
                {
                    self.roots.remove(root.uid());
                    continue;
                }
                if !matches!(root.verify(), Ok(true)) || self.roots.len() >= 100 {
                    return Err(Failure::Other);
                }
                self.roots.insert(root.uid().to_owned(), root.clone());
            }
            for removed in page.removed_memberships().into_iter().flatten() {
                self.roots.remove(removed.uid());
            }
            if !page.done() {
                return self.advance(page.stoken());
            }
            if !self.roots.is_empty() && page.stoken().is_none_or(str::is_empty) {
                return Err(Failure::Other);
            }
            self.listed = true;
            self.token = None;
            self.seen.clear();
            return Ok(self.roots.is_empty());
        }

        let (id, root) = self.roots.first_key_value().ok_or(Failure::Other)?;
        if self.token.is_none() {
            open.admit(std::slice::from_ref(root))?;
            if !open.private_replica(root, me)? {
                self.roots.pop_first();
                return Ok(self.roots.is_empty());
            }
        }
        let items = manager.item_manager(root).map_err(|e| open.failure(&e))?;
        let page = items.list(Some(&options)).map_err(|e| open.failure(&e))?;
        for item in page.data() {
            if !matches!(item.verify(), Ok(true)) {
                return Err(Failure::Other);
            }
            if item.is_deleted() {
                self.items.remove(item.uid());
                continue;
            }
            let bytes = item.content().map_err(|_| Failure::Other)?;
            self.bytes = self.bytes.checked_add(bytes.len()).ok_or(Failure::Other)?;
            if self.bytes > 32 * 1024 * 1024 || self.items.len() >= 5000 {
                return Err(Failure::Other);
            }
            self.items
                .insert(item.uid().to_owned(), (item.etag().to_owned(), bytes));
        }
        if !page.done() {
            return self.advance(page.stoken());
        }
        if page.stoken().is_none_or(str::is_empty) && !self.items.is_empty() {
            return Err(Failure::Other);
        }
        // A change during pagination invalidates the entire generation, including
        // access checks and the control record from which the epoch was read.
        let fresh = manager.fetch(id, None).map_err(|e| open.failure(&e))?;
        if !fresh.has_explicit_type()
            || fresh.uid() != id
            || !matches!(fresh.verify(), Ok(true))
            || fresh.is_deleted()
            || fresh.collection_type().ok().as_deref() != Some(TYPE)
            || fresh.access_level() != CollectionAccessLevel::Admin
            || fresh.etag() != root.etag()
            || fresh.stoken() != root.stoken()
            || fresh.stoken().is_none_or(str::is_empty)
        {
            return Err(Failure::Other);
        }
        open.admit(std::slice::from_ref(&fresh))?;
        if open.private_replica(&fresh, me)? {
            if let Some((id, calendar)) = self.project(&fresh) {
                self.ready.insert(id, calendar);
            }
        }
        self.roots.pop_first();
        self.items.clear();
        self.token = None;
        self.seen.clear();
        Ok(self.roots.is_empty())
    }

    fn project(&mut self, root: &Collection) -> Option<(String, Connected)> {
        let header = wire::Header::read(&root.content().ok()?)?;
        let (control_revision, control_frame) = self.items.get(&header.control_uid)?;
        let control = header.control(control_frame)?;
        let mut list = CollectionView {
            kind: Kind::Event,
            ..CollectionView::default()
        };
        let meta = root.meta().ok()?;
        list.name = meta
            .name()
            .filter(|s| !s.trim().is_empty())
            .unwrap_or("Connected calendar")
            .to_owned();
        list.color = meta
            .color()
            .and_then(crate::view::read_color)
            .unwrap_or_else(|| "#10B981".to_owned());
        for (uid, (revision, bytes)) in &self.items {
            let Some(text) = header.event(uid, bytes, control.epoch) else {
                continue;
            };
            if !wire::one_series(&text) {
                continue;
            }
            if let Some(event) = StoredItem::read(Kind::Event, revision.clone(), text) {
                list.items.insert(uid.clone(), event);
            }
        }
        let id = format!(
            "caldav:replica:{}:{}:{}",
            root.uid(),
            header.connection_id,
            control.epoch
        );
        // Resolve names against this generation only. Several proposals can
        // refer to the same large event, so bound the repeated display title.
        let mut proposals = Vec::new();
        for (uid, (revision, bytes)) in &self.items {
            let Some(op) = header.proposal(uid, bytes) else {
                continue;
            };
            let current = op.epoch == control.epoch;
            let name = list.items.get(&op.event_uid).filter(|_| current);
            let title = name
                .and_then(StoredItem::event_title)
                .unwrap_or(&op.title)
                .chars()
                .take(1024)
                .collect();
            // Repeated proposals can refer to the same large event. Limit the
            // additional parsing across the entire refresh, including failed reviews.
            let comparison = name
                .filter(|_| op.state == "conflict" && control.state == "active")
                .and_then(|_| self.items.get(&op.event_uid))
                .and_then(|(_, event)| {
                    let total = self.compared_bytes.checked_add(event.len())?;
                    if total > 32 * 1024 * 1024 {
                        return None;
                    }
                    self.compared_bytes = total;
                    header.review(control_frame, event, bytes)
                })
                .filter(|values| values.len() == op.changes.len());
            let can_apply = comparison.is_some();
            let mut values = comparison.into_iter().flatten();
            let review_id = if current && control.state == "active" && op.decidable() {
                let key = with_stamp(|stamp| stamp.uid.to_owned());
                let mut review = Review::new(root, control_revision, uid, revision)?;
                if can_apply {
                    let (etag, _) = self.items.get(&op.event_uid)?;
                    review.event = Some((op.event_uid.clone(), etag.clone()));
                }
                self.reviews.insert(key.clone(), review);
                Some(key)
            } else {
                None
            };
            let changes = op
                .changes
                .into_iter()
                .map(|(field, proposed)| ReplicaField {
                    field,
                    proposed,
                    provider: values.next().map(|value| ReplicaValue { value }),
                })
                .collect();
            proposals.push(ReplicaProposal {
                review_id,
                can_apply,
                title,
                action: op.action,
                state: op.state,
                paused: !current || control.state != "active",
                occurrence: op.occurrence,
                changes,
            });
        }
        let status = ReplicaStatus {
            proposals,
            state: control.state,
            last_confirmed_exchange: control.last_confirmed_exchange,
        };
        Some((id, Connected::replica(list, status)))
    }
}

impl Open {
    fn private_replica(&self, root: &Collection, me: &str) -> Attempt<bool> {
        if !self.other_members(root, me)?.is_empty() {
            return Ok(false);
        }
        let manager = self
            .account
            .invitation_manager()
            .map_err(|e| self.failure(&e))?;
        let mut shared = false;
        self.sharing_pages(|options| {
            let page = manager.list_outgoing(Some(options))?;
            shared |= page
                .data()
                .iter()
                .any(|invite| invite.collection() == root.uid());
            Ok((page.done(), page.iterator().map(str::to_owned)))
        })?;
        Ok(!shared)
    }
}
