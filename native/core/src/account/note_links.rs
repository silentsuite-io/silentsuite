//! Links live only in a private account collection. Neither endpoint stores
//! the other's ID, even when the note or contact itself is shared.
use super::*;
use serde::{Deserialize, Serialize};

const COLLECTION: &str = "silentsuite.note-contact-links";
const MAX_COUNTER: u64 = (1 << 53) - 1;

#[derive(Clone, Debug, PartialEq, Eq, PartialOrd, Ord, Deserialize, Serialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct Endpoint {
    collection_uid: String,
    item_uid: String,
}

fn uid(value: &str) -> bool {
    (20..=43).contains(&value.len())
        && value
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'_' | b'-'))
}

impl Endpoint {
    fn parse(id: &str) -> Result<Self> {
        let (collection, item) = id.split_once('/').ok_or(CoreError::NotFound)?;
        if !uid(collection) || !uid(item) {
            return Err(CoreError::NotFound);
        }
        Ok(Self {
            collection_uid: collection.to_owned(),
            item_uid: item.to_owned(),
        })
    }

    fn id(&self) -> String {
        format!("{}/{}", self.collection_uid, self.item_uid)
    }

    fn valid(&self) -> bool {
        uid(&self.collection_uid) && uid(&self.item_uid)
    }
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct Record {
    note: Endpoint,
    contact: Endpoint,
    v: u8,
    root_uid: String,
    item_uid: String,
    counter: u64,
    active: bool,
}

impl Record {
    fn read(bytes: &[u8], root: &str, item: &str) -> Option<Self> {
        // The serialized fields are all ASCII. Check the bound before parsing.
        if bytes.len() > 512 {
            return None;
        }
        let row: Self = serde_json::from_slice(bytes).ok()?;
        (row.v == 1
            && row.root_uid == root
            && row.item_uid == item
            && uid(root)
            && uid(item)
            && row.note.valid()
            && row.contact.valid()
            && (1..=MAX_COUNTER).contains(&row.counter))
        .then_some(row)
    }

