//! An active marker alone is not consent to publish contact data into a calendar.
//! The account must administer it alone. Do not infer this from the offline copy.
use super::*;
use crate::birthdays::{self, plan, Entry as BirthdayEntry};

const ACTIVE: &[u8] = br#"{"type":"silentsuite.birthdays","v":1,"state":"active"}"#;
const RETIRED: &[u8] = br#"{"type":"silentsuite.birthdays","v":1,"state":"retired"}"#;

impl RealAccount {
    pub(crate) fn birthday_status(&mut self, session: &SessionState) -> Result<bool> {
        let SessionState::SignedIn {
            username, hosted, ..
        } = session
        else {
            return Err(CoreError::NotSignedIn);
        };
        if *hosted && !lock(&self.view).premium {
            return Err(CoreError::AccessUnconfirmed);
        }
        self.sharing_read(session, |open| {
            let mut active = false;
            for calendar in open.birthday_inventory(Kind::Event)?.values() {
                let content = contained(|| calendar.content().ok())
                    .flatten()
                    .ok_or(Failure::Other)?;
                if read_marker(&content) == Some(Birthdays::Active)
                    && calendar.access_level() == CollectionAccessLevel::Admin
                    && open.other_members(calendar, username)?.is_empty()
                {
                    // A partial listing of a later calendar still makes this check inconclusive.
                    active = true;
                }
            }
            Ok(active)
        })
    }
}

impl Open {
    fn birthday_inventory(&self, kind: Kind) -> Attempt<BTreeMap<String, Collection>> {
        let manager = self
            .account
            .collection_manager()
            .map_err(|e| self.failure(&e))?;
        let mut token: Option<String> = None;
        let mut seen = HashSet::new();
        let mut current = BTreeMap::new();
        for _ in 0..MOST_COLLECTION_PAGES {
            let options = FetchOptions::new().stoken(token.as_deref());
            let page = manager
                .list(kind.collection_type(), Some(&options))
                .map_err(|e| self.failure(&e))?;
            for root in page.data() {
                if !matches!(root.verify(), Ok(true))
                    || root.collection_type().ok().as_deref() != Some(kind.collection_type())
                {
                    return Err(Failure::Other);
                }
            }
            self.admit(page.data())?;
            for root in page.data() {
                if root.is_deleted() {
                    current.remove(root.uid());
                } else {
                    current.insert(root.uid().to_owned(), root.clone());
                }
            }
            for removed in page.removed_memberships().into_iter().flatten() {
                current.remove(removed.uid());
            }
            if page.done() {
                return Ok(current);
            }
            export::advance(&mut token, page.stoken(), &mut seen)?;
        }
        Err(Failure::Other)
    }
}

impl RealAccount {
    pub(crate) fn set_birthdays(
        &mut self,
        owner: &SessionState,
        action: BirthdayAction,
    ) -> Result<BirthdayProgress> {
        let SessionState::SignedIn {
            username,
            hosted: false,
            ..
        } = owner
        else {
            return Err(CoreError::AccessUnconfirmed);
        };
        let open = self.sharing_write(owner, true)?;
        if !open.is_read
            || !open.kept.is_saved.get()
            || open.copy.is_unread()
            || !open.queue.is_empty()
        {
            return Err(CoreError::AccessUnconfirmed);
        }
        let answer = open.birthday_step(username, action);
        if let Some(open) = &mut self.open {
            open.birthday_watch.due = None;
            open.birthday_watch.remaining = 0;
        }
        let progress = answer.map_err(|error| match error {
            Failure::Other => internal("the birthday calendar could not be checked"),
            _ => self.report(&error),
        })?;
        if !matches!(progress, BirthdayProgress::Done | BirthdayProgress::Refused) {
            // Publish Syncing before returning. Otherwise a caller that sees
            // Idle can submit its next batch just as the refresh begins.
            self.sync_now()?;
        }
        Ok(progress)
    }
}

