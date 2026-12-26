// SPDX-License-Identifier: GPL-3.0-only

//! Random orders of events against a simulated phone and server. The adapters behave like the
//! app's own. Changes on either side, lost answers, errors and cancellations can come before
//! every single step. RANDOM_CASES sets how many cases run and RANDOM_SEED where they start.

use crate::runner::{sync, Outcome, Page, Plan, Session, Source, Target};
use crate::{restore, upload, Action, Applied, Destination, Item, Local, Now};
use std::collections::{BTreeMap, HashMap, HashSet};
use std::rc::Rc;

struct Random(u64);

impl Random {
    fn next(&mut self) -> u64 {
        // SplitMix64
        self.0 = self.0.wrapping_add(0x9E37_79B9_7F4A_7C15);
        let mut z = self.0;
        z = (z ^ (z >> 30)).wrapping_mul(0xBF58_476D_1CE4_E5B9);
        z = (z ^ (z >> 27)).wrapping_mul(0x94D0_49BB_1331_11EB);
        z ^ (z >> 31)
    }

    fn below(&mut self, limit: usize) -> usize {
        (self.next() % limit as u64) as usize
    }

    fn one_in(&mut self, limit: usize) -> bool {
        self.below(limit) == 0
    }
}

/// What a person sees of an item: its latest version, or None once it is gone.
type Shown = Option<u32>;
/// The version of an item that cannot be read.
const BROKEN: u32 = 0;

#[derive(Clone, Debug)]
struct Row {
    /// The person's name for the item, never seen by the sync.
    item: usize,
    slot: usize,
    uid: Option<String>,
    etag: Option<String>,
    version: u32,
    dirty: bool,
    claim: Option<u64>,
    deleted: bool,
}

impl Row {
    fn waits(&self) -> bool {
        self.dirty || self.deleted || self.claim.is_some()
    }
}

#[derive(Clone, Debug)]
struct Held {
    item: usize,
    uid: String,
    etag: String,
    deleted: bool,
    version: u32,
}

impl upload::Revision for Held {
    fn uid(&self) -> &str {
        &self.uid
    }

    fn etag(&self) -> &str {
        &self.etag
    }
}

#[derive(Default, Debug)]
struct Track {
    base: Shown,
    phone: Option<Shown>,
    server: Option<Shown>,
    /// What a change made while the listing was under way replaced.
    raced: Vec<Shown>,
}

struct Batch {
    rows: Vec<(String, String, bool)>,
    copies: Vec<Held>,
    cursor: Option<String>,
    done: bool,
}

impl Page for Batch {
    fn items(&self) -> Vec<Item<'_>> {
        self.rows
            .iter()
            .map(|(uid, etag, deleted)| Item { uid, etag, deleted: *deleted })
            .collect()
    }

    fn cursor(&self) -> Option<&str> {
        self.cursor.as_deref()
    }

    fn done(&self) -> bool {
        self.done
    }
}

#[derive(Clone, Copy, PartialEq, Debug)]
enum Trouble {
    Offline,
    LostAnswer,
    Cancel,
    Change,
}

struct World {
    random: Random,
    target: Target,
    // The phone.
    rows: Vec<Row>,
    slots: usize,
    cache: HashMap<String, Held>,
    pending: HashMap<String, Held>,
    failed: HashSet<String>,
    token: Option<String>,
    listed: bool,
    // The server, with the change counter of each item.
    server: BTreeMap<String, (u64, Held)>,
    counter: u64,
    page_size: usize,
    // The run under way.
    replaying: bool,
    listing: bool,
    page: Option<Rc<Batch>>,
    accepted: Option<upload::UploadRun<World>>,
    troubles: Vec<(usize, Trouble)>,
    steps: usize,
    uploads: usize,
    writes: usize,
    // What must come of it.
    tracks: Vec<Track>,
    versions: u32,
    raced_losses: usize,
    /// Those of this run. An item that this run uploads must keep a later change, except in the middle of a write.
    raced: Vec<(usize, bool, Vec<Shown>)>,
    /// Between the last look at a row and the write to it.
    writing: bool,
    sent: HashSet<usize>,
    stuck: usize,
    log: Vec<String>,
    trace: bool,
}

impl Drop for World {
    fn drop(&mut self) {
        if std::thread::panicking() {
            println!("{}", self.log.join("\n"));
        }
    }
}

