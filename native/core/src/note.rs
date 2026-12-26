//! Markdown lives in the item body. Title and edit time live in the Etebase metadata.

use crate::lists::folded;
use crate::types::NoteEntry;

pub(crate) struct Metadata {
    pub(crate) title: String,
    pub(crate) edited_ms: i64,
}

// Export must distinguish missing values from defaults supplied for display.
#[derive(serde::Deserialize)]
pub(crate) struct Fields {
    #[serde(rename = "type")]
    pub(crate) kind: Option<String>,
    pub(crate) name: Option<serde_json::Value>,
    pub(crate) mtime: Option<serde_json::Value>,
}

impl Fields {
    pub(crate) fn read(bytes: &[u8]) -> Option<Self> {
        // Ignore unknown values here. They need not be representable as JSON.
        rmp::decode::read_map_len(&mut std::io::Cursor::new(bytes)).ok()?;
        rmp_serde::from_slice(bytes).ok()
    }
}

impl Metadata {
    pub(crate) fn read(bytes: &[u8]) -> Option<Self> {
        let fields = Fields::read(bytes)?;
        if fields.kind.is_some_and(|kind| !kind.is_empty()) {
            return None; // Attachments and other future item types.
        }
        let title = fields
            .name
            .as_ref()
            .and_then(|value| value.as_str())
            .filter(|name| !name.trim().is_empty())
            .unwrap_or("Untitled");
        let edited_ms = fields
            .mtime
            .and_then(|value| value.as_f64())
            .filter(|value| value.abs() <= 8_640_000_000_000_000.0)
            .map(|value| value as i64)
            .unwrap_or_else(|| jiff::Timestamp::now().as_millisecond());
        Some(Self {
            title: title.to_owned(),
            edited_ms,
        })
    }
}

pub(crate) fn matches(query: &str, title: &str, text: &str) -> bool {
    query.is_empty() || folded(title).contains(query) || folded(text).contains(query)
}

pub(crate) fn sort(notes: &mut [NoteEntry]) {
    notes.sort_by_key(|note| std::cmp::Reverse(note.edited_ms));
}

#[test]
fn shared_markdown_examples() {
    let source = include_str!("../../../packages/core/fixtures/item-format/notes.json");
    let cases: Vec<serde_json::Value> = serde_json::from_str(source).unwrap();
    for case in cases {
        let bytes = rmp_serde::to_vec_named(&case["meta"]).unwrap();
        let before = jiff::Timestamp::now().as_millisecond();
        let note = Metadata::read(&bytes);
        let Some(title) = case["title"].as_str() else {
            assert!(note.is_none());
            continue;
        };
        let note = note.unwrap();
        assert_eq!(note.title, title);
        match case["edited"].as_i64() {
            Some(time) => assert_eq!(note.edited_ms, time),
            None => assert!(note.edited_ms >= before),
        }
    }
}

/// Keep title, timestamp and Markdown together in the encrypted queue's existing
/// text field. A title-only edit then follows exactly the same fold, restart,
/// conflict and lost-answer paths as a body edit. Only Markdown goes on the wire.
#[derive(serde::Serialize, serde::Deserialize)]
pub(crate) struct Pending {
    pub(crate) title: String,
    pub(crate) edited_ms: i64,
    pub(crate) text: String,
}

impl Pending {
    pub(crate) fn encode(draft: &crate::NoteDraft, edited_ms: i64) -> crate::Result<String> {
        let pending = Self {
            title: draft.title.clone(),
            edited_ms,
            text: draft.text.clone(),
        };
        serde_json::to_string(&pending).map_err(|_| crate::days::invalid("invalid note"))
    }

    pub(crate) fn read(value: &str) -> Option<Self> {
        serde_json::from_str(value).ok()
    }

    pub(crate) fn draft(self, notebook_id: &str) -> crate::NoteDraft {
        crate::NoteDraft {
            notebook_id: notebook_id.to_owned(),
            title: self.title,
            text: self.text,
        }
    }

