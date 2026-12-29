//! A sync server in memory for the unit tests, as far as the core uses one. The round trip has the
//! real one.

use std::cell::{Cell, RefCell};
use std::collections::BTreeMap;
use std::rc::Rc;
use std::sync::LazyLock;

use etebase::managers::ItemManager;
use etebase::{Account, Collection, Item, ItemMetadata};
use serde::{Deserialize, Serialize};
use serde_bytes::ByteBuf;

use crate::admission::tests::{proof, summary, whoami};
use crate::kind::Kind;
use crate::server::{Hosted, Server};
use crate::sign_in::tests::{challenge, encoded, login, Reply, PASSWORD, SALT};
use crate::sign_in::{SignIn, SignedIn};
use crate::transport::script::{answer, refused, Script};
use crate::transport::{decode, Http, NoAnswer, Request};

#[derive(Clone, Serialize, Deserialize)]
struct Revision {
    uid: String,
    meta: ByteBuf,
    deleted: bool,
    chunks: Vec<(String, Option<ByteBuf>)>,
}

#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct SentItem {
    uid: String,
    version: u8,
    encryption_key: Option<ByteBuf>,
    content: Revision,
    /// The revision it is based on.
    etag: Option<String>,
}

#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct SentCollection {
    item: SentItem,
    access_level: u32,
    collection_key: ByteBuf,
    collection_type: ByteBuf,
    stoken: Option<String>,
}

struct StoredItem {
    /// As it is now.
    item: SentItem,
    changed: u32,
    older: Vec<Revision>,
}

struct StoredCollection {
    collection: SentCollection,
    changed: u32,
    items: BTreeMap<String, StoredItem>,
}

#[derive(Default)]
struct State {
    /// Goes on with every change. An stoken is this number.
    clock: u32,
    collections: BTreeMap<String, StoredCollection>,
    removed: Vec<(u32, String)>,
}

pub(crate) struct TestServer {
    state: RefCell<State>,
    /// Path and query of each request.
    pub(crate) asked: RefCell<Vec<String>>,
    pub(crate) billing: RefCell<Reply>,
    pub(crate) premium: Cell<bool>,
    pub(crate) selection: RefCell<Reply>,
    /// Publish this revision and the next created root, simulating a hosted slot.
    pub(crate) revision_after_create: Cell<Option<u64>>,
    pub(crate) choice_reply: RefCell<Reply>,
    pub(crate) members: RefCell<Reply>,
    pub(crate) outgoing: RefCell<Reply>,
    pub(crate) protection: RefCell<Reply>,
    pub(crate) choices: RefCell<Vec<serde_json::Value>>,
    /// The session does not work any more.
    pub(crate) has_ended: Cell<bool>,
    /// The most items or revisions in one answer.
    pub(crate) page: Cell<usize>,
    /// Stokens from before are not known any more.
    pub(crate) forgotten: Cell<u32>,
    /// Status and code for everything that is to be saved.
    pub(crate) refuses: Cell<Option<(u16, &'static str)>>,
    /// Single items come in a form that nobody can read.
    pub(crate) is_broken: Cell<bool>,
    /// A proxy in front of the server answers for single items.
    pub(crate) has_no_route: Cell<bool>,
}

fn missing() -> Reply {
    answer(404, &[("code", "does_not_exist")])
}

type Query = BTreeMap<String, String>;

impl TestServer {
    pub(crate) fn new() -> Rc<Self> {
        Rc::new(Self {
            state: RefCell::default(),
            asked: RefCell::default(),
            billing: RefCell::new(summary(false)),
            premium: Cell::new(false),
            selection: RefCell::new(missing()),
            revision_after_create: Cell::new(None),
            choice_reply: RefCell::new(missing()),
            members: RefCell::new(missing()),
            outgoing: RefCell::new(missing()),
            protection: RefCell::new(missing()),
            choices: RefCell::default(),
            has_ended: Cell::new(false),
            page: Cell::new(usize::MAX),
            forgotten: Cell::new(0),
            refuses: Cell::new(None),
            is_broken: Cell::new(false),
            has_no_route: Cell::new(false),
        })
    }

    /// Forgets every stoken it has given.
    pub(crate) fn forget(&self) {
        let mut state = self.state.borrow_mut();
        state.clock += 1;
        self.forgotten.set(state.clock);
    }

    pub(crate) fn set_access(&self, calendar: &str, level: u32) {
        let mut state = self.state.borrow_mut();
        state.clock += 1;
        let clock = state.clock;
        let stored = state.collections.get_mut(calendar).unwrap();
        stored.collection.access_level = level;
        stored.changed = clock;
    }

