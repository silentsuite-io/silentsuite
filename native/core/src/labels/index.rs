//! The shared label history uses the web label-index v1 format. Merging
//! replicas takes maxima, while an accepted use increments each key once.
use std::collections::{BTreeMap, BTreeSet};

use jiff::Timestamp;
use serde_json::{json, Value};

use super::trim;
use crate::kind::Kind;

#[derive(Clone, Default)]
pub(crate) struct Index {
    updated: i64,
    entries: BTreeMap<String, Entry>,
}

#[derive(Clone)]
struct Entry {
    label: String,
    count: u64,
    used: i64,
    sources: BTreeMap<String, u64>,
}

pub(crate) fn date(value: &Value) -> i64 {
    value
        .as_str()
        .and_then(|s| s.parse::<Timestamp>().ok())
        .map_or(0, |time| time.as_millisecond())
}

fn iso(ms: i64) -> String {
    format!(
        "{:.3}",
        Timestamp::from_millisecond(ms).expect("a parsed or system timestamp")
    )
}

fn count(value: &Value) -> u64 {
    value.as_f64().unwrap_or_default() as u64
}

/// Keep extensions on the destination document, entries and source counts.
/// Decline a malformed destination rather than replace any of its content.
pub(crate) fn overlay(old: &Value, merged: &Value) -> Option<Value> {
    let mut document = old.clone();
    document["updatedAt"] = merged["updatedAt"].clone();
    let labels = document.get_mut("labels")?.as_object_mut()?;
    for (key, entry) in merged.get("labels")?.as_object()? {
        let Some(stored) = labels.get_mut(key) else {
            labels.insert(key.clone(), entry.clone());
            continue;
        };
        let row = stored.as_object_mut()?;
        let name = row.get("label").map_or(Some(key.as_str()), Value::as_str)?;
        if trim(name).to_lowercase() != *key {
            return None;
        }
        for field in ["label", "count", "lastUsedAt"] {
            row.insert(field.into(), entry[field].clone());
        }
        if let Some(sources) = entry["sources"].as_object() {
            let counts = row.entry("sources").or_insert_with(|| json!({}));
            counts.as_object_mut()?.extend(sources.clone());
        }
    }
    Some(document)
}

impl Index {
    pub(crate) fn merge(&mut self, document: &Value) {
        let Some(labels) = document["labels"].as_object() else {
            return;
        };
        self.updated = self.updated.max(date(&document["updatedAt"]));
        for (key, raw) in labels {
            if !raw.is_object() {
                continue;
            }
            let name = raw.get("label").map_or(Some(key.as_str()), Value::as_str);
            let Some(name) = name.map(trim).filter(|s| !s.is_empty()) else {
                continue;
            };
            let used = date(&raw["lastUsedAt"]);
            let entry = self.entry(name, used);
            entry.count = entry.count.max(count(&raw["count"]));
            if used > entry.used {
                entry.label = name.to_owned();
                entry.used = used;
            }
            for source in ["calendar", "tasks", "contacts"] {
                let value = count(&raw["sources"][source]);
                if value > 0 {
                    let old = entry.sources.entry(source.into()).or_default();
                    *old = (*old).max(value);
                }
            }
        }
    }

    fn entry(&mut self, label: &str, used: i64) -> &mut Entry {
        self.entries
            .entry(label.to_lowercase())
            .or_insert_with(|| Entry {
                label: label.to_owned(),
                count: 0,
                used,
                sources: BTreeMap::new(),
            })
    }

    pub(crate) fn seed(&mut self, visible: Self) {
        for (key, entry) in visible.entries {
            let count = entry.count;
            let stored = self.entries.entry(key).or_insert(entry);
            stored.count = stored.count.max(count);
        }
    }

