//! Keep the provider version by retiring one proposal in the private mirror.
//! A confirmation belongs to one published snapshot and is never replayed.

use super::*;

pub(super) struct Review {
    collection: String,
    revision: String,
    cursor: String,
    control_revision: String,
    operation: String,
    operation_revision: String,
}

impl Review {
    pub(super) fn new(
        root: &Collection,
        control_revision: &str,
        uid: &str,
        revision: &str,
    ) -> Option<Self> {
        Some(Self {
            collection: root.uid().to_owned(),
            revision: root.etag().to_owned(),
            cursor: root.stoken()?.to_owned(),
            control_revision: control_revision.to_owned(),
            operation: uid.to_owned(),
            operation_revision: revision.to_owned(),
        })
    }

    fn keep(&self, open: &Open, me: &str) -> Attempt<ListStatus> {
        let manager = open
            .account
            .collection_manager()
            .map_err(|e| open.failure(&e))?;
        let root = manager
            .fetch(&self.collection, None)
            .map_err(|e| open.failure(&e))?;
        if root.uid() != self.collection
            || root.is_deleted()
            || !root.has_explicit_type()
            || !matches!(root.verify(), Ok(true))
            || root.collection_type().ok().as_deref() != Some(TYPE)
            || root.access_level() != CollectionAccessLevel::Admin
            || root.etag() != self.revision
            || root.stoken() != Some(self.cursor.as_str())
        {
            return Ok(ListStatus::Conflict);
        }
        open.admit(std::slice::from_ref(&root))?;
        let bytes = root.content().map_err(|_| Failure::Other)?;
        let header = wire::Header::read(&bytes).ok_or(Failure::Other)?;
        let items = manager.item_manager(&root).map_err(|e| open.failure(&e))?;
        let control = items
            .fetch(&header.control_uid, None)
            .map_err(|e| open.failure(&e))?;
        let mut operation = items
            .fetch(&self.operation, None)
            .map_err(|e| open.failure(&e))?;
        if !matches_revision(&control, &header.control_uid, &self.control_revision)
            || !matches_revision(&operation, &self.operation, &self.operation_revision)
        {
            return Ok(ListStatus::Conflict);
        }
        let marker = control.content().map_err(|_| Failure::Other)?;
        let original = operation.content().map_err(|_| Failure::Other)?;
        let Some(updated) = header.discard(&marker, operation.uid(), &original) else {
            return Ok(ListStatus::Conflict);
        };
        operation.set_content(&updated).map_err(|_| Failure::Other)?;
        if !open.private_replica(&root, me)? {
            return Ok(ListStatus::Refused);
        }
        let collection = root.item().map_err(|_| Failure::Other)?;
        let options = FetchOptions::new().stoken(root.stoken());
        let reply = items.transaction_deps(
            std::iter::once(&operation),
            [&collection, &control].into_iter(),
            Some(&options),
        );
        Ok(open.outcome(&root, reply)?.status)
    }
}

fn matches_revision(item: &Item, uid: &str, revision: &str) -> bool {
    item.uid() == uid
        && !item.is_deleted()
        && matches!(item.verify(), Ok(true))
        && item.etag() == revision
}

impl RealAccount {
    pub(crate) fn keep_replica(
        &mut self,
        owner: &SessionState,
        review_id: &str,
    ) -> Result<ListStatus> {
        let SessionState::SignedIn {
            username,
            hosted: false,
            ..
        } = owner
        else {
            return Err(CoreError::AccessUnconfirmed);
        };
        let open = self.sharing_write(owner, true)?;
        if !open.is_read || !open.queue.is_empty() || open.copy.is_unread() {
            return Err(CoreError::AccessUnconfirmed);
        }
        let review = self
            .open
            .as_mut()
            .and_then(|open| open.replicas.reviews.remove(review_id))
            .ok_or(CoreError::AccessUnconfirmed)?;
        // A changed cursor invalidates all pending comparisons. Even an unanswered
        // transaction may have advanced it. Require a fresh read and a new choice.
        if let Some(open) = &mut self.open {
            open.replicas.stop();
        }
        let result = self.sharing_read(owner, |open| review.keep(open, username));
        lock(&self.view).replicas.clear();
        self.tell(CHANGES);
        self.discover_replicas();
        result
    }
}