    pub(crate) fn set_token(&self, id: &str) {
        let mut state = self.state.borrow_mut();
        let token = state.clock.to_string();
        let stored = state.collections.get_mut(id).unwrap();
        stored.collection.stoken = Some(token);
    }

    /// The account is no longer a member.
    pub(crate) fn remove(&self, calendar: &str) {
        let mut state = self.state.borrow_mut();
        state.clock += 1;
        let clock = state.clock;
        state.collections.remove(calendar).unwrap();
        state.removed.push((clock, calendar.to_owned()));
    }

    /// Without a trace, which only an administrator can do.
    pub(crate) fn erase(&self, calendar: &str, uid: &str) {
        let mut state = self.state.borrow_mut();
        let stored = state.collections.get_mut(calendar).unwrap();
        stored.items.remove(uid).unwrap();
    }

    /// `None` for an stoken it does not know.
    fn since(&self, query: &Query) -> Option<u32> {
        let since = query.get("stoken").map_or(0, |at| at.parse().unwrap());
        (since == 0 || since >= self.forgotten.get()).then_some(since)
    }

    fn list_collections(&self, query: &Query, body: &[u8]) -> Reply {
        #[derive(Deserialize)]
        #[serde(rename_all = "camelCase")]
        struct Body {
            collection_types: Vec<ByteBuf>,
        }
        #[derive(Serialize)]
        struct Removed {
            uid: String,
        }
        #[derive(Serialize)]
        #[serde(rename_all = "camelCase")]
        struct List {
            data: Vec<SentCollection>,
            stoken: Option<String>,
            done: bool,
            removed_memberships: Option<Vec<Removed>>,
        }
        let Some(since) = self.since(query) else {
            return answer(400, &[("code", "bad_stoken")]);
        };
        let types = decode::<Body>(body).unwrap().collection_types;
        let state = self.state.borrow();
        let listed = state.collections.values().filter(|stored| {
            stored.changed > since && types.contains(&stored.collection.collection_type)
        });
        let removed = state.removed.iter().filter(|(at, _)| *at > since);
        encoded(
            200,
            &List {
                data: listed.map(|stored| stored.collection.clone()).collect(),
                stoken: Some(state.clock.to_string()),
                done: true,
                removed_memberships: (since > 0).then(|| {
                    let uids = removed.map(|(_, uid)| Removed { uid: uid.clone() });
                    uids.collect()
                }),
            },
        )
    }

    fn list_items(&self, calendar: &str, query: &Query) -> Reply {
        #[derive(Serialize)]
        struct List {
            data: Vec<SentItem>,
            stoken: Option<String>,
            done: bool,
        }
        let Some(since) = self.since(query) else {
            return answer(400, &[("code", "bad_stoken")]);
        };
        let state = self.state.borrow();
        let Some(stored) = state.collections.get(calendar) else {
            return missing();
        };
        let mut changed: Vec<&StoredItem> = stored
            .items
            .values()
            .filter(|item| item.changed > since)
            .collect();
        changed.sort_by_key(|item| item.changed);
        let limit = self.page.get();
        let done = changed.len() <= limit;
        changed.truncate(limit);
        let last = changed.last().map_or(since, |item| item.changed);
        let last = if done {
            last.max(self.forgotten.get())
        } else {
            last
        };
        encoded(
            200,
            &List {
                data: changed.iter().map(|stored| stored.item.clone()).collect(),
                stoken: (last != 0).then(|| last.to_string()),
                done,
            },
        )
    }

    fn item(&self, calendar: &str, uid: &str) -> Reply {
        let state = self.state.borrow();
        let stored = state.collections.get(calendar);
        let item = stored.and_then(|stored| stored.items.get(uid));
        item.map_or_else(missing, |stored| encoded(200, &stored.item))
    }

    /// Newest first.
    fn revisions(&self, calendar: &str, uid: &str, query: &Query) -> Reply {
        #[derive(Serialize)]
        struct List {
            data: Vec<Revision>,
            iterator: Option<String>,
            done: bool,
        }
        let state = self.state.borrow();
        let stored = state.collections.get(calendar);
        let Some(stored) = stored.and_then(|stored| stored.items.get(uid)) else {
            return missing();
        };
        let mut all: Vec<&Revision> = stored.older.iter().rev().collect();
        all.insert(0, &stored.item.content);
        let after = query.get("iterator").map_or(0, |last| {
            all.iter().position(|old| old.uid == *last).unwrap() + 1
        });
        let left = &all[after..];
        let shown = &left[..left.len().min(self.page.get())];
        encoded(
            200,
            &List {
                data: shown.iter().copied().cloned().collect(),
                iterator: shown.last().map(|last| last.uid.clone()),
                done: shown.len() == left.len(),
            },
        )
    }