type Outcomes<T> = Result<T, &'static str>;

impl World {
    fn new(seed: u64) -> Self {
        let mut random = Random(seed);
        let target = [Target::Calendar, Target::Tasks, Target::AddressBook][random.below(3)];
        Self {
            random,
            target,
            rows: Vec::new(),
            slots: 0,
            cache: HashMap::new(),
            pending: HashMap::new(),
            failed: HashSet::new(),
            token: None,
            listed: false,
            server: BTreeMap::new(),
            counter: 1,
            page_size: 3,
            replaying: false,
            listing: false,
            page: None,
            accepted: None,
            troubles: Vec::new(),
            steps: 0,
            uploads: 0,
            writes: 0,
            tracks: Vec::new(),
            versions: 0,
            raced_losses: 0,
            raced: Vec::new(),
            sent: HashSet::new(),
            writing: false,
            stuck: 0,
            log: Vec::new(),
            trace: false,
        }
    }

    fn server_token(&self) -> String {
        format!("t{}", self.counter)
    }

    fn put(&mut self, mut copy: Held) -> String {
        self.counter += 1;
        copy.etag = format!("r{}", self.counter);
        let etag = copy.etag.clone();
        if self.trace {
            self.log.push(format!("revision {} item={} v={} deleted={}", copy.etag, copy.item, copy.version, copy.deleted));
        }
        self.server.insert(copy.uid.clone(), (self.counter, copy));
        etag
    }

    fn row(&mut self, slot: usize) -> Option<&mut Row> {
        self.rows.iter_mut().find(|row| row.slot == slot)
    }

    fn by_uid(&self, uid: &str) -> Option<&Row> {
        self.rows.iter().find(|row| row.uid.as_deref() == Some(uid))
    }

    fn change(&mut self) {
        self.versions += 1;
        let version = self.versions;
        let item = if self.tracks.is_empty() || self.random.one_in(5) {
            self.tracks.push(Track::default());
            self.tracks.len() - 1
        } else {
            self.random.below(self.tracks.len())
        };
        let copy = self.server.values().map(|(_, copy)| copy).find(|copy| copy.item == item).cloned();
        let row = self.rows.iter().find(|row| row.item == item && !row.deleted).cloned();
        let fresh = copy.is_none() && !self.rows.iter().any(|row| row.item == item);
        if self.random.one_in(2) {
            // Android instrumentation covers editing a row after the server item becomes unreadable.
            let unreadable = copy.as_ref().is_some_and(|copy| !copy.deleted && copy.version == BROKEN)
                || copy.as_ref().is_some_and(|copy| self.failed.contains(&copy.uid));
            if unreadable {
                return;
            }
            let shown = match row {
                None if fresh => {
                    self.slots += 1;
                    self.rows.push(Row {
                        item,
                        slot: self.slots,
                        uid: None,
                        etag: None,
                        version,
                        dirty: true,
                        claim: None,
                        deleted: false,
                    });
                    Some(version)
                }
                None => return,
                Some(row) => {
                    let delete = self.random.one_in(4);
                    let row = self.row(row.slot).unwrap();
                    row.dirty = true;
                    if delete {
                        row.deleted = true;
                        None
                    } else {
                        row.version = version;
                        Some(version)
                    }
                }
            };
            self.log.push(format!("phone {item} {shown:?}"));
            let listing = self.listing && !self.replaying;
            let track = &mut self.tracks[item];
            if listing {
                // A concurrent server revision may still win. Record the seed when this happens.
                let mut raced = vec![track.base, track.phone.flatten(), track.server.flatten()];
                raced.extend(copy.map(|copy| (!copy.deleted).then_some(copy.version)));
                self.raced.push((item, self.writing, raced));
            }
            track.phone = Some(shown);
        } else {
            let shown = match copy {
                None if fresh => {
                    self.put(Held {
                        item,
                        uid: format!("s{item}"),
                        etag: String::new(),
                        deleted: false,
                        version,
                    });
                    Some(version)
                }
                None => return,
                Some(mut copy) => {
                    copy.deleted = !copy.deleted && self.random.one_in(4);
                    copy.version = if !copy.deleted && self.random.one_in(12) && row.is_none_or(|row| !row.waits()) {
                        BROKEN
                    } else {
                        version
                    };
                    let shown = (!copy.deleted).then_some(copy.version);
                    self.put(copy);
                    shown
                }
            };
            self.log.push(format!("server {item} {shown:?}"));
            self.tracks[item].server = Some(shown);
        }
    }

