//! Reconcile only the generated items. IDs from Etebase are ASCII, so
//! BTreeMap order gives all clients the same calendar and duplicate winners.
use std::collections::{BTreeMap, BTreeSet};

use super::{generated, Entry};
use crate::ical::CalendarItem;

#[derive(Default)]
pub(crate) struct Plan {
    pub canonical: Option<String>,
    /// Generated UID to create.
    pub create: BTreeSet<String>,
    /// Item UID to generated UID.
    pub update: BTreeMap<String, String>,
    pub remove: BTreeSet<String>,
    pub retire: Vec<String>,
    pub cleanup: BTreeMap<String, BTreeSet<String>>,
}

pub(crate) struct Snapshot {
    pub active: bool,
    pub complete: bool,
    pub items: BTreeMap<String, Option<String>>,
}

impl Snapshot {
    fn generated_items(&self) -> Result<BTreeMap<String, (String, CalendarItem)>, &'static str> {
        if !self.complete {
            return Err("incomplete-calendar");
        }
        let mut result = BTreeMap::new();
        for (item, content) in &self.items {
            let text = content.as_deref().ok_or("unreadable-calendar-item")?;
            let Some(event) = CalendarItem::read(text, "VEVENT") else {
                continue;
            };
            let Some(uid) = event.main.property("UID").filter(|p| generated(p.value)) else {
                continue;
            };
            result.insert(item.clone(), (uid.value.to_owned(), event));
        }
        Ok(result)
    }
}

/// Callers pass only calendars whose ownership and permissions were verified.
/// Incomplete retired calendars can wait. A partial active destination cannot.
pub(crate) fn build(
    wanted: &BTreeMap<String, Entry>,
    writable: &BTreeMap<String, Snapshot>,
) -> Result<Plan, &'static str> {
    let mut plan = Plan::default();
    for (id, calendar) in writable {
        if calendar.active && plan.canonical.is_none() {
            plan.canonical = Some(id.clone());
            let mut kept = BTreeSet::new();
            for (item, (uid, event)) in calendar.generated_items()? {
                if let Some(entry) = wanted.get(&uid).filter(|_| kept.insert(uid.clone())) {
                    if !entry.matches(&uid, &event) {
                        plan.update.insert(item, uid);
                    }
                } else {
                    plan.remove.insert(item);
                }
            }
            plan.create = wanted
                .keys()
                .filter(|k| !kept.contains(*k))
                .cloned()
                .collect();
        } else {
            if calendar.active {
                plan.retire.push(id.clone());
            }
            if let Ok(items) = calendar.generated_items() {
                if !items.is_empty() {
                    plan.cleanup.insert(id.clone(), items.into_keys().collect());
                }
            }
        }
    }
    Ok(plan)
}

#[cfg(test)]
mod tests {
    use super::*;
    use jiff::civil::Date;
    use serde_json::{json, Value};

    #[test]
    fn shared_plans() {
        let data = include_str!("../../../../contracts/birthday-calendar/v1-vectors.json");
        let vectors: Value = serde_json::from_str(data).unwrap();
        for row in vectors["plans"].as_array().unwrap() {
            let mut input = BTreeMap::new();
            let mut wanted = BTreeMap::new();
            for event in row["events"].as_array().unwrap() {
                let uid = event["uid"].as_str().unwrap().to_owned();
                let number = |name: &str| serde_json::from_value(event[name].clone()).unwrap();
                let date = Date::new(1972, number("month"), number("day")).unwrap();
                let name = event["name"].as_str().unwrap().to_owned();
                wanted.insert(uid.clone(), Entry { name, date });
                input.insert(uid, event);
            }
            let mut calendars = BTreeMap::new();
            for list in row["calendars"].as_array().unwrap() {
                if list["writable"] != true {
                    continue;
                }
                let mut items = BTreeMap::new();
                for item in list["items"].as_array().unwrap() {
                    let key = item["itemUid"].as_str().unwrap().to_owned();
                    items.insert(key, item["content"].as_str().map(str::to_owned));
                }
                let active = list["state"] == "active";
                let complete = list["complete"] == true;
                calendars.insert(
                    list["uid"].as_str().unwrap().to_owned(),
                    Snapshot {
                        active,
                        complete,
                        items,
                    },
                );
            }
            let actual = match build(&wanted, &calendars) {
                Err(reason) => json!({"kind":"skip", "reason":reason}),
                Ok(plan) => {
                    let create: Vec<_> = plan.create.iter().map(|k| input[k]).collect();
                    let update: Vec<_> = plan
                        .update
                        .iter()
                        .map(|(item, uid)| json!({"itemUid":item, "event":input[uid]}))
                        .collect();
                    let cleanup: Vec<_> = plan
                        .cleanup
                        .iter()
                        .map(|(id, items)| json!({"calendarUid":id, "itemUids":items}))
                        .collect();
                    json!({"kind":"plan","plan":{
                        "canonical":plan.canonical,"create":create,"update":update,
                        "remove":plan.remove,"retire":plan.retire,"cleanup":cleanup
                    }})
                }
            };
            assert_eq!(actual, row["expected"], "{}", row["case"]);
        }
    }
}