    fn create(&self, body: &[u8]) -> Reply {
        let collection: SentCollection = decode(body).unwrap();
        let mut state = self.state.borrow_mut();
        state.clock += 1;
        let mut stored = StoredCollection {
            changed: state.clock,
            items: BTreeMap::new(),
            collection,
        };
        let uid = stored.collection.item.uid.clone();
        if let Some(revision) = self.revision_after_create.take() {
            let mut selection = self.selection.borrow_mut();
            let reply = selection.as_mut().unwrap();
            let mut body: serde_json::Value = serde_json::from_slice(&reply.body).unwrap();
            body["revision"] = revision.into();
            for key in ["ownedCollections", "editableCollections"] {
                body[key].as_array_mut().unwrap().push(uid.clone().into());
            }
            reply.body = serde_json::to_vec(&body).unwrap();
            stored.collection.access_level = 1;
            stored.collection.stoken = Some(state.clock.to_string());
        }
        state.collections.insert(uid, stored);
        answer(201, &[])
    }

    /// All or nothing, as the real one.
    fn save(&self, calendar: &str, body: &[u8]) -> Reply {
        #[derive(Deserialize)]
        struct Body {
            items: Vec<SentItem>,
            deps: Option<Vec<Dependency>>,
        }
        #[derive(Deserialize)]
        struct Dependency {
            uid: String,
            etag: Option<String>,
        }
        if let Some((status, code)) = self.refuses.get() {
            return answer(status, &[("code", code), ("detail", "refused")]);
        }
        let mut state = self.state.borrow_mut();
        let State {
            clock, collections, ..
        } = &mut *state;
        let Some(stored) = collections.get_mut(calendar) else {
            return missing();
        };
        if stored.collection.access_level == 0 {
            return answer(403, &[("code", "no_write_access")]);
        }
        let Body { mut items, deps } = decode(body).unwrap();
        let root = &stored.collection.item;
        for dep in deps.into_iter().flatten() {
            if dep.uid != root.uid || dep.etag.as_ref() != Some(&root.content.uid) {
                return answer(409, &[("code", "wrong_etag")]);
            }
        }
        if items.len() == 1 && items[0].uid == root.uid {
            if items[0].etag.as_ref() != Some(&root.content.uid) {
                return answer(409, &[("code", "wrong_etag")]);
            }
            *clock += 1;
            stored.changed = *clock;
            stored.collection.item = items.remove(0);
            return answer(200, &[]);
        }
        // What is there already counts as saved.
        items.retain(|item| {
            let now = stored.items.get(&item.uid);
            now.is_none_or(|now| now.item.content.uid != item.content.uid)
        });
        let fits = items.iter().all(|item| {
            let now = stored.items.get(&item.uid);
            now.map(|now| &now.item.content.uid) == item.etag.as_ref()
        });
        if !fits {
            return answer(409, &[("code", "wrong_etag")]);
        }
        for item in items {
            *clock += 1;
            stored.changed = *clock;
            let older = stored.items.remove(&item.uid).map(|mut before| {
                before.older.push(before.item.content);
                before.older
            });
            let new = StoredItem {
                changed: *clock,
                older: older.unwrap_or_default(),
                item,
            };
            stored.items.insert(new.item.uid.clone(), new);
        }
        answer(200, &[])
    }
}

impl Http for TestServer {
    fn send(&self, request: &Request) -> Reply {
        let path = request.url.path();
        let asked = &request.url[url::Position::BeforePath..];
        self.asked.borrow_mut().push(asked.to_owned());
        if path == "/subscription/summary" {
            return self.billing.borrow().clone();
        }
        let path = path.strip_prefix("/api/v1/").unwrap();
        let parts: Vec<&str> = path.trim_end_matches('/').split('/').collect();
        let query: Query = request.url.query_pairs().into_owned().collect();
        match parts.as_slice() {
            ["authentication", "login_challenge"] => challenge(&SALT),
            ["authentication", "login"] => login(),
            _ if self.has_ended.get() => refused(),
            ["authentication", "mfa", "enroll" | "confirm" | "disable" | "regenerate"] => {
                assert_eq!(request.method, crate::transport::Method::Post);
                assert!(request.authorization.is_some() && !request.json);
                self.protection.borrow().clone()
            }
            ["authentication", "mfa", "status"] => {
                assert_eq!(request.method, crate::transport::Method::Get);
                assert!(request.body.is_empty() && !request.json);
                self.protection.borrow().clone()
            }
            ["authentication", "logout"] => answer(200, &[]),
            ["authentication", "whoami"] => whoami(),
            ["billing", "status-proof"] => proof(),
            ["hosted-plan"] if request.method == crate::transport::Method::Post => {
                self.choices
                    .borrow_mut()
                    .push(serde_json::from_slice(request.body).unwrap());
                self.choice_reply.borrow().clone()
            }
            ["hosted-plan"] => Ok(crate::transport::Answer {
                status: 200,
                body: if self.premium.get() {
                    br#"{"plan":"premium"}"#.to_vec()
                } else {
                    br#"{"plan":"free","storagePercent":0}"#.to_vec()
                },
                retry_after: None,
            }),
            ["hosted-plan", "selection"] => self.selection.borrow().clone(),
            ["collection"] => self.create(request.body),
            ["collection", "list_multi"] => self.list_collections(&query, request.body),
            ["collection", calendar] => {
                let state = self.state.borrow();
                match state.collections.get(*calendar) {
                    Some(stored) => encoded(200, &stored.collection),
                    None => missing(),
                }
            }
            ["collection", _, "member"] => self.members.borrow().clone(),
            ["invitation", "outgoing"] if request.method == crate::transport::Method::Get => {
                self.outgoing.borrow().clone()
            }
            ["collection", calendar, "item"] => self.list_items(calendar, &query),
            ["collection", calendar, "item", "transaction"] => {
                if let Some(token) = query.get("stoken") {
                    let state = self.state.borrow();
                    let stored = state.collections.get(*calendar);
                    if stored.and_then(|list| list.collection.stoken.as_ref()) != Some(token) {
                        return answer(409, &[("code", "wrong_stoken")]);
                    }
                }
                self.save(calendar, request.body)
            }
            ["collection", _, "item", _] if self.is_broken.get() => answer(200, &[]),
            ["collection", _, "item", _] if self.has_no_route.get() => answer(404, &[]),
            ["collection", calendar, "item", item] => self.item(calendar, item),
            ["collection", calendar, "item", item, "revision"] => {
                self.revisions(calendar, item, &query)
            }
            _ => panic!("the server does not know {path}"),
        }
    }
}

#[derive(Clone, Copy, PartialEq, Eq)]
pub(crate) enum Loses {
    Nothing,
    /// There is no connection.
    Everything,
    /// What is to be saved does not reach the server, and the app does not know.
    Requests,
    /// It is saved, but the app gets no answer.
    Answers,
    /// A conflict arrives but the answer to the successful retry does not.
    Confirmation,
    /// What is to be saved arrives only just before the next one.
    Time,
}

/// The app's connection. Other clients have their own.
pub(crate) struct Line {
    pub(crate) server: Rc<TestServer>,
    pub(crate) loses: Cell<Loses>,
    late: RefCell<Option<(String, Vec<u8>)>>,
    /// Happens before the next one is saved, and after a late one.
    pub(crate) before_save: RefCell<Option<Box<dyn FnOnce()>>>,
}

impl Line {
    pub(crate) fn new(server: Rc<TestServer>) -> Self {
        Self {
            server,
            loses: Cell::new(Loses::Nothing),
            late: RefCell::default(),
            before_save: RefCell::default(),
        }
    }
}

impl Http for Line {
    fn send(&self, request: &Request) -> Reply {
        let is_save = request.url.path().ends_with("/transaction/");
        if is_save && self.loses.get() == Loses::Nothing {
            if let Some((calendar, body)) = self.late.take() {
                assert!(self.server.save(&calendar, &body).is_ok());
            }
            if let Some(work) = self.before_save.take() {
                work();
            }
        }
        match self.loses.get() {
            Loses::Everything => Err(NoAnswer::NotSent),
            Loses::Requests if is_save => Err(NoAnswer::Unanswered),
            Loses::Time if is_save => {
                let calendar = request.url.path().split('/').nth(4).unwrap();
                *self.late.borrow_mut() = Some((calendar.to_owned(), request.body.to_vec()));
                Err(NoAnswer::Unanswered)
            }
            Loses::Confirmation if is_save => {
                let answer = self.server.send(request)?;
                if answer.status == 409 {
                    return Ok(answer);
                }
                Err(NoAnswer::Unanswered)
            }
            Loses::Answers if is_save => {
                let _ = self.server.send(request);
                Err(NoAnswer::Unanswered)
            }
            _ => self.server.send(request),
        }
    }
}

/// The same account every time, because making its key takes long.
pub(crate) fn signed_in(is_hosted: bool) -> SignedIn {
    static SECRETS: LazyLock<[Vec<u8>; 2]> = LazyLock::new(|| {
        ["https://sync.example.com", "https://server.silentsuite.io"].map(|server| {
            let server = Server::parse(server, false, &Hosted::default()).unwrap();
            let mut sign_in = SignIn::new(Script::new([challenge(&SALT), login()]));
            sign_in
                .start(server, "ada".to_owned(), PASSWORD.clone())
                .unwrap();
            sign_in.take().unwrap().to_secret()
        })
    });
    let secret = &SECRETS[usize::from(is_hosted)];
    SignedIn::from_secret(secret, &Hosted::default()).unwrap()
}

/// Another client of the account.
pub(crate) struct Other(Account);

impl Other {
    pub(crate) fn new(server: &Rc<TestServer>) -> Self {
        let opened = signed_in(false).open(server.clone(), Box::new(|_| {}));
        Self(opened.unwrap().0)
    }