    /// Every adapter call passes here first.
    fn step(&mut self, network: bool) -> Outcomes<Option<Trouble>> {
        self.steps += 1;
        while let Some(at) = self.troubles.iter().position(|(step, _)| *step <= self.steps) {
            let trouble = self.troubles[at].1;
            match trouble {
                Trouble::Change => {
                    self.troubles.remove(at);
                    self.change();
                }
                // Wait for the next request or check.
                Trouble::Offline | Trouble::LostAnswer if network => {
                    self.troubles.remove(at);
                    self.log.push(format!("{trouble:?}"));
                    if trouble == Trouble::Offline {
                        return Err("offline");
                    }
                    return Ok(Some(trouble));
                }
                _ => {
                    self.troubles[at].0 = self.steps + 1;
                }
            }
        }
        Ok(None)
    }

    fn check(&mut self) -> Outcomes<()> {
        if let Some(at) = self
            .troubles
            .iter()
            .position(|(step, trouble)| *trouble == Trouble::Cancel && *step <= self.steps + 1)
        {
            self.troubles.remove(at);
            self.log.push("cancelled".into());
            return Err("cancelled");
        }
        Ok(())
    }

    fn sync(&mut self) -> Outcomes<Outcome> {
        // The tasks app remembers the token it has applied.
        let rebuild = !self.listed;
        self.replaying = rebuild || !self.failed.is_empty();
        self.listing = false;
        self.accepted = None;
        self.page = None;
        self.steps = 0;
        self.uploads = 0;
        self.writes = 0;
        self.sent.clear();
        let plan = Plan {
            target: self.target,
            writable: true,
            shared_token: self.token.clone(),
            remote_ctag: Some(self.server_token()),
            rebuild,
            blocked: self.failed.clone(),
        };
        let result = sync(plan, self).now().map(|report| report.outcome);
        self.listing = false;
        self.log.push(format!("sync {result:?}"));
        for (item, writing, raced) in std::mem::take(&mut self.raced) {
            if writing || !self.sent.contains(&item) {
                self.tracks[item].raced.extend(raced);
            }
        }
        self.agree();
        result
    }

    /// Whatever the phone and the server agree on must be what came of all changes.
    fn agree(&mut self) {
        for item in 0..self.tracks.len() {
            let rows: Vec<_> = self.rows.iter().filter(|row| row.item == item).cloned().collect();
            let copies: Vec<_> = self.server.values().filter(|(_, copy)| copy.item == item).cloned().collect();
            assert!(rows.len() < 2, "item {item} twice on the phone: {rows:?}");
            assert!(copies.len() < 2, "item {item} twice on the server: {copies:?}");
            if rows.iter().any(Row::waits) {
                continue;
            }
            let here = rows.first().map(|row| (row.version, row.etag.clone()));
            let there = copies
                .first()
                .filter(|(_, copy)| !copy.deleted)
                .map(|(_, copy)| (copy.version, Some(copy.etag.clone())));
            if here != there {
                continue;
            }
            let shown = here.map(|(version, _)| version);
            let track = std::mem::take(&mut self.tracks[item]);
            let allowed = match (track.phone, track.server) {
                (None, None) => shown == track.base,
                (phone, server) => [phone, server].into_iter().flatten().any(|side| side == shown),
            };
            if !allowed {
                assert!(track.raced.contains(&shown), "item {item} ends as {shown:?}, but {track:?}");
                if self.trace {
                    self.log.push(format!("loss item={item} shown={shown:?} {track:?}"));
                }
                self.raced_losses += 1;
            }
            self.tracks[item].base = shown;
        }
    }

    fn copy(&self, item: &Item<'_>) -> Held {
        let page = self.page.as_ref().unwrap();
        page.copies.iter().find(|copy| copy.uid == item.uid && copy.etag == item.etag).unwrap().clone()
    }

    fn store(&mut self, copy: Held) {
        if self.cache.get(&copy.uid).map(|cached| &cached.etag) != Some(&copy.etag) {
            self.cache.insert(copy.uid.clone(), copy);
        }
    }

