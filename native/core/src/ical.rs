//! Reading iCalendar text. The rules follow `packages/core/src/utils/ical-parser.ts`, so that an
//! item another client wrote is read the same way here as in the web app.

pub(crate) struct Property<'a> {
    /// In capitals.
    pub(crate) name: String,
    parameters: Vec<(String, &'a str)>,
    /// As written, with its escapes.
    pub(crate) value: &'a str,
}

impl<'a> Property<'a> {
    pub(crate) fn read(line: &'a str) -> Self {
        let (left, value) = match outside_quotes(line, ':').next() {
            Some(colon) => (&line[..colon], &line[colon + 1..]),
            None => (line, ""),
        };
        let mut semicolons = outside_quotes(left, ';');
        let mut parameters = Vec::new();
        let mut from = semicolons.next();
        let name = &left[..from.unwrap_or(left.len())];
        while let Some(start) = from {
            from = semicolons.next();
            let part = &left[start + 1..from.unwrap_or(left.len())];
            if let Some((name, value)) = part.split_once('=') {
                parameters.push((name.to_uppercase(), value));
            }
        }
        Self {
            name: name.to_uppercase(),
            parameters,
            value,
        }
    }

    /// The last of two equal names counts, and an empty value is no value.
    pub(crate) fn parameter(&self, name: &str) -> Option<&'a str> {
        self.parameters
            .iter()
            .rfind(|(key, _)| key == name)
            .map(|(_, value)| *value)
            .filter(|value| !value.is_empty())
    }

    pub(crate) fn text(&self) -> String {
        unescape(self.value)
    }
}

fn outside_quotes(text: &str, wanted: char) -> impl Iterator<Item = usize> + '_ {
    let mut quoted = false;
    text.char_indices().filter_map(move |(at, char)| {
        quoted ^= char == '"';
        (char == wanted && !quoted).then_some(at)
    })
}

fn unescape(value: &str) -> String {
    let mut text = String::with_capacity(value.len());
    let mut chars = value.chars();
    while let Some(char) = chars.next() {
        if char != '\\' {
            text.push(char);
            continue;
        }
        match chars.next() {
            Some('n' | 'N') => text.push('\n'),
            Some(escaped @ (',' | ';' | '\\')) => text.push(escaped),
            Some(other) => text.extend(['\\', other]),
            None => text.push('\\'),
        }
    }
    text
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum Marker {
    Begin,
    End,
    None,
}

fn marker(line: &str) -> Marker {
    let starts = |name: &str| {
        line.get(..name.len())
            .is_some_and(|start| start.eq_ignore_ascii_case(name))
    };
    if starts("BEGIN:") {
        Marker::Begin
    } else if starts("END:") {
        Marker::End
    } else {
        Marker::None
    }
}

fn is(line: &str, text: &str) -> bool {
    line.trim_end().eq_ignore_ascii_case(text)
}

/// Logical lines, without empty ones.
fn unfold(text: &str) -> Vec<String> {
    let mut lines: Vec<String> = Vec::new();
    for line in text.trim_start().split('\n') {
        let line = line.strip_suffix('\r').unwrap_or(line);
        match (line.strip_prefix([' ', '\t']), lines.last_mut()) {
            (Some(rest), Some(last)) => last.push_str(rest),
            _ => lines.push(line.to_owned()),
        }
    }
    lines.retain(|line| !line.is_empty());
    lines
}

/// One component with everything in it, from its BEGIN line to its END line.
#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) struct Component(Vec<String>);

impl Component {
    /// Its own properties, not those of components inside it.
    pub(crate) fn properties(&self) -> impl Iterator<Item = Property<'_>> {
        let mut depth = 0;
        self.0.iter().filter_map(move |line| {
            match marker(line) {
                Marker::Begin => depth += 1,
                Marker::End => depth -= 1,
                Marker::None if depth == 1 => return Some(Property::read(line)),
                Marker::None => {}
            }
            None
        })
    }

    pub(crate) fn property(&self, name: &str) -> Option<Property<'_>> {
        self.properties().find(|property| property.name == name)
    }
}