    pub(crate) fn add_calendar(&self, name: &str) -> String {
        self.add_collection(Kind::Event, name)
    }

    pub(crate) fn add_collection(&self, kind: Kind, name: &str) -> String {
        self.add_typed_collection(kind.collection_type(), name)
    }

    pub(crate) fn add_typed_collection(&self, kind: &str, name: &str) -> String {
        let manager = self.0.collection_manager().unwrap();
        let mut meta = ItemMetadata::new();
        meta.set_name(Some(name));
        let collection = manager.create(kind, &meta, b"");
        let collection = collection.unwrap();
        manager.upload(&collection, None).unwrap();
        collection.uid().to_owned()
    }

    pub(crate) fn change_list(&self, id: &str, name: Option<&str>) {
        let manager = self.0.collection_manager().unwrap();
        let mut list = manager.fetch(id, None).unwrap();
        if let Some(name) = name {
            let mut meta = list.meta().unwrap();
            meta.set_name(Some(name));
            list.set_meta(&meta).unwrap();
        } else {
            list.delete().unwrap();
        }
        manager.transaction(&list, None).unwrap();
    }

    fn items(&self, calendar: &str) -> ItemManager {
        let manager = self.0.collection_manager().unwrap();
        let types = Kind::ALL.map(Kind::collection_type).into_iter();
        let list = manager.list_multi(types, None).unwrap();
        let mut collections = list.data().iter();
        let is_it = |one: &&Collection| one.uid() == calendar;
        manager
            .item_manager(collections.find(is_it).unwrap())
            .unwrap()
    }