    fn play(seed: u64, trace: bool) -> Self {
        let mut world = Self::new(seed);
        world.trace = trace;
        for _ in 0..world.random.below(8) {
            world.change();
        }
        for _ in 0..3 + world.random.below(8) {
            for _ in 0..world.random.below(5) {
                world.change();
            }
            if world.random.one_in(20) {
                world.log.push("many".into());
                for _ in 0..29 + world.random.below(33) {
                    world.slots += 1;
                    world.versions += 1;
                    let item = world.tracks.len();
                    world.tracks.push(Track { phone: Some(Some(world.versions)), ..Track::default() });
                    let row = Row {
                        item,
                        slot: world.slots,
                        uid: None,
                        etag: None,
                        version: world.versions,
                        dirty: true,
                        claim: None,
                        deleted: false,
                    };
                    world.rows.push(row);
                }
            }
            if world.random.one_in(8) {
                world.log.push("lists from the start".into());
                world.listed = false;
            }
            world.page_size = 1 + world.random.below(6);
            let reach = [12, 40, 200][world.random.below(3)];
            world.troubles = (0..world.random.below(4))
                .map(|_| {
                    let trouble = [Trouble::Offline, Trouble::LostAnswer, Trouble::Cancel, Trouble::Change, Trouble::Change]
                        [world.random.below(5)];
                    (1 + world.random.below(reach), trouble)
                })
                .collect();
            let _ = world.sync();
            world.troubles.clear();
        }
        world.settle();
        world
    }

    fn settle(&mut self) {
        let broken: Vec<_> = self
            .server
            .values()
            .map(|(_, copy)| copy.clone())
            .filter(|copy| !copy.deleted && copy.version == BROKEN)
            .collect();
        for mut copy in broken {
            self.versions += 1;
            copy.version = self.versions;
            self.tracks[copy.item].server = Some(Some(copy.version));
            self.put(copy);
        }
        self.log.push("settles".into());
        let mut quiet = false;
        for _ in 0..6 {
            let result = self.sync();
            quiet = matches!(result, Ok(Outcome::Skipped))
                && self.uploads == 0
                && self.writes == 0
                && !self.rows.iter().any(Row::waits);
            if quiet {
                break;
            }
        }
        if !self.failed.is_empty() && self.rows.iter().filter(|row| row.waits()).all(|row| row.uid.as_ref().is_some_and(|uid| self.failed.contains(uid))) {
            // Count all stalls and fail after the sweep so each seed is retained.
            self.stuck += 1;
            return;
        }
        assert!(quiet, "it never settles: {:?} failed {:?}", self.rows, self.failed);
        assert_eq!(self.token, Some(self.server_token()));
        // A kept new item may stay behind: once its uid is cached, nothing reads it again.
        assert!(self.failed.is_empty());
        assert!(self.pending.keys().all(|uid| self.cache.contains_key(uid)));
        let mut phone: Vec<_> = self.rows.iter().map(|row| (row.item, row.version, row.etag.clone().unwrap())).collect();
        let mut server: Vec<_> = self
            .server
            .values()
            .filter(|(_, copy)| !copy.deleted)
            .map(|(_, copy)| (copy.item, copy.version, copy.etag.clone()))
            .collect();
        phone.sort();
        server.sort();
        assert_eq!(phone, server);
        for (uid, (_, copy)) in &self.server {
            assert_eq!(self.cache.get(uid).map(|cached| &cached.etag), Some(&copy.etag), "the cached {uid}");
        }
        for (item, track) in self.tracks.iter().enumerate() {
            assert!(track.phone.is_none() && track.server.is_none(), "item {item} never settled: {track:?}");
        }
    }
}

impl Destination for World {
    type Error = &'static str;

    fn check_run(&mut self) -> Outcomes<()> {
        self.check()
    }

