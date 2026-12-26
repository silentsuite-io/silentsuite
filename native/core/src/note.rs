//! Markdown lives in the item body. Title and edit time live in the Etebase metadata.

use std::collections::BTreeMap;

use crate::lists::folded;
use crate::types::NoteEntry;

pub(crate) struct Metadata {
    pub(crate) title: String,
    pub(crate) edited_ms: i64,
}

impl Metadata {
    pub(crate) fn read(bytes: &[u8]) -> Option<Self> {
        let map: BTreeMap<String, serde_json::Value> = rmp_serde::from_slice(bytes).ok()?;
        if let Some(kind) = map.get("type") {
            if !kind.is_null() && kind.as_str() != Some("") {
                return None; // Attachments and other future item types.
            }
        }
        let title = map
            .get("name")
            .and_then(|value| value.as_str())
            .filter(|name| !name.trim().is_empty())
            .unwrap_or("Untitled");
        let edited_ms = map
            .get("mtime")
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