    pub(crate) fn add(&self, calendar: &str, content: &(impl AsRef<[u8]> + ?Sized)) -> String {
        let items = self.items(calendar);
        let item = items.create(&ItemMetadata::new(), content.as_ref());
        let item = item.unwrap();
        items.transaction([&item].into_iter(), None).unwrap();
        item.uid().to_owned()
    }

    pub(crate) fn add_all(&self, calendar: &str, contents: impl Iterator<Item = String>) {
        let manager = self.items(calendar);
        let new = contents.map(|content| manager.create(&ItemMetadata::new(), content.as_bytes()));
        let new: Vec<Item> = new.map(|item| item.unwrap()).collect();
        manager.transaction(new.iter(), None).unwrap();
    }

    pub(crate) fn change(&self, calendar: &str, uid: &str, change: impl FnOnce(&mut Item)) {
        let items = self.items(calendar);
        let mut item = items.fetch(uid, None).unwrap();
        change(&mut item);
        items.transaction([&item].into_iter(), None).unwrap();
    }

    pub(crate) fn edit(&self, calendar: &str, uid: &str, content: &str) {
        self.change(calendar, uid, |item| {
            item.set_content(content.as_bytes()).unwrap();
        });
    }

    pub(crate) fn delete(&self, calendar: &str, uid: &str) {
        self.change(calendar, uid, |item| item.delete().unwrap());
    }

    /// What is in the collection, by UID.
    pub(crate) fn contents(&self, calendar: &str) -> BTreeMap<String, String> {
        let list = self.items(calendar).list(None).unwrap();
        let live = list.data().iter().filter(|item| !item.is_deleted());
        live.map(|item| {
            let content = String::from_utf8(item.content().unwrap()).unwrap();
            (item.uid().to_owned(), content)
        })
        .collect()
    }
}