/// What one stored item holds.
pub(crate) struct CalendarItem {
    pub(crate) main: Component,
    /// Changed occurrences of the series: the same UID, with a RECURRENCE-ID.
    pub(crate) overrides: Vec<Component>,
}

impl CalendarItem {
    /// `component` is the kind to read, such as `VEVENT`.
    pub(crate) fn read(text: &str, component: &str) -> Option<Self> {
        let lines = unfold(text);
        let begin = format!("BEGIN:{component}");
        let end = format!("END:{component}");
        let wrapped = is(lines.first()?, "BEGIN:VCALENDAR");
        let blocks = if wrapped { blocks(&lines) } else { None };
        let Some(blocks) = blocks else {
            // Without a sound wrapper around it, the first component there is.
            let first = lines.iter().position(|line| is(line, &begin))?;
            let length = lines[first..].iter().position(|line| is(line, &end))?;
            return Some(Self {
                main: Component(lines[first..=first + length].to_vec()),
                overrides: Vec::new(),
            });
        };
        let mut found: Vec<Component> = blocks
            .into_iter()
            .filter(|block| is(&block.0[0], &begin))
            .collect();
        let main = found
            .iter()
            .position(|block| block.property("RECURRENCE-ID").is_none())
            .unwrap_or(0);
        if found.is_empty() {
            return None;
        }
        let main = found.remove(main);
        let uid = main.property("UID").map(|uid| uid.value.to_owned());
        let overrides = found
            .into_iter()
            .filter(|block| {
                uid.as_deref().is_some_and(|uid| !uid.is_empty())
                    && block.property("UID").map(|uid| uid.value) == uid.as_deref()
                    && block.property("RECURRENCE-ID").is_some()
            })
            .collect();
        Some(Self { main, overrides })
    }
}

/// The components directly inside the first line's. `None` if one of them does not end.
fn blocks(lines: &[String]) -> Option<Vec<Component>> {
    let mut found = Vec::new();
    let mut open: Vec<String> = Vec::new();
    let mut depth = 0;
    for line in &lines[1..] {
        let marker = marker(line);
        if depth == 0 && marker != Marker::Begin {
            if is(line, "END:VCALENDAR") {
                break;
            }
            continue;
        }
        open.push(match marker {
            Marker::None => line.clone(),
            _ => line.trim().to_owned(),
        });
        match marker {
            Marker::Begin => depth += 1,
            Marker::End => depth -= 1,
            Marker::None => {}
        }
        if depth == 0 {
            found.push(Component(std::mem::take(&mut open)));
        }
    }
    (depth == 0).then_some(found)
}

#[cfg(test)]
mod tests {
    use std::fs;
    use std::path::Path;

    use serde_json::Value;

    use super::*;

    fn text(component: &Component, name: &str) -> String {
        component
            .property(name)
            .map(|property| property.text())
            .unwrap_or_default()
    }

    fn categories(component: &Component) -> Vec<String> {
        let property = component.property("CATEGORIES").unwrap();
        let mut from = 0;
        let mut escaped = false;
        let mut found = Vec::new();
        for (at, char) in property.value.char_indices() {
            if char == ',' && !escaped {
                found.push(unescape(&property.value[from..at]));
                from = at + 1;
            }
            escaped = char == '\\' && !escaped;
        }
        found.push(unescape(&property.value[from..]));
        found
    }