    pub(crate) fn apply(&self, item: &mut etebase::Item) -> Option<()> {
        let before = item.meta_raw().ok()?;
        Metadata::read(&before)?;
        let meta = replace_fields(&before, &self.title, self.edited_ms)?;
        item.set_content(self.text.as_bytes()).ok()?;
        item.set_meta_raw(&meta).ok()
    }
}

/// Keep other clients' fields byte for byte, including nested values. Refuse a
/// malformed map instead of replacing it with a new one.
fn replace_fields(before: &[u8], title: &str, edited_ms: i64) -> Option<Vec<u8>> {
    edit_metadata(before, Some(title), None, edited_ms)
}

pub(crate) fn edit_metadata(
    before: &[u8],
    name: Option<&str>,
    color: Option<&str>,
    edited_ms: i64,
) -> Option<Vec<u8>> {
    let mut reader = std::io::Cursor::new(before);
    let count = rmp::decode::read_map_len(&mut reader).ok()?;
    let mut kept = Vec::new();
    let mut size = 1 + u32::from(name.is_some()) + u32::from(color.is_some());
    for _ in 0..count {
        let start = usize::try_from(reader.position()).ok()?;
        let key: String = rmp_serde::from_read(&mut reader).ok()?;
        let _: serde::de::IgnoredAny = rmp_serde::from_read(&mut reader).ok()?;
        if key != "mtime"
            && (key != "name" || name.is_none())
            && (key != "color" || color.is_none())
        {
            let end = usize::try_from(reader.position()).ok()?;
            kept.extend_from_slice(before.get(start..end)?);
            size = size.checked_add(1)?;
        }
    }
    if usize::try_from(reader.position()).ok()? != before.len() {
        return None;
    }
    let mut result = Vec::new();
    rmp::encode::write_map_len(&mut result, size).ok()?;
    result.extend(kept);
    for (key, value) in [("name", name), ("color", color)] {
        if let Some(value) = value {
            result.extend(rmp_serde::to_vec(&key).ok()?);
            result.extend(rmp_serde::to_vec(&value).ok()?);
        }
    }
    result.extend(rmp_serde::to_vec(&"mtime").ok()?);
    result.extend(rmp_serde::to_vec(&edited_ms).ok()?);
    Some(result)
}

#[test]
fn replacing_title_and_time_keeps_other_metadata() {
    let other = serde_json::json!({"deep": [1, null, "two"]});
    let meta = serde_json::json!({"type": "", "other": other, "name": "a", "mtime": 1});
    let before = rmp_serde::to_vec_named(&meta).unwrap();
    let after = replace_fields(&before, "b", 2).unwrap();
    let read: serde_json::Value = rmp_serde::from_slice(&after).unwrap();
    assert_eq!(read["other"], other);
    assert_eq!(read["type"], "");
    assert_eq!(read["name"], "b");
    assert_eq!(read["mtime"], 2);
    assert!(replace_fields(&[0x90], "b", 2).is_none());
}

impl crate::NoteDraft {
    pub(crate) fn with_title(mut self, copy: bool) -> Self {
        const COPY: &str = " (conflicted copy)";
        if self.title.trim().is_empty() {
            self.title = "Untitled".to_owned();
        }
        if copy && !self.title.ends_with(COPY) {
            self.title.push_str(COPY);
        }
        self
    }
}

#[test]
fn unfamiliar_binary_metadata_survives_a_rename() {
    // A map containing one opaque field, with bytes that are not UTF-8.
    let before = [0x81, 0xa1, b'x', 0xc4, 2, 0xfe, 0xff];
    assert!(Metadata::read(&before).is_some());
    let after = replace_fields(&before, "New", 3).unwrap();
    assert_eq!(&after[1..before.len()], &before[1..]);
    assert_eq!(Metadata::read(&after).unwrap().title, "New");
}