impl Open {
    /// Each step rereads consent. Only an explicit Enable can create the calendar.
    /// Later steps must stop if it was turned off elsewhere.
    fn birthday_step(&self, me: &str, action: BirthdayAction) -> Attempt<BirthdayProgress> {
        let mut active = Vec::new();
        let mut retired = Vec::new();
        let inventory = self.birthday_inventory(Kind::Event)?;
        let still_current = || -> Attempt<bool> {
            let fresh = self.birthday_inventory(Kind::Event)?;
            if fresh.len() != inventory.len() {
                return Ok(false);
            }
            for (id, root) in &inventory {
                let Some(next) = fresh.get(id) else {
                    return Ok(false);
                };
                if root.etag() != next.etag() || next.access_level() != root.access_level() {
                    return Ok(false);
                }
            }
            Ok(true)
        };
        for root in inventory.values() {
            let bytes = contained(|| root.content().ok())
                .flatten()
                .ok_or(Failure::Other)?;
            match read_marker(&bytes) {
                Some(Birthdays::Active)
                    if root.access_level() == CollectionAccessLevel::Admin
                        && self.other_members(root, me)?.is_empty() =>
                {
                    active.push(root)
                }
                Some(Birthdays::Retired)
                    if root.access_level() != CollectionAccessLevel::ReadOnly =>
                {
                    retired.push(root)
                }
                _ => {}
            }
        }
        if action == BirthdayAction::Refresh && active.is_empty() {
            return Ok(BirthdayProgress::Done);
        }
        let manager = self
            .account
            .collection_manager()
            .map_err(|e| self.failure(&e))?;
        let disabling = action == BirthdayAction::Disable;
        let mut wanted = BTreeMap::new();
        let mut sources = BTreeMap::new();
        if !disabling {
            for (book, list) in self.birthday_inventory(Kind::Contact)? {
                let items = manager.item_manager(&list).map_err(|e| self.failure(&e))?;
                let (token, rows) = self.birthday_items(&items, &book)?;
                for (id, item) in rows {
                    let text = readable(&item)?;
                    // Binary photos and extensions need not be decodable as text.
                    if let Some(entry) = crate::vcard::Card::read(&text)
                        .as_ref()
                        .and_then(BirthdayEntry::from_card)
                    {
                        wanted.insert(birthdays::uid(&book, &id), entry);
                    }
                }
                sources.insert(book, token);
            }
            if active.is_empty() {
                if !still_current()? {
                    return Ok(BirthdayProgress::Changed);
                }
                let mut meta = ItemMetadata::new();
                meta.set_name(Some("Birthdays"));
                meta.set_mtime(Some(now()));
                let list = manager
                    .create(Kind::Event.collection_type(), &meta, ACTIVE)
                    .map_err(|e| self.failure(&e))?;
                self.admit(std::slice::from_ref(&list))?;
                return self.birthday_result(&list, manager.transaction(&list, None));
            }
        }

        // Retire one duplicate at a time, keeping the lowest UID. Never remove
        // a collection or touch user-created items in it.
        if active.len() > usize::from(!disabling) {
            let root = active.pop().ok_or(Failure::Other)?;
            if !still_current()? || !self.other_members(root, me)?.is_empty() {
                return Ok(BirthdayProgress::Changed);
            }
            let mut list = root.clone();
            list.set_content(RETIRED).map_err(|_| Failure::Other)?;
            return self.birthday_result(&list, manager.transaction(&list, None));
        }

        for (root, current) in active
            .into_iter()
            .map(|r| (r, true))
            .chain(retired.into_iter().map(|r| (r, false)))
        {
            let items = manager.item_manager(root).map_err(|e| self.failure(&e))?;
            // The item cursor excludes the calendar marker. Retirement changes
            // the collection token even when no event has changed. Bind the
            // transaction to the collection as it was before listing its items.
            let Some(token) = root.stoken().filter(|s| !s.is_empty()) else {
                return Err(Failure::Other);
            };
            let (_, rows) = self.birthday_items(&items, root.uid())?;
            let contents: BTreeMap<_, _> = rows
                .iter()
                .map(|(id, item)| (id.clone(), readable(item).ok()))
                .collect();
            if disabling && contents.values().any(Option::is_none) {
                return Err(Failure::Other);
            }
            let snapshot = plan::Snapshot {
                active: current,
                complete: true,
                items: contents,
            };
            let calendars = BTreeMap::from([(root.uid().to_owned(), snapshot)]);
            let mut changes = plan::build(&wanted, &calendars).map_err(|_| Failure::Other)?;
            if !current {
                changes.remove = changes.cleanup.remove(root.uid()).unwrap_or_default();
            }
            let mut batch = Vec::new();
            for id in changes.remove.iter().take(20) {
                let mut item = rows[id].clone();
                item.delete().map_err(|_| Failure::Other)?;
                batch.push(item);
            }
            for (id, uid) in changes.update.iter().take(20 - batch.len()) {
                let mut item = rows[id].clone();
                item.set_content(wanted[uid].content(uid).as_bytes())
                    .map_err(|_| Failure::Other)?;
                batch.push(item);
            }
            for uid in changes.create.iter().take(20 - batch.len()) {
                let mut meta = ItemMetadata::new();
                meta.set_mtime(Some(now()));
                let item = items
                    .create(&meta, wanted[uid].content(uid).as_bytes())
                    .map_err(|_| Failure::Other)?;
                batch.push(item);
            }
            if batch.is_empty() {
                continue;
            }
            if !still_current()? || (!disabling && !self.birthday_sources_current(&sources)?) {
                return Ok(BirthdayProgress::Changed);
            }
            // The root dependency checks the marker under the transaction lock.
            // A fresh membership read also keeps shared calendars out of generation.
            let fresh = manager
                .fetch(root.uid(), None)
                .map_err(|e| self.failure(&e))?;
            if !matches!(fresh.verify(), Ok(true))
                || fresh.is_deleted()
                || fresh.uid() != root.uid()
                || fresh.etag() != root.etag()
                || fresh.stoken() != Some(token)
                || fingerprint(&fresh) != fingerprint(root)
                || fresh.access_level() != root.access_level()
                || (current && !self.other_members(&fresh, me)?.is_empty())
            {
                return Ok(BirthdayProgress::Changed);
            }
            let dependency = root.item().map_err(|_| Failure::Other)?;
            let options = FetchOptions::new().stoken(Some(token));
            let sent =
                items.transaction_deps(batch.iter(), std::iter::once(&dependency), Some(&options));
            return self.birthday_result(root, sent);
        }
        if !still_current()? || (!disabling && !self.birthday_sources_current(&sources)?) {
            return Ok(BirthdayProgress::Changed);
        }
        Ok(BirthdayProgress::Done)
    }

