//! A cursor belongs to one source, epoch and revision. Nothing reaches the view
//! until the last page validates. Dropping this value cancels the entire read.
use super::*;
use base64::engine::general_purpose::STANDARD;
use base64::Engine;
use serde::Deserialize;

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Changes {
    target_revision: u64,
    reset: bool,
    stale: bool,
    #[serde(deserialize_with = "cursor")]
    next_cursor: Option<String>,
    removals: Vec<String>,
    upserts: Vec<Resource>,
}

// Missing and null differ: only an explicit null finishes a snapshot.
fn cursor<'de, D: serde::Deserializer<'de>>(
    input: D,
) -> std::result::Result<Option<String>, D::Error> {
    Option::deserialize(input)
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Resource {
    resource_id: String,
    version: String,
    rights: Vec<String>,
    ics: Option<String>,
    ics_base64: Option<String>,
}

impl Resource {
    fn content(self) -> Option<String> {
        if !identifier(&self.version) || !rights(&self.rights) {
            return None;
        }
        if !self.rights.iter().any(|right| right == "read") {
            return None;
        }
        let text = match (self.ics, self.ics_base64) {
            (Some(text), None) => text,
            (None, Some(encoded)) => String::from_utf8(STANDARD.decode(encoded).ok()?).ok()?,
            _ => return None,
        };
        (text.len() <= 1024 * 1024).then_some(text)
    }
}

pub(super) struct Pages {
    pub(super) since: u64,
    pub(super) cursor: Option<String>,
    cursors: HashSet<String>,
    target: Option<(u64, bool)>,
    stale: bool,
    bytes: usize,
    entries: BTreeMap<String, Option<StoredItem>>,
}

impl Pages {
    pub(super) fn new(since: u64) -> Self {
        Self {
            since,
            cursor: None,
            cursors: HashSet::new(),
            target: None,
            stale: false,
            bytes: 0,
            entries: BTreeMap::new(),
        }
    }

    /// The caller discards the staging area on any error.
    pub(super) fn accept(&mut self, body: &[u8], listed: u64) -> Option<()> {
        if body.len() as u64 > CALENDAR_LIMIT {
            return None;
        }
        let page: Changes = serde_json::from_slice(body).ok()?;
        let revision = page.target_revision;
        let target = (revision, page.reset);
        if revision < listed.max(self.since)
            || revision >= 1 << 53
            || (self.since == 0 && !page.reset)
            || self.target.is_some_and(|prior| prior != target)
            || page.upserts.len() + page.removals.len() > 100
        {
            return None;
        }
        if let Some(next) = &page.next_cursor {
            if next.is_empty() || next.len() > 1024 || self.cursors.len() >= 2000 {
                return None;
            }
            if !self.cursors.insert(next.clone()) {
                return None;
            }
        }
        self.target = Some(target);
        self.stale |= page.stale;
        for id in page.removals {
            if !identifier(&id) || self.entries.insert(id, None).is_some() {
                return None;
            }
        }
        for row in page.upserts {
            let id = row.resource_id.clone();
            if !identifier(&id) || self.entries.contains_key(&id) {
                return None;
            }
            let version = row.version.clone();
            let text = row.content()?;
            self.bytes = self.bytes.checked_add(text.len())?;
            // Bound the in-memory staging area even if every page is legal.
            if self.bytes > 32 * 1024 * 1024 {
                return None;
            }
            let item = contained(|| StoredItem::read(Kind::Event, version, text))??;
            self.entries.insert(id, Some(item));
        }
        self.cursor = page.next_cursor;
        Some(())
    }

    pub(super) fn apply(self, calendar: &mut Connected) -> Option<()> {
        let (revision, reset) = self.target?;
        if self.cursor.is_some()
            || (!reset && calendar.revision != self.since)
            || revision < calendar.revision
        {
            return None;
        }
        let items = &mut calendar.list.items;
        let mut bytes = self.bytes;
        let mut count = self.entries.values().flatten().count();
        if !reset {
            for (id, item) in items.iter() {
                if !self.entries.contains_key(id) {
                    count += 1;
                    bytes = bytes.checked_add(item.bytes())?;
                }
            }
        }
        if count > 2000 || bytes > 32 * 1024 * 1024 {
            return None;
        }
        if reset {
            items.clear();
        }
        for (id, value) in self.entries {
            if let Some(item) = value {
                items.insert(id, item);
            } else {
                items.remove(&id);
            }
        }
        calendar.revision = revision;
        calendar.stale = self.stale;
        Some(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::Value;

    fn examples() -> Vec<Value> {
        let pages =
            include_str!("../../../../../packages/core/fixtures/connected-calendar-pages.json");
        serde_json::from_str(pages).unwrap()
    }

    fn accepts(pages: &mut Pages, page: &Value) -> bool {
        pages.accept(page.to_string().as_bytes(), 1).is_some()
    }

    #[test]
    fn cursor_revision_and_encoding_are_checked_before_publishing() {
        let pages = examples();
        for field in ["nextCursor", "stale", "reset", "targetRevision"] {
            let mut first = pages[0].clone();
            first.as_object_mut().unwrap().remove(field);
            assert!(!accepts(&mut Pages::new(0), &first));
        }
        let mut read = Pages::new(0);
        assert!(accepts(&mut read, &pages[0]));
        assert!(!accepts(&mut read, &pages[0]));
        for field in ["reset", "targetRevision", "nextCursor"] {
            let mut read = Pages::new(0);
            assert!(accepts(&mut read, &pages[0]));
            let mut next = pages[1].clone();
            next[field] = match field {
                "reset" => false.into(),
                "targetRevision" => 2.into(),
                _ => "second".into(),
            };
            assert!(!accepts(&mut read, &next));
        }
        for encoded in ["AA", "AQ==\n", "/w=="] {
            let mut next = pages[1].clone();
            next["upserts"][0]["icsBase64"] = encoded.into();
            assert!(!accepts(&mut Pages::new(0), &next));
        }
        let mut denied = pages[0].clone();
        denied["upserts"][0]["rights"] = serde_json::json!([]);
        assert!(!accepts(&mut Pages::new(0), &denied));
    }
}