    /// The files the web app and the Bridge are tested with. Every expectation must be known
    /// here, so that a new one cannot be passed over.
    #[test]
    fn the_item_format_corpus_is_read_as_expected() {
        let corpus =
            Path::new(env!("CARGO_MANIFEST_DIR")).join("../../packages/core/fixtures/item-format");
        let manifest = fs::read_to_string(corpus.join("manifest.json")).unwrap();
        let manifest: Value = serde_json::from_str(&manifest).unwrap();
        let mut read = 0;
        for fixture in manifest["fixtures"].as_array().unwrap() {
            let component = match fixture["kind"].as_str().unwrap() {
                "vevent" => "VEVENT",
                "vtodo" => "VTODO",
                // Contacts are not in the apps yet.
                "vcard" => continue,
                kind => panic!("unknown kind {kind}"),
            };
            let path = fixture["path"].as_str().unwrap();
            let content = fs::read_to_string(corpus.join(path)).unwrap();
            let item = CalendarItem::read(&content, component).unwrap().main;
            let raw = |name: &str| item.property(name).unwrap().value.to_owned();
            for (key, expected) in fixture["expected"].as_object().unwrap() {
                let found: Value = match key.as_str() {
                    "uid" => raw("UID").into(),
                    "summary" => text(&item, "SUMMARY").into(),
                    "description" => text(&item, "DESCRIPTION").into(),
                    "location" => text(&item, "LOCATION").into(),
                    "status" => raw("STATUS").into(),
                    "categories" => categories(&item).into(),
                    "rrule" => raw("RRULE").into(),
                    "dtstartUtc" | "dtstartLocal" => raw("DTSTART").into(),
                    "dtendUtc" | "dtendLocal" => raw("DTEND").into(),
                    "dueUtc" => raw("DUE").into(),
                    "priority" => raw("PRIORITY").parse::<i64>().unwrap().into(),
                    "percentComplete" => raw("PERCENT-COMPLETE").parse::<i64>().unwrap().into(),
                    "exdateLocal" => raw("EXDATE").split(',').collect::<Vec<_>>().into(),
                    "tzid" => {
                        for name in ["DTSTART", "DTEND", "EXDATE"] {
                            let zone = item.property(name).unwrap().parameter("TZID");
                            assert_eq!(zone, expected.as_str(), "{path} {name}");
                        }
                        continue;
                    }
                    // Tested with the event, in event.rs.
                    "utcOffsetMinutes" => continue,
                    key => panic!("unknown expectation {key}"),
                };
                assert_eq!(&found, expected, "{path} {key}");
            }
            read += 1;
        }
        assert_eq!(read, 3);
    }

    #[test]
    fn quotes_hide_separators() {
        let line = Property::read("dtstart;x=\"a:b;c\";TZID=\"Europe/Berlin\":20260101T100000");
        assert_eq!(line.name, "DTSTART");
        assert_eq!(line.parameter("X"), Some("\"a:b;c\""));
        assert_eq!(line.parameter("TZID"), Some("\"Europe/Berlin\""));
        assert_eq!(line.value, "20260101T100000");
    }

    #[test]
    fn properties_of_an_alarm_are_not_the_events() {
        let item = "BEGIN:VCALENDAR\r\nBEGIN:VEVENT\r\nUID:1\r\nBEGIN:VALARM\r\n\
                    DESCRIPTION:Ring\r\nEND:VALARM\r\nDESCRIPTION:A lo\r\n ng one\r\n\
                    END:VEVENT\r\nEND:VCALENDAR\r\n";
        let item = CalendarItem::read(item, "VEVENT").unwrap();
        assert_eq!(text(&item.main, "DESCRIPTION"), "A long one");
    }

    #[test]
    fn changed_occurrences_are_kept_apart() {
        let item = "BEGIN:VCALENDAR\nBEGIN:VEVENT\nUID:1\nRECURRENCE-ID:20260102\nEND:VEVENT\n\
                    BEGIN:VEVENT\nUID:1\nSUMMARY:Series\nEND:VEVENT\n\
                    BEGIN:VEVENT\nUID:2\nRECURRENCE-ID:20260102\nEND:VEVENT\nEND:VCALENDAR";
        let item = CalendarItem::read(item, "VEVENT").unwrap();
        assert_eq!(text(&item.main, "SUMMARY"), "Series");
        assert_eq!(item.overrides.len(), 1);
        assert!(CalendarItem::read("BEGIN:VCALENDAR\nEND:VCALENDAR", "VEVENT").is_none());
        assert!(CalendarItem::read("nothing", "VEVENT").is_none());
        assert!(CalendarItem::read("", "VEVENT").is_none());
    }
}