    fn key(&self) -> (Endpoint, Endpoint) {
        (self.note.clone(), self.contact.clone())
    }
}

type Records = BTreeMap<(Endpoint, Endpoint), Record>;

fn merge(rows: &mut Records, row: Record) {
    // At the same counter an unlink wins regardless of listing order.
    let key = row.key();
    if rows
        .get(&key)
        .is_none_or(|old| row.counter > old.counter || (row.counter == old.counter && !row.active))
    {
        rows.insert(key, row);
    }
}

fn stamp(manager: &etebase::managers::CollectionManager, root: &Collection) -> Attempt<Vec<u8>> {
    let key_id = fingerprint(root).ok_or(Failure::Other)?;
    let binding = serde_json::to_vec(&(2, root.uid(), key_id)).map_err(|_| Failure::Other)?;
    let mac = manager
        .private_note_link_mac(&binding)
        .map_err(|_| Failure::Other)?;
    let value = etebase::utils::to_base64(&mac).map_err(|_| Failure::Other)?;
    // Fixed order and no whitespace, matching the web client's JSON.stringify.
    Ok(format!("\x02{{\"v\":2,\"mac\":\"{value}\"}}").into_bytes())
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct Legacy {
    v: u8,
    root_uid: String,
}

// The web cache nests three MessagePack arrays and stores UIDs as bytes.
// Translate the container only. The SDK still verifies and reads the marker.
fn web_cache(data: &[u8]) -> Option<Vec<u8>> {
    use serde_bytes::ByteBuf;
    type Root = (u8, ByteBuf, u8, Option<String>, ByteBuf, ByteBuf);
    type Entry = (u8, ByteBuf, u8, Option<ByteBuf>, Option<ByteBuf>, ByteBuf);
    type Revision = (ByteBuf, ByteBuf, bool, Vec<(ByteBuf, ByteBuf)>);
    let (1, key, level, token, item, kind): Root = rmp_serde::from_slice(data).ok()? else {
        return None;
    };
    let (1, id, 1, encryption, etag, rev): Entry = rmp_serde::from_slice(&item).ok()? else {
        return None;
    };
    let (tag, meta, deleted, chunks): Revision = rmp_serde::from_slice(&rev).ok()?;
    let encode = |bytes: &ByteBuf| etebase::utils::to_base64(bytes);
    let chunks = chunks
        .into_iter()
        .map(|(uid, body)| Some((encode(&uid).ok()?, body)))
        .collect::<Option<Vec<_>>>()?;
    let content = (encode(&tag).ok()?, meta, deleted, chunks);
    let revision = etag.as_ref().map(encode).transpose().ok()?;
    let item = (encode(&id).ok()?, 1u8, encryption, content, revision);
    let collection = rmp_serde::to_vec(&(item, level, key, kind, token)).ok()?;
    rmp_serde::to_vec(&(1u8, collection)).ok()
}

fn legacy_marker(manager: &etebase::managers::CollectionManager, id: &str, data: &[u8]) -> bool {
    contained(|| {
        let marker = manager.cache_load(&web_cache(data)?).ok()?;
        if marker.is_deleted()
            || !marker.verify().ok()?
            || marker.collection_type().ok()? != COLLECTION
        {
            return None;
        }
        let payload: Legacy = serde_json::from_slice(&marker.content().ok()?).ok()?;
        Some(payload.v == 1 && payload.root_uid == id)
    })
    .flatten()
        == Some(true)
}

type Key = (Endpoint, Endpoint);

struct Target {
    root: Collection,
    items: BTreeMap<Key, Item>,
}

#[derive(Default)]
struct Inventory {
    target: Option<Target>,
    records: Records,
    counter: u64,
}

impl Open {
    fn link_inventory(&self, me: &str) -> Attempt<Inventory> {
        let manager = self
            .account
            .collection_manager()
            .map_err(|e| self.failure(&e))?;
        let mut ids = BTreeSet::new();
        let mut seen = HashSet::new();
        let mut cursor: Option<String> = None;
        loop {
            let options = FetchOptions::new().stoken(cursor.as_deref());
            let page = manager
                .list(COLLECTION, Some(&options))
                .map_err(|e| self.failure(&e))?;
            for root in page.data() {
                if uid(root.uid()) && !root.is_deleted() {
                    ids.insert(root.uid().to_owned());
                } else {
                    ids.remove(root.uid());
                }
            }
            for removed in page.removed_memberships().into_iter().flatten() {
                ids.remove(removed.uid());
            }
            if page.done() {
                if !ids.is_empty() && page.stoken().is_none_or(str::is_empty) {
                    return Err(Failure::Other);
                }
                break;
            }
            if seen.len() >= MOST_COLLECTION_PAGES {
                return Err(Failure::Other);
            }
            export::advance(&mut cursor, page.stoken(), &mut seen)?;
        }
        let mut inventory = Inventory::default();
        let mut legacy = Records::new();
        for id in ids {
            let root = manager.fetch(&id, None).map_err(|e| self.failure(&e))?;
            if root.uid() != id {
                return Err(Failure::Other);
            }
            let content = contained(|| {
                if !root.verify().ok()?
                    || root.is_deleted()
                    || root.collection_type().ok()? != COLLECTION
                {
                    return None;
                }
                root.content().ok()
            });
            let Some(content) = content.flatten() else {
                if root.access_level() != CollectionAccessLevel::Admin {
                    continue;
                }
                return Err(Failure::Other);
            };
            if content.len() > 4096 {
                continue;
            }
            let stamped = match content.first() {
                Some(2)
                    if aws_lc_rs::constant_time::verify_slices_are_equal(
                        &content,
                        &stamp(&manager, &root)?,
                    )
                    .is_ok() =>
                {
                    true
                }
                Some(1) if legacy_marker(&manager, &id, &content[1..]) => false,
                _ => continue,
            };
            if root.access_level() != CollectionAccessLevel::Admin
                || root.stoken().is_none_or(str::is_empty)
                || !self.other_members(&root, me)?.is_empty()
            {
                if stamped {
                    return Err(Failure::Other);
                }
                continue;
            }
            let pin = fingerprint(&root).ok_or(Failure::Other)?;
            match self.pins.admit(&[(id.clone(), pin)]) {
                Ok(()) => {}
                Err(pins::PinError::Mismatch) if !stamped => continue,
                Err(_) => return Err(Failure::Other),
            }
            let Some((records, items)) = self.link_rows(&root)? else {
                if stamped {
                    return Err(Failure::Other);
                }
                continue;
            };
            let after = manager.fetch(&id, None).map_err(|e| self.failure(&e))?;
            self.admit(std::slice::from_ref(&after))?;
            if after.uid() != id
                || after.is_deleted()
                || !matches!(after.verify(), Ok(true))
                || after.etag() != root.etag()
                || after.stoken() != root.stoken()
                || after.access_level() != CollectionAccessLevel::Admin
                || after.collection_type().ok().as_deref() != Some(COLLECTION)
            {
                return Err(Failure::Other);
            }
            if stamped {
                if inventory.target.is_none() {
                    inventory.target = Some(Target { root: after, items });
                }
                for row in records.into_values() {
                    inventory.counter = inventory.counter.max(row.counter);
                    merge(&mut inventory.records, row);
                }
            } else {
                for row in records.into_values() {
                    merge(&mut legacy, row);
                }
            }
        }
        // An authenticated v2 tombstone always takes precedence over v1.
        for (pair, row) in legacy {
            inventory.records.entry(pair).or_insert(row);
        }
        Ok(inventory)
    }

    fn link_rows(&self, root: &Collection) -> Attempt<Option<(Records, BTreeMap<Key, Item>)>> {
        let manager = self
            .account
            .collection_manager()
            .and_then(|m| m.item_manager(root))
            .map_err(|e| self.failure(&e))?;
        let mut cursor: Option<String> = None;
        let mut seen = HashSet::new();
        let mut all = BTreeMap::new();
        for _ in 0..MOST_COLLECTION_PAGES {
            let options = FetchOptions::new()
                .stoken(cursor.as_deref())
                .limit(ITEMS_IN_A_PAGE);
            let page = manager.list(Some(&options)).map_err(|e| self.failure(&e))?;
            for item in page.data() {
                all.insert(item.uid().to_owned(), item.clone());
            }
            if !page.done() {
                export::advance(&mut cursor, page.stoken(), &mut seen)?;
                continue;
            }
            if !all.is_empty() && page.stoken().is_none_or(str::is_empty) {
                return Err(Failure::Other);
            }
            let mut rows = Records::new();
            let mut items = BTreeMap::new();
            for (id, item) in all {
                if item.is_deleted() || !matches!(item.verify(), Ok(true)) {
                    return Ok(None);
                }
                let row = contained(|| item.content().ok())
                    .flatten()
                    .and_then(|bytes| Record::read(&bytes, root.uid(), &id));
                let Some(row) = row else { return Ok(None) };
                if items.insert(row.key(), item).is_some() {
                    return Ok(None);
                }
                rows.insert(row.key(), row);
            }
            return Ok(Some((rows, items)));
        }
        Err(Failure::Other)
    }
}

impl RealAccount {
    // Only the worker handling a confirmed move can supply this pair of IDs.
    // The note has already moved even if its private links cannot be updated.
    pub(crate) fn remap_note_links(&mut self, from: &str, to: &str) -> Result<bool> {
        let session = lock(&self.view).session.clone();
        let SessionState::SignedIn {
            ref username,
            hosted: false,
            ..
        } = session
        else {
            return Err(CoreError::AccessUnconfirmed);
        };
        let open = self.sharing_write(&session, true)?;
        if !open.is_read || !open.queue.is_empty() || open.copy.is_unread() {
            return Err(CoreError::AccessUnconfirmed);
        }
        let source = Endpoint::parse(from)?;
        let destination = Endpoint::parse(to)?;
        let revision = lock(&self.view).note_details(to)?.revision;
        let result = open.remap_note_links(username, source, destination, &revision);
        result.map_err(|failure| self.report(&failure))
    }

    pub(crate) fn note_links(&mut self, session: &SessionState) -> Result<Vec<NoteContactLink>> {
        let SessionState::SignedIn {
            username,
            hosted: false,
            ..
        } = session
        else {
            return Err(CoreError::AccessUnconfirmed);
        };
        // Navigating saved items while offline must not occupy the account
        // worker with a server request ahead of a local edit.
        let view = self.view.clone();
        let inventory = self.sharing_read(session, |open| {
            if !open.is_connected
                || matches!(
                    lock(&view).sync.phase,
                    SyncPhase::Offline | SyncPhase::Failed
                )
            {
                return Err(Failure::Offline);
            }
            open.link_inventory(username)
        })?;
        let view = lock(&self.view);
        let mut visible = Vec::new();
        for row in inventory.records.into_values().filter(|r| r.active) {
            let note_id = row.note.id();
            let contact_id = row.contact.id();
            if view.note_details(&note_id).is_ok() && view.contact_details(&contact_id).is_ok() {
                visible.push(NoteContactLink {
                    note_id,
                    contact_id,
                });
            }
        }
        Ok(visible)
    }

    pub(crate) fn set_note_link(
        &mut self,
        owner: &SessionState,
        link: NoteContactLink,
        active: bool,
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
        let pair = (
            Endpoint::parse(&link.note_id)?,
            Endpoint::parse(&link.contact_id)?,
        );
        let revisions = {
            let view = lock(&self.view);
            let note = view.note_details(&link.note_id)?;
            let contact = view.contact_details(&link.contact_id)?;
            (note.revision, contact.revision)
        };
        let result = open.set_note_link(username, pair, revisions, active);
        result.map_err(|failure| self.report(&failure))
    }
}

impl Open {
    fn remap_note_links(
        &self,
        me: &str,
        source: Endpoint,
        destination: Endpoint,
        revision: &str,
    ) -> Attempt<bool> {
        let mut inventory = self.link_inventory(me)?;
        let mut previous = usize::MAX;
        loop {
            let pending = inventory
                .records
                .values()
                .filter(|row| row.active && row.note == source);
            let count = pending.clone().count();
            if count == 0 {
                return Ok(true);
            }
            // Continue only after a confirmed batch and visible forward progress.
            if count >= previous
                || !self.link_endpoint_current(&destination, Kind::Note, revision)?
            {
                return Ok(false);
            }
            previous = count;
            let mut changes = Vec::new();
            for row in pending.take(100) {
                // Both records fit in one transaction, even for 100 new pairs.
                changes.push((row.key(), false));
                let pair = (destination.clone(), row.contact.clone());
                if !inventory.records.get(&pair).is_some_and(|r| r.active) {
                    changes.push((pair, true));
                }
            }
            if self.write_links(me, inventory, &changes)? != ListStatus::Done {
                return Ok(false);
            }
            if count <= 100 {
                return Ok(true);
            }
            inventory = self.link_inventory(me)?;
        }
    }

    fn link_endpoint_current(&self, end: &Endpoint, kind: Kind, revision: &str) -> Attempt<bool> {
        let manager = self
            .account
            .collection_manager()
            .map_err(|e| self.failure(&e))?;
        let root = manager
            .fetch(&end.collection_uid, None)
            .map_err(|e| self.failure(&e))?;
        if root.uid() != end.collection_uid
            || root.is_deleted()
            || !matches!(root.verify(), Ok(true))
            || kind_of(&root) != Some(kind)
        {
            return Ok(false);
        }
        self.admit(std::slice::from_ref(&root))?;
        let items = manager.item_manager(&root).map_err(|e| self.failure(&e))?;
        let item = items
            .fetch(&end.item_uid, None)
            .map_err(|e| self.failure(&e))?;
        Ok(item.uid() == end.item_uid
            && !item.is_deleted()
            && matches!(item.verify(), Ok(true))
            && item.etag() == revision)
    }

    fn set_note_link(
        &self,
        me: &str,
        pair: Key,
        revisions: (String, String),
        active: bool,
    ) -> Attempt<ListStatus> {
        let inventory = self.link_inventory(me)?;
        if !self.link_endpoint_current(&pair.0, Kind::Note, &revisions.0)?
            || !self.link_endpoint_current(&pair.1, Kind::Contact, &revisions.1)?
        {
            return Ok(ListStatus::Conflict);
        }
        self.write_links(me, inventory, &[(pair, active)])
    }

    fn write_links(
        &self,
        me: &str,
        mut inventory: Inventory,
        changes: &[(Key, bool)],
    ) -> Attempt<ListStatus> {
        let matches = |inventory: &Inventory| {
            changes.iter().all(|(pair, active)| {
                inventory.records.get(pair).is_some_and(|r| r.active) == *active
            })
        };
        if matches(&inventory) {
            return Ok(ListStatus::Done);
        }
        let manager = self
            .account
            .collection_manager()
            .map_err(|e| self.failure(&e))?;
        if inventory.target.is_none() {
            let mut root = manager
                .create(COLLECTION, &ItemMetadata::new(), b"")
                .map_err(|e| self.failure(&e))?;
            self.admit(std::slice::from_ref(&root))?;
            let content = stamp(&manager, &root)?;
            root.set_content(&content).map_err(|_| Failure::Other)?;
            let status = self
                .outcome(&root, manager.transaction(&root, None))?
                .status;
            if status != ListStatus::Done {
                return Ok(status);
            }
            // Another device can also have created a root. Use the same
            // deterministic winner as the web app, never a second creation.
            inventory = self.link_inventory(me)?;
            if matches(&inventory) {
                return Ok(ListStatus::Done);
            }
        }
        let Some(mut target) = inventory.target else {
            return Ok(ListStatus::Unconfirmed);
        };
        if inventory.counter >= MAX_COUNTER {
            return Ok(ListStatus::Refused);
        }
        let root = &target.root;
        if !self.other_members(root, me)?.is_empty() {
            return Ok(ListStatus::Refused);
        }
        let items = manager.item_manager(root).map_err(|e| self.failure(&e))?;
        let mut batch = Vec::new();
        for (pair, active) in changes {
            let mut item = match target.items.remove(pair) {
                Some(item) => item,
                None => items
                    .create(&ItemMetadata::new(), b"")
                    .map_err(|_| Failure::Other)?,
            };
            let row = Record {
                note: pair.0.clone(),
                contact: pair.1.clone(),
                v: 1,
                root_uid: root.uid().to_owned(),
                item_uid: item.uid().to_owned(),
                counter: inventory.counter + 1,
                active: *active,
            };
            let content = serde_json::to_vec(&row).map_err(|_| Failure::Other)?;
            item.set_content(&content).map_err(|_| Failure::Other)?;
            batch.push(item);
        }
        let dependency = root.item().map_err(|_| Failure::Other)?;
        let options = FetchOptions::new().stoken(root.stoken());
        let reply =
            items.transaction_deps(batch.iter(), std::iter::once(&dependency), Some(&options));
        let outcome = self.outcome(root, reply)?.status;
        if outcome != ListStatus::Done {
            return Ok(outcome);
        }
        // Never replay a write whose final state is not known.
        Ok(match self.link_inventory(me) {
            Ok(current) if matches(&current) => ListStatus::Done,
            _ => ListStatus::Unconfirmed,
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reads_the_web_cache_container() {
        let fixture: serde_json::Value = serde_json::from_str(include_str!(
            "../../../../packages/core/fixtures/note-contact-link-root-v1.json"
        ))
        .unwrap();
        let data = etebase::utils::from_base64(fixture["rootCache"].as_str().unwrap()).unwrap();
        let converted = web_cache(&data).unwrap();
        let (_, encoded): (u8, Vec<u8>) = rmp_serde::from_slice(&converted).unwrap();
        use serde::de::IgnoredAny as Skip;
        type ItemHeader = (String, Skip, Skip, Skip, Skip);
        let (item, ..): (ItemHeader, Skip, Skip, Skip, Skip) =
            rmp_serde::from_slice(&encoded).unwrap();
        assert_eq!(item.0, fixture["rootUid"].as_str().unwrap());
        assert!(web_cache(&data[..data.len() / 2]).is_none());
    }

    #[test]
    fn record_identity_bounds_and_unlink_ties() {
        let root = "a".repeat(32);
        let id = "b".repeat(32);
        let row = Record {
            note: Endpoint::parse(&format!("{}/{}", "n".repeat(32), "i".repeat(32))).unwrap(),
            contact: Endpoint::parse(&format!("{}/{}", "c".repeat(32), "p".repeat(32))).unwrap(),
            v: 1,
            root_uid: root.clone(),
            item_uid: id.clone(),
            active: true,
            counter: MAX_COUNTER,
        };
        let bytes = serde_json::to_vec(&row).unwrap();
        assert!(Record::read(&bytes, &root, &id).is_some());
        assert!(Record::read(&bytes, &id, &root).is_none());
        let mut bad = serde_json::to_value(&row).unwrap();
        bad["counter"] = (MAX_COUNTER + 1).into();
        assert!(Record::read(&serde_json::to_vec(&bad).unwrap(), &root, &id).is_none());
        bad["counter"] = 1.into();
        bad["extra"] = true.into();
        assert!(Record::read(&serde_json::to_vec(&bad).unwrap(), &root, &id).is_none());
        let mut off = row.clone();
        off.active = false;
        for pair in [[row.clone(), off.clone()], [off, row]] {
            let mut rows = Records::new();
            for record in pair {
                merge(&mut rows, record);
            }
            assert_eq!(rows.len(), 1);
            assert!(!rows.values().next().unwrap().active);
        }
    }
}