    async fn local<'a>(&'a mut self, item: &'a Item<'_>) -> Outcomes<Local<'a>> {
        self.step(false)?;
        let accepted = self.accepted.take();
        let echo = match &accepted {
            Some(run) => run.pending_etag(self, item.uid, item.etag).await,
            None => Ok(None),
        };
        self.accepted = accepted;
        let pending_upload_etag = echo?;
        let row = self.by_uid(item.uid);
        let pending = row.is_some_and(Row::waits);
        let same = row.is_some_and(|row| row.etag.as_deref() == Some(item.etag));
        Ok(Local {
            pending_upload_etag,
            pending,
            contact_etag: (pending && same && matches!(self.target, Target::AddressBook)).then_some(item.etag),
        })
    }

    async fn apply(&mut self, item: &Item<'_>, action: Action) -> Outcomes<Applied<&'static str>> {
        let waited = self.by_uid(item.uid).is_some_and(Row::waits);
        self.writing = true;
        let step = self.step(false);
        self.writing = false;
        step?;
        let copy = self.copy(item);
        let row = self.by_uid(item.uid).cloned();
        if action == Action::KeepEdit {
            self.store(copy);
            return Ok(Applied::Persisted);
        }
        // The app looks again right before it writes and keeps a change made since.
        let waits = row.as_ref().is_some_and(Row::waits);
        if waits && !copy.deleted {
            let same = row.as_ref().unwrap().etag.as_ref() == Some(&copy.etag);
            if (self.replaying || same) && !self.failed.contains(item.uid) {
                self.store(copy);
                return Ok(Applied::Persisted);
            }
        }
        if !copy.deleted && copy.version == BROKEN {
            return Ok(Applied::Invalid("unreadable"));
        }
        // The provider detaches a pending edit before replacing the repaired original.
        if waits && !copy.deleted && self.failed.contains(item.uid) {
            if let Some(edit) = row.as_ref().filter(|edit| !edit.deleted) {
                self.slots += 1;
                self.rows.push(Row {
                    slot: self.slots,
                    item: self.tracks.len(),
                    uid: None,
                    etag: None,
                    dirty: true,
                    claim: None,
                    ..edit.clone()
                });
                self.tracks.push(Track { phone: Some(Some(edit.version)), ..Track::default() });
            }
        }
        if waits && self.replaying && copy.deleted {
            // A change since the question above, of an item the server deleted. The app has the same gap.
            assert!(!waited, "item {} loses a waiting change to a deletion", copy.item);
            let item = copy.item;
            self.tracks[item].raced.push(None);
        }
        let reuse = matches!(action, Action::Apply { may_reuse: true });
        if reuse && row.as_ref().is_some_and(|row| row.etag.as_ref() == Some(&copy.etag)) {
            self.store(copy);
            return Ok(Applied::Persisted);
        }
        if self.trace {
            self.log.push(format!("apply item={} rev={} v={} deleted={} replay={} waited={} prior={row:?}",
                copy.item, copy.etag, copy.version, copy.deleted, self.replaying, waited));
        }
        self.writes += 1;
        match row {
            Some(row) if copy.deleted => self.rows.retain(|other| other.slot != row.slot),
            Some(row) => {
                let row = self.row(row.slot).unwrap();
                row.version = copy.version;
                row.etag = Some(copy.etag.clone());
                row.dirty = false;
                row.deleted = false;
                row.claim = None;
            }
            None if copy.deleted => self.writes -= 1,
            None => {
                self.slots += 1;
                self.rows.push(Row {
                    item: copy.item,
                    slot: self.slots,
                    uid: Some(copy.uid.clone()),
                    etag: Some(copy.etag.clone()),
                    version: copy.version,
                    dirty: false,
                    claim: None,
                    deleted: false,
                });
            }
        }
        self.store(copy);
        Ok(Applied::Persisted)
    }

    async fn mark_failure(&mut self, uid: &str) -> Outcomes<()> {
        self.failed.insert(uid.to_owned());
        Ok(())
    }

    async fn save_cursor(&mut self, cursor: &str) -> Outcomes<()> {
        self.step(false)?;
        self.token = Some(cursor.to_owned());
        Ok(())
    }

    async fn post_process(&mut self) -> Outcomes<()> {
        self.step(false)?;
        Ok(())
    }

    async fn complete(&mut self, _: Option<&str>) -> Outcomes<()> {
        self.step(false)?;
        self.listed = true;
        Ok(())
    }

    async fn clear_failure(&mut self, uid: &str) -> Outcomes<()> {
        self.failed.remove(uid);
        Ok(())
    }
}

impl Source for World {
    type Page = Batch;