    fn birthday_result(
        &self,
        root: &Collection,
        result: std::result::Result<(), SdkError>,
    ) -> Attempt<BirthdayProgress> {
        Ok(match self.outcome(root, result)?.status {
            ListStatus::Done => BirthdayProgress::More,
            ListStatus::Conflict => BirthdayProgress::Changed,
            ListStatus::Unconfirmed => BirthdayProgress::Unconfirmed,
            ListStatus::Refused => BirthdayProgress::Refused,
        })
    }

    fn birthday_items(
        &self,
        items: &ItemManager,
        root: &str,
    ) -> Attempt<(Option<String>, BTreeMap<String, Item>)> {
        let mut token: Option<String> = None;
        let mut seen = HashSet::new();
        let mut rows = BTreeMap::new();
        for _ in 0..MOST_COLLECTION_PAGES {
            let options = FetchOptions::new()
                .stoken(token.as_deref())
                .limit(ITEMS_IN_A_PAGE);
            let page = items.list(Some(&options)).map_err(|e| self.failure(&e))?;
            for item in page.data() {
                if item.uid() == root || !matches!(item.verify(), Ok(true)) {
                    return Err(Failure::Other);
                }
                if item.is_deleted() {
                    rows.remove(item.uid());
                } else {
                    rows.insert(item.uid().to_owned(), item.clone());
                }
            }
            if page.done() {
                let end = page.stoken().filter(|s| !s.is_empty()).map(str::to_owned);
                if end.is_none() && !rows.is_empty() {
                    return Err(Failure::Other);
                }
                return Ok((end, rows));
            }
            export::advance(&mut token, page.stoken(), &mut seen)?;
        }
        Err(Failure::Other)
    }

