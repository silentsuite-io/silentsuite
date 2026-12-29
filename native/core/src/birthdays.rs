//! Shared birthday-calendar v1 format. Neither a birth year nor a vCard UID
//! belongs in the generated calendar.
pub(crate) mod plan;

use aws_lc_rs::digest::{digest, SHA256};
use jiff::civil::Date;

use crate::ical;
use crate::ical::CalendarItem;
use crate::types::Birthday;
use crate::vcard::Card;

pub(crate) fn uid(book: &str, item: &str) -> String {
    let hash = digest(&SHA256, format!("{book}/{item}").as_bytes());
    let suffix: String = hash.as_ref()[..16]
        .iter()
        .map(|b| format!("{b:02x}"))
        .collect();
    format!("ss-bday1-{suffix}")
}

pub(crate) fn generated(value: &str) -> bool {
    value.strip_prefix("ss-bday1-").is_some_and(|suffix| {
        suffix.len() == 32
            && suffix
                .bytes()
                .all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'))
    })
}

pub(crate) struct Entry {
    name: String,
    date: Date,
}

impl Entry {
    pub(crate) fn from_card(card: &Card) -> Option<Self> {
        if !card.is_whole() {
            return None;
        }
        let (_, property) = card.last("BDAY")?;
        if !property.is_readable() {
            return None;
        }
        let Birthday::Date { month, day, .. } = crate::contact::birthday(&property)? else {
            return None;
        };
        let mut name = match card.last("FN") {
            Some((_, p)) if p.is_readable() => p.text().trim().to_owned(),
            Some(_) => return None,
            None => String::new(),
        };
        if name.is_empty() {
            let (_, property) = card.last("N")?;
            if !property.is_readable() {
                return None;
            }
            let parts = property.components();
            name = [1usize, 0]
                .into_iter()
                .filter_map(|i| parts.get(i))
                .map(|s| s.trim())
                .filter(|s| !s.is_empty())
                .collect::<Vec<_>>()
                .join(" ");
        }
        let date = Date::new(1972, month.try_into().ok()?, day.try_into().ok()?).ok()?;
        (!name.is_empty()).then_some(Self { name, date })
    }

    fn rule(&self) -> &'static str {
        if self.date.month() == 2 && self.date.day() == 29 {
            "FREQ=YEARLY;BYMONTH=2;BYMONTHDAY=-1"
        } else {
            "FREQ=YEARLY"
        }
    }

    fn dates(&self) -> (String, String) {
        let compact = |day: Date| day.to_string().replace('-', "");
        let end = crate::days::add_days(self.date, 1).expect("1972 has a following year");
        (compact(self.date), compact(end))
    }

    pub(crate) fn content(&self, id: &str) -> String {
        let (start, end) = self.dates();
        let mut text = String::new();
        for line in [
            "BEGIN:VCALENDAR",
            "VERSION:2.0",
            "PRODID:-//SilentSuite//Birthdays v1//EN",
            "BEGIN:VEVENT",
            &format!("UID:{id}"),
            "DTSTAMP:19720101T000000Z",
            &format!("DTSTART;VALUE=DATE:{start}"),
            &format!("DTEND;VALUE=DATE:{end}"),
            &format!("RRULE:{}", self.rule()),
            &format!("SUMMARY:🎂 {}", ical::escape(&self.name)),
            "TRANSP:TRANSPARENT",
            "END:VEVENT",
            "END:VCALENDAR",
        ] {
            ical::fold(line, &mut text);
        }
        text
    }

    pub(crate) fn matches(&self, id: &str, event: &CalendarItem) -> bool {
        let field = |key| event.main.property(key);
        let date = |key, value: &str| {
            field(key).is_some_and(|p| {
                p.parameter("VALUE")
                    .is_some_and(|kind| kind.eq_ignore_ascii_case("DATE"))
                    && p.value == value
            })
        };
        let (start, end) = self.dates();
        field("UID").is_some_and(|p| p.value == id)
            && date("DTSTART", &start)
            && date("DTEND", &end)
            && field("RRULE").is_some_and(|p| p.value == self.rule())
            && field("SUMMARY").is_some_and(|p| p.text() == format!("🎂 {}", self.name))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::{json, Value};

    #[test]
    fn shared_birthday_vectors() {
        let data = include_str!("../../../contracts/birthday-calendar/v1-vectors.json");
        let cases: Value = serde_json::from_str(data).unwrap();
        for row in cases["identity"].as_array().unwrap() {
            let book = row["bookUid"].as_str().unwrap();
            let item = row["itemUid"].as_str().unwrap();
            assert_eq!(row["uid"], uid(book, item));
        }
        for row in cases["birthdays"].as_array().unwrap() {
            let card = Card::read(row["vcard"].as_str().unwrap()).unwrap();
            let found = Entry::from_card(&card)
                .map(|e| json!({"name": e.name, "month": e.date.month(), "day": e.date.day()}));
            assert_eq!(row["expected"], json!(found), "{}", row["case"]);
        }
        for key in ["events", "eventMismatches"] {
            for row in cases[key].as_array().unwrap() {
                let input = &row["event"];
                let id = input["uid"].as_str().unwrap();
                let number = |name: &str| serde_json::from_value(input[name].clone()).unwrap();
                let entry = Entry {
                    name: input["name"].as_str().unwrap().to_owned(),
                    date: Date::new(1972, number("month"), number("day")).unwrap(),
                };
                let matches = |s: &str| {
                    CalendarItem::read(s, "VEVENT").is_some_and(|e| entry.matches(id, &e))
                };
                if key == "events" {
                    let output = entry.content(id);
                    assert!(output.lines().all(|l| l.len() <= 75));
                    assert!(matches(&output));
                    // Compare the writer with the shared canonical example independently of matches().
                    let unfold = |s: &str| s.replace("\r\n ", "");
                    assert_eq!(unfold(&output), unfold(row["ics"][0].as_str().unwrap()));
                    for stored in row["ics"].as_array().unwrap() {
                        assert!(matches(stored.as_str().unwrap()), "{}", row["case"]);
                    }
                } else {
                    assert!(!matches(row["ics"].as_str().unwrap()), "{}", row["case"]);
                }
            }
        }
    }
}