    async fn fetch(&mut self, cursor: Option<&str>) -> Outcomes<Rc<Batch>> {
        if self.step(true)?.is_some() {
            return Err("offline");
        }
        let since: u64 = cursor.map_or(0, |token| token[1..].parse().unwrap());
        let mut changed: Vec<_> = self.server.values().filter(|(at, _)| *at > since).cloned().collect();
        changed.sort_by_key(|(at, _)| *at);
        let done = changed.len() <= self.page_size;
        changed.truncate(self.page_size);
        let end = if done { self.counter } else { changed.last().unwrap().0 };
        let page = Rc::new(Batch {
            rows: changed.iter().map(|(_, copy)| (copy.uid.clone(), copy.etag.clone(), copy.deleted)).collect(),
            copies: changed.into_iter().map(|(_, copy)| copy).collect(),
            cursor: Some(format!("t{end}")),
            done,
        });
        self.page = Some(Rc::clone(&page));
        // A change while the answer is on its way.
        self.step(false)?;
        Ok(page)
    }
}

impl Session for World {
    type Upload = World;
    type Restore = World;

    fn uploader(&mut self) -> &mut World {
        self
    }

    fn restorer(&mut self) -> &mut World {
        self
    }

    async fn after_upload(&mut self, accepted: upload::UploadRun<World>) -> Outcomes<()> {
        self.accepted = Some(accepted);
        Ok(())
    }
}

impl upload::Adapter for World {
    type Error = &'static str;
    type Row = Row;
    type Item = Held;
    type Snapshot = (usize, u64);

    fn check_run(&mut self) -> Outcomes<()> {
        self.check()
    }

    async fn prepare_local(&mut self) -> Outcomes<()> {
        self.listing = false;
        self.step(false)?;
        Ok(())
    }

    async fn deleted(&mut self) -> Outcomes<Vec<Row>> {
        self.step(false)?;
        // This run may no longer upload a later change, but its listing may still return the item.
        self.listing = true;
        Ok(self.rows.iter().filter(|row| row.deleted).cloned().collect())
    }

    async fn dirty(&mut self, limit: usize) -> Outcomes<Vec<Row>> {
        self.step(false)?;
        Ok(self.rows.iter().filter(|row| row.waits() && !row.deleted).take(limit).cloned().collect())
    }

    async fn prepare_dirty(&mut self, _: &mut Row) -> Outcomes<()> {
        Ok(())
    }

    fn file_name(row: &Row) -> Option<&str> {
        row.uid.as_deref()
    }

    async fn cached(&mut self, uid: &str) -> Outcomes<Option<Held>> {
        Ok(self.cache.get(uid).cloned())
    }

    async fn pending_create(&mut self, uid: &str) -> Outcomes<Option<Held>> {
        Ok(self.pending.get(uid).cloned())
    }

    async fn create(&mut self, row: &Row) -> Outcomes<Held> {
        self.step(false)?;
        self.versions += 1;
        Ok(Held {
            item: row.item,
            uid: format!("p{}", self.versions),
            etag: String::new(),
            deleted: false,
            version: BROKEN,
        })
    }

    async fn save_pending(&mut self, item: &Held) -> Outcomes<()> {
        self.step(false)?;
        self.pending.insert(item.uid.clone(), item.clone());
        Ok(())
    }

    async fn bind(&mut self, row: &mut Row, item: &Held) -> Outcomes<()> {
        self.step(false)?;
        row.uid = Some(item.uid.clone());
        if let Some(live) = self.row(row.slot) {
            live.uid = Some(item.uid.clone());
        }
        Ok(())
    }

    async fn capture(&mut self, row: &Row, item: &mut Held) -> Outcomes<Option<(usize, u64)>> {
        self.step(false)?;
        // Claims must differ.
        self.versions += 1;
        let claim = u64::from(self.versions);
        let Some(live) = self.row(row.slot).filter(|live| live.waits() && !live.deleted) else {
            return Ok(None);
        };
        live.claim = Some(claim);
        live.dirty = false;
        item.version = live.version;
        item.deleted = false;
        Ok(Some((row.slot, claim)))
    }

    async fn tombstone(&mut self, _: &Row, item: &mut Held) -> Outcomes<()> {
        item.deleted = true;
        Ok(())
    }

    async fn batch(&mut self, chunk: &mut [upload::Push<World>]) -> Outcomes<()> {
        let lost = self.step(true)?;
        self.uploads += chunk.len();
        for push in chunk.iter_mut() {
            push.item.etag = self.put(push.item.clone());
            if self.trace {
                self.log.push(format!("own {} item={} lost_reply={}", push.item.etag, push.item.item, lost.is_some()));
            }
            self.sent.insert(push.item.item);
        }
        // A change while the answer is on its way.
        self.step(false)?;
        if lost.is_some() {
            return Err("lost answer");
        }
        Ok(())
    }