    fn birthday_sources_current(
        &self,
        sources: &BTreeMap<String, Option<String>>,
    ) -> Attempt<bool> {
        let manager = self
            .account
            .collection_manager()
            .map_err(|e| self.failure(&e))?;
        let books = self.birthday_inventory(Kind::Contact)?;
        if books.keys().ne(sources.keys()) {
            return Ok(false);
        }
        for (id, book) in books {
            let items = manager.item_manager(&book).map_err(|e| self.failure(&e))?;
            let options = FetchOptions::new().stoken(sources[&id].as_deref()).limit(1);
            let page = items.list(Some(&options)).map_err(|e| self.failure(&e))?;
            if !page.done() || !page.data().is_empty() {
                return Ok(false);
            }
        }
        Ok(true)
    }
}

fn readable(item: &Item) -> Attempt<String> {
    let bytes = contained(|| item.content().ok())
        .flatten()
        .ok_or(Failure::Other)?;
    String::from_utf8(bytes).map_err(|_| Failure::Other)
}

// A complete sync can wake the generator. Ordinary polling without new
// contacts or a newly active calendar must not re-read every address book.
#[derive(Default)]
pub(super) struct Watch {
    pub(super) due: Option<Instant>,
    remaining: u8,
    books: BTreeMap<String, Option<String>>,
    active: BTreeSet<String>,
}

impl Open {
    pub(super) fn schedule_birthdays(&mut self, view: &View) {
        let eligible = matches!(
            view.session,
            SessionState::SignedIn {
                hosted: false,
                remembered: true,
                access: AccountAccess::ReadWrite,
                ..
            }
        );
        if !eligible || view.is_locked || !self.queue.is_empty() || self.import.is_some() {
            self.birthday_watch.due = None;
            return;
        }
        let active: BTreeSet<_> = view
            .collections
            .iter()
            .filter(|(_, c)| c.birthdays)
            .map(|(id, _)| id.clone())
            .collect();
        if active.is_empty() {
            self.birthday_watch = Watch::default();
            return;
        }
        let books = self
            .collections
            .iter()
            .filter(|(id, _)| {
                view.collections
                    .get(*id)
                    .is_some_and(|c| c.kind == Kind::Contact)
            })
            .map(|(id, list)| (id.clone(), list.stoken.clone()))
            .collect();
        let watch = &mut self.birthday_watch;
        if active != watch.active || books != watch.books {
            watch.active = active;
            watch.books = books;
            watch.remaining = 3;
            watch.due = None;
        }
        if watch.remaining > 0 && watch.due.is_none() {
            watch.due = Some(Instant::now() + Duration::from_secs(3));
        }
    }
}

impl RealAccount {
    pub(super) fn refresh_birthdays(&mut self) {
        let Some(open) = &mut self.open else {
            return;
        };
        open.birthday_watch.due = None;
        let remaining = open.birthday_watch.remaining;
        let owner = lock(&self.view).session.clone();
        let result = self.set_birthdays(&owner, BirthdayAction::Refresh);
        if let Some(open) = &mut self.open {
            // Only a completed sync can schedule another attempt. Reconcile
            // from fresh reads, never repeat a previous write or enable.
            open.birthday_watch.remaining = match result {
                Ok(BirthdayProgress::Done | BirthdayProgress::Refused) => 0,
                Ok(BirthdayProgress::More) => 3,
                Err(CoreError::AccessUnconfirmed) => remaining,
                _ => remaining.saturating_sub(1),
            };
        }
    }
}