    pub(crate) fn record(&mut self, kind: Kind, labels: &[String], time: i64) {
        let source = match kind {
            Kind::Event => "calendar",
            Kind::Task => "tasks",
            Kind::Contact => "contacts",
            Kind::Note => return,
        };
        let mut seen = BTreeSet::new();
        for name in labels.iter().map(|s| trim(s)) {
            if name.is_empty() || !seen.insert(name.to_lowercase()) {
                continue;
            }
            self.updated = self.updated.max(time);
            let entry = self.entry(name, time);
            entry.used = entry.used.max(time);
            entry.count = entry.count.saturating_add(1);
            let uses = entry.sources.entry(source.into()).or_default();
            *uses = uses.saturating_add(1);
        }
    }

    pub(crate) fn document(&self) -> Value {
        let mut labels = serde_json::Map::new();
        for (key, entry) in &self.entries {
            let mut item = json!({
                "label": entry.label, "count": entry.count, "lastUsedAt": iso(entry.used)
            });
            if !entry.sources.is_empty() {
                item["sources"] = json!(entry.sources);
            }
            labels.insert(key.clone(), item);
        }
        json!({"version": 1, "updatedAt": iso(self.updated), "labels": labels})
    }

    pub(crate) fn suggest(&self, query: &str, existing: &[String]) -> Vec<String> {
        let query = trim(query).to_lowercase();
        let excluded: BTreeSet<_> = existing.iter().map(|s| trim(s).to_lowercase()).collect();
        let mut matches: Vec<_> = self
            .entries
            .iter()
            .filter(|(key, _)| !excluded.contains(*key) && key.contains(&query))
            .collect();
        matches.sort_unstable_by(|(ka, a), (kb, b)| {
            b.count
                .cmp(&a.count)
                .then(b.used.cmp(&a.used))
                .then(ka.cmp(kb))
        });
        matches
            .into_iter()
            .take(8)
            .map(|(_, e)| e.label.clone())
            .collect()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn merge_uses_the_most_recent_name_and_maximum_counts() {
        let mut index = Index::default();
        index.merge(&json!({"labels":{
            "one":{"label":" Work ", "count":4.8, "sources":{"calendar":2}, "lastUsedAt":"2026-07-09T10:00:00Z"},
            "two":{"label":"work", "count":3, "sources":{"tasks":1}, "lastUsedAt":"2026-07-09T11:00:00Z"},
            "bad":{"label":" "}, "broken":null
        }}));
        index.merge(&index.document());
        index.record(Kind::Task, &["WORK".into(), "work ".into()], 0);
        let doc = index.document();
        assert_eq!(doc["labels"].as_object().unwrap().len(), 1);
        assert_eq!(
            doc["labels"]["work"],
            json!({
                "label":"work","count":5,"sources":{"calendar":2,"tasks":2},
                "lastUsedAt":"2026-07-09T11:00:00.000Z"
            })
        );
    }

    #[test]
    fn updating_usage_preserves_unknown_fields() {
        let old = json!({"version":1,"extra":42,"labels":{"work":{
            "label":"Work","color":"green","sources":{"other":3}
        }}});
        let mut index = Index::default();
        index.merge(&old);
        index.record(Kind::Task, &["Work".into()], 100);
        let doc = overlay(&old, &index.document()).unwrap();
        assert_eq!(doc["extra"], 42);
        assert_eq!(doc["labels"]["work"]["color"], "green");
        let counts = &doc["labels"]["work"]["sources"];
        assert_eq!(counts, &json!({"other":3,"tasks":1}));
        let broken = json!({"labels":{"work":false}});
        assert!(overlay(&broken, &index.document()).is_none());
    }

    #[test]
    fn suggestions_exclude_chosen_before_limiting_and_rank_usage_first() {
        let mut index = Index::default();
        for n in 0..10 {
            index.record(Kind::Contact, &[format!("Tag {n}")], n);
        }
        index.record(Kind::Event, &["tag 0".into()], 1);
        let labels = index.suggest(" AG ", &["TAG 9".into()]);
        assert_eq!(labels.len(), 8);
        assert_eq!(&labels[..2], &["Tag 0", "Tag 8"]);
        assert_eq!(labels[7], "Tag 2");
    }
}