    async fn persist(&mut self, item: &Held) -> Outcomes<()> {
        self.step(false)?;
        self.cache.insert(item.uid.clone(), item.clone());
        Ok(())
    }

    async fn remove_pending(&mut self, uid: &str) -> Outcomes<()> {
        self.pending.remove(uid);
        Ok(())
    }

    async fn delete_local(&mut self, row: Row) -> Outcomes<()> {
        self.step(false)?;
        self.rows.retain(|other| other.slot != row.slot);
        Ok(())
    }

    async fn acknowledge(&mut self, (slot, claim): &(usize, u64), etag: &str) -> Outcomes<bool> {
        self.step(false)?;
        let Some(row) = self.row(*slot).filter(|row| !row.deleted && row.claim == Some(*claim)) else {
            return Ok(false);
        };
        row.claim = None;
        row.etag = Some(etag.to_owned());
        Ok(!row.dirty)
    }

    async fn is_pending(&mut self, (slot, _): &(usize, u64)) -> Outcomes<bool> {
        Ok(self.row(*slot).is_some_and(|row| row.waits()))
    }
}

/// A writable collection is never restored.
impl restore::Adapter for World {
    type Error = &'static str;
    type Row = Row;
    type Content = ();

    fn check_run(&mut self) -> Outcomes<()> {
        unreachable!()
    }

    async fn prepare(&mut self) -> Outcomes<()> {
        unreachable!()
    }

    async fn deleted(&mut self) -> Outcomes<Vec<Row>> {
        unreachable!()
    }

    async fn dirty(&mut self, _: usize) -> Outcomes<Vec<Row>> {
        unreachable!()
    }

    fn file_name(_: &Row) -> Option<&str> {
        unreachable!()
    }

    async fn has_uuid(&mut self, _: &Row) -> Outcomes<bool> {
        unreachable!()
    }

    fn is_group(_: &Row) -> bool {
        unreachable!()
    }

    async fn reset_deleted(&mut self, _: &Row) -> Outcomes<()> {
        unreachable!()
    }

    async fn delete_local(&mut self, _: Row) -> Outcomes<()> {
        unreachable!()
    }

    async fn cached(&mut self, _: &str) -> Outcomes<Option<restore::Cached<()>>> {
        unreachable!()
    }

    async fn apply(&mut self, _: &mut Row, _: &restore::Cached<()>) -> Outcomes<()> {
        unreachable!()
    }

    async fn clear_dirty(&mut self, _: &Row, _: Option<&str>) -> Outcomes<()> {
        unreachable!()
    }

    async fn finish(&mut self) -> Outcomes<()> {
        unreachable!()
    }

    fn unavailable(_: restore::Unavailable) -> &'static str {
        unreachable!()
    }
}

fn setting(name: &str, default: u64) -> u64 {
    std::env::var(name).ok().map_or(default, |value| value.parse().expect("a number"))
}

#[test]
fn random_orders_end_with_the_same_items_on_both_sides() {
    let first = setting("RANDOM_SEED", 1);
    let cases = setting("RANDOM_CASES", 5_000);
    let (mut raced, mut stuck, mut syncs, mut failing) = (0, 0, 0, Vec::new());
    for seed in first..first + cases {
        match std::panic::catch_unwind(|| World::play(seed, false)) {
            Ok(world) => {
                raced += world.raced_losses;
                stuck += world.stuck;
                if world.stuck > 0 {
                    println!("STALL seed {seed}: {:?} failed {:?}", world.rows, world.failed);
                }
                if world.raced_losses > 0 {
                    println!("RACE seed {seed}: {}", world.raced_losses);
                    let replay = World::play(seed, true);
                    assert_eq!(world.raced_losses, replay.raced_losses);
                    println!("TRACE {seed}\n{}\nEND {seed}", replay.log.join("\n"));
                }
                syncs += world.log.iter().filter(|line| line.starts_with("sync")).count();
            }
            Err(_) => failing.push(seed),
        }
        if failing.len() == 20 {
            break;
        }
    }
    println!("{cases} cases from seed {first}: {syncs} syncs, {raced} changes overwritten by an ordinary listing, {stuck} cases wait for ever");
    assert_eq!(stuck, 0, "unresolved blocked items");
    assert!(failing.is_empty(), "failing seeds {failing:?}, repeat one with RANDOM_SEED=n RANDOM_CASES=1");
}
