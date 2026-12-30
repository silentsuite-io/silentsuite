//! Reading and writing iCalendar text. The rules follow `packages/core/src/utils/ical-parser.ts`,
//! so that an item another client wrote is read the same way here as in the web app.

pub(crate) mod export;
pub(crate) mod import;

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

    /// Only unambiguous parameters are safe to edit in place.
    pub(crate) fn single_parameter(&self, name: &str) -> Option<Option<&'a str>> {
        let mut values = self.parameters.iter().filter(|(key, _)| key == name);
        let value = values.next().map(|(_, value)| *value);
        values.next().is_none().then_some(value)
    }

    pub(crate) fn text(&self) -> String {
        unescape(self.value)
    }

    /// A list, such as the labels.
    pub(crate) fn texts(&self) -> impl Iterator<Item = String> + '_ {
        split_unescaped(self.value, ',').into_iter().map(unescape)
    }
}

/// `separator` is an ASCII character. Behind a backslash it is a part of the text.
pub(crate) fn split_unescaped(value: &str, separator: char) -> Vec<&str> {
    let mut parts = Vec::new();
    let mut from = 0;
    let mut escaped = false;
    for (at, char) in value.char_indices() {
        if char == separator && !escaped {
            parts.push(&value[from..at]);
            from = at + 1;
        }
        escaped = char == '\\' && !escaped;
    }
    parts.push(&value[from..]);
    parts
}

pub(crate) fn outside_quotes(text: &str, wanted: char) -> impl Iterator<Item = usize> + '_ {
    let mut quoted = false;
    text.char_indices().filter_map(move |(at, char)| {
        quoted ^= char == '"';
        (char == wanted && !quoted).then_some(at)
    })
}

pub(crate) fn unescape(value: &str) -> String {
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

    /// `kind` is a name such as `VALARM`.
    pub(crate) fn new(kind: &str) -> Self {
        Self(vec![format!("BEGIN:{kind}"), format!("END:{kind}")])
    }

    fn is_a(&self, kind: &str) -> bool {
        is(&self.0[0], &format!("BEGIN:{kind}"))
    }

    /// Logical property lines of a component without nested components.
    pub(crate) fn flat_lines(&self) -> Option<&[String]> {
        let lines = self.0.get(1..self.0.len().checked_sub(1)?)?;
        lines
            .iter()
            .all(|line| marker(line) == Marker::None)
            .then_some(lines)
    }

    /// Where its own properties of this name are.
    fn lines_of(&self, name: &str) -> Vec<usize> {
        let mut depth = 0;
        let mut found = Vec::new();
        for (at, line) in self.0.iter().enumerate() {
            match marker(line) {
                Marker::Begin => depth += 1,
                Marker::End => depth -= 1,
                Marker::None if depth == 1 && Property::read(line).name == name => found.push(at),
                Marker::None => {}
            }
        }
        found
    }

    pub(crate) fn remove(&mut self, name: &str) {
        for at in self.lines_of(name).into_iter().rev() {
            self.0.remove(at);
        }
    }

    /// Partition comma-separated dates without changing their parameters or
    /// timezone spelling. Never touch properties inside alarms.
    pub(crate) fn retain_dates(
        &mut self,
        mut keep: impl FnMut(&Property, &str) -> Option<bool>,
    ) -> Option<()> {
        let mut lines = Vec::new();
        for index in self
            .lines_of("EXDATE")
            .into_iter()
            .chain(self.lines_of("RDATE"))
        {
            let line = &self.0[index];
            let property = Property::read(line);
            let mut kept = Vec::new();
            for date in property.value.split(',') {
                if keep(&property, date)? {
                    kept.push(date);
                }
            }
            if !kept.is_empty() {
                let prefix = line.strip_suffix(property.value)?;
                lines.push(format!("{prefix}{}", kept.join(",")));
            }
        }
        self.remove("EXDATE");
        self.remove("RDATE");
        for line in lines {
            self.add(line);
        }
        Some(())
    }

    /// Leaves out some of its own properties.
    pub(crate) fn retain(&mut self, mut keep: impl FnMut(&Property) -> bool) {
        let mut depth = 0;
        self.0.retain(|line| {
            match marker(line) {
                Marker::Begin => depth += 1,
                Marker::End => depth -= 1,
                Marker::None if depth == 1 => return keep(&Property::read(line)),
                Marker::None => {}
            }
            true
        });
    }

    /// Edits or removes components of this kind without moving their siblings.
    pub(crate) fn retain_inner(&mut self, kind: &str, mut keep: impl FnMut(&mut Self) -> bool) {
        let mut at = 1;
        while at + 1 < self.0.len() {
            if marker(&self.0[at]) != Marker::Begin {
                at += 1;
                continue;
            }
            let mut depth = 0;
            let mut end = at;
            while end < self.0.len() {
                match marker(&self.0[end]) {
                    Marker::Begin => depth += 1,
                    Marker::End => depth -= 1,
                    Marker::None => {}
                }
                end += 1;
                if depth == 0 {
                    break;
                }
            }
            let mut inner = Self(self.0[at..end].to_vec());
            if !inner.is_a(kind) {
                at = end;
            } else if keep(&mut inner) {
                let length = inner.0.len();
                if self.0[at..end] != inner.0[..] {
                    self.0.splice(at..end, inner.0);
                }
                at += length;
            } else {
                self.0.drain(at..end);
            }
        }
    }

    /// Adds a line after its properties, which come before the components in it.
    pub(crate) fn add(&mut self, line: String) {
        let inner = self.0[1..]
            .iter()
            .position(|line| marker(line) != Marker::None);
        let at = inner.map_or(self.0.len(), |at| at + 1);
        self.0.insert(at, line);
    }

    /// Rewriting a value would drop parameters or collapse several properties.
    pub(crate) fn can_replace_value(&self, name: &str) -> bool {
        match self.lines_of(name).as_slice() {
            [] => true,
            [at] => self.0[*at]
                .split_once(':')
                .is_some_and(|(left, _)| left.eq_ignore_ascii_case(name)),
            _ => false,
        }
    }

    /// Puts one line in the place of all its properties of this name.
    pub(crate) fn set(&mut self, name: &str, line: String) {
        match self.lines_of(name).first() {
            Some(at) => {
                let at = *at;
                self.remove(name);
                self.0.insert(at, line);
            }
            None => self.add(line),
        }
    }

    /// An empty text is no property.
    pub(crate) fn set_text(&mut self, name: &str, text: &str) {
        if text.is_empty() {
            self.remove(name);
        } else {
            self.set(name, format!("{name}:{}", escape(text)));
        }
    }

    pub(crate) fn add_inner(&mut self, component: Self) {
        let end = self.0.len() - 1;
        self.0.splice(end..end, component.0);
    }

    /// Takes over the properties with these names and the components of one kind as they are.
    pub(crate) fn copy_from(&mut self, from: &Self, names: &[&str], components: &str) {
        self.copy_properties(from, names);
        let end = self.0.len() - 1;
        let wanted = from.inner(components).into_iter();
        self.0.splice(end..end, wanted.flat_map(|block| block.0));
    }

    pub(crate) fn copy_properties(&mut self, from: &Self, names: &[&str]) {
        for name in names {
            for at in from.lines_of(name) {
                self.add(from.0[at].clone());
            }
        }
    }

    /// The components of one kind in it.
    pub(crate) fn inner(&self, kind: &str) -> Vec<Self> {
        let mut inner = blocks(&self.0[..self.0.len() - 1]).unwrap_or_default();
        inner.retain(|block| block.is_a(kind));
        inner
    }

    /// Gives its own properties of this name another one.
    pub(crate) fn rename(&mut self, from: &str, to: &str) {
        for at in self.lines_of(from) {
            self.0[at].replace_range(..from.len(), to);
        }
    }
}

pub(crate) fn escape(text: &str) -> String {
    let mut escaped = String::with_capacity(text.len());
    let text = text.replace("\r\n", "\n").replace('\r', "\n");
    for char in text.chars() {
        match char {
            '\n' => escaped.push_str("\\n"),
            '\\' | ';' | ',' => escaped.extend(['\\', char]),
            char if char.is_control() && char != '\t' => {}
            char => escaped.push(char),
        }
    }
    escaped
}

/// A whole stored item, for changing it. Everything in it is kept: each line comes out as it went
/// in, unless a change is about it.
#[derive(Clone)]
pub(crate) struct Document {
    /// VERSION and the like.
    properties: Vec<String>,
    components: Vec<Component>,
    main: usize,
}

impl Document {
    pub(crate) fn new(main: Component) -> Self {
        Self {
            properties: vec![
                "VERSION:2.0".to_owned(),
                "PRODID:-//SilentSuite//EN".to_owned(),
            ],
            components: vec![main],
            main: 0,
        }
    }

    /// `None` when something in the text could get lost.
    pub(crate) fn read(text: &str, component: &str) -> Option<Self> {
        let lines = unfold(text);
        let (properties, components) = if is(lines.first()?, "BEGIN:VCALENDAR") {
            let (last, inner) = lines[1..].split_last()?;
            let mut depth = 0;
            let mut properties = Vec::new();
            for line in inner {
                match marker(line) {
                    Marker::Begin => depth += 1,
                    Marker::End => depth -= 1,
                    Marker::None if depth == 0 => properties.push(line.clone()),
                    Marker::None => {}
                }
                if depth < 0 {
                    return None;
                }
            }
            if depth != 0 || !is(last, "END:VCALENDAR") {
                return None;
            }
            (properties, blocks(&lines)?)
        } else {
            let header = Self::new(Component::new(component)).properties;
            // A single component without anything around it.
            let whole = is(lines.first()?, &format!("BEGIN:{component}"));
            let end = lines
                .iter()
                .position(|line| is(line, &format!("END:{component}")))?;
            if !whole || end + 1 != lines.len() {
                return None;
            }
            (header, vec![Component(lines)])
        };
        let is_main =
            |block: &Component| block.is_a(component) && block.property("RECURRENCE-ID").is_none();
        // The same choice as when it is read.
        let main = components
            .iter()
            .position(is_main)
            .or_else(|| components.iter().position(|block| block.is_a(component)))?;
        Some(Self {
            properties,
            components,
            main,
        })
    }

    /// A split must not duplicate another master or an unrelated item.
    pub(crate) fn splittable(&self) -> bool {
        self.main().property("RECURRENCE-ID").is_none()
            && self.components.iter().enumerate().all(|(at, component)| {
                at == self.main
                    || component.is_a("VTIMEZONE")
                    || (component.is_a("VEVENT") && component.property("RECURRENCE-ID").is_some())
            })
    }

    pub(crate) fn main(&self) -> &Component {
        &self.components[self.main]
    }

    pub(crate) fn main_mut(&mut self) -> &mut Component {
        &mut self.components[self.main]
    }

    /// Goes through the changed occurrences. `keep` says whether one stays and may change it.
    pub(crate) fn retain_overrides(&mut self, mut keep: impl FnMut(&mut Component) -> bool) {
        let kind = self.main().0[0].clone();
        let mut main = 0;
        let components = std::mem::take(&mut self.components);
        for (at, mut component) in components.into_iter().enumerate() {
            if at == self.main {
                main = self.components.len();
            } else if is(&component.0[0], &kind)
                && component.property("RECURRENCE-ID").is_some()
                && !keep(&mut component)
            {
                continue;
            }
            self.components.push(component);
        }
        self.main = main;
    }

    /// Takes over the time zone definitions.
    pub(crate) fn copy_time_zones(&mut self, from: &Self) {
        let zones = from
            .components
            .iter()
            .filter(|block| block.is_a("VTIMEZONE"));
        let zones: Vec<Component> = zones.cloned().collect();
        self.main += zones.len();
        self.components.splice(0..0, zones);
    }

    pub(crate) fn write(&self) -> String {
        let begin = std::iter::once("BEGIN:VCALENDAR");
        let properties = self.properties.iter().map(String::as_str);
        let components = self.components.iter().flat_map(|component| &component.0);
        let mut text = String::new();
        for line in begin
            .chain(properties)
            .chain(components.map(String::as_str))
            .chain(["END:VCALENDAR"])
        {
            fold(line, &mut text);
        }
        text
    }
}

/// Writes a line in pieces of at most 75 bytes.
pub(crate) fn fold(line: &str, text: &mut String) {
    let mut length = 0;
    for char in line.chars() {
        if length + char.len_utf8() > 75 {
            text.push_str("\r\n ");
            length = 1;
        }
        text.push(char);
        length += char.len_utf8();
    }
    text.push_str("\r\n");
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
        Self::read_with_siblings(text, component, |_| {})
    }

    /// Inspect other components of the same kind before discarding unrelated ones.
    pub(crate) fn read_with_siblings(
        text: &str,
        component: &str,
        inspect: impl FnOnce(&[Component]),
    ) -> Option<Self> {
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
        inspect(&found);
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
        component.property("CATEGORIES").unwrap().texts().collect()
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
                // In contact.rs.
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
    fn what_is_not_changed_comes_out_as_it_went_in() {
        let long = "X-LONG;X-A=\"b;c\":".to_owned() + &"日本語 text ".repeat(20);
        let item = format!(
            "BEGIN:VCALENDAR\r\nVERSION:2.0\r\nX-WR-CALNAME:Home\r\nBEGIN:VTIMEZONE\r\n\
             TZID:Own\r\nEND:VTIMEZONE\r\nBEGIN:VEVENT\r\nUID:1\r\nSUMMARY;LANGUAGE=en:Old\r\n\
             {long}\r\nBEGIN:VALARM\r\nSUMMARY:Ring\r\nEND:VALARM\r\nEND:VEVENT\r\nEND:VCALENDAR\r\n"
        );
        let mut document = Document::read(&item, "VEVENT").unwrap();
        let written = document.write();
        assert!(written.split("\r\n").all(|line| line.len() <= 75));
        assert_eq!(unfold(&written), unfold(&item));

        let main = document.main_mut();
        main.set_text("SUMMARY", "a,b;c\\d\r\ne\u{7}");
        main.set_text("LOCATION", "Here");
        let written = document.write();
        let expected = item
            .replace("SUMMARY;LANGUAGE=en:Old", "SUMMARY:a\\,b\\;c\\\\d\\ne")
            .replace("BEGIN:VALARM", "LOCATION:Here\r\nBEGIN:VALARM");
        assert_eq!(unfold(&written), unfold(&expected));
        let main = CalendarItem::read(&written, "VEVENT").unwrap().main;
        assert_eq!(text(&main, "SUMMARY"), "a,b;c\\d\ne");
    }

    #[test]
    fn text_that_could_get_lost_is_not_opened_for_changes() {
        for item in [
            "BEGIN:VCALENDAR\nBEGIN:VEVENT\nUID:1\nEND:VEVENT",
            "BEGIN:VCALENDAR\nBEGIN:VEVENT\nUID:1\nEND:VCALENDAR",
            "BEGIN:VCALENDAR\nBEGIN:VEVENT\nEND:VEVENT\nEND:VCALENDAR\nBEGIN:VCALENDAR\nEND:VCALENDAR",
            "BEGIN:VCALENDAR\nVERSION:2.0\nEND:VCALENDAR",
            "BEGIN:VEVENT\nEND:VEVENT\nBEGIN:VEVENT\nEND:VEVENT",
            "",
        ] {
            assert!(Document::read(item, "VEVENT").is_none(), "{item}");
        }
        assert!(Document::read("BEGIN:VEVENT\nUID:1\nEND:VEVENT", "VEVENT").is_some());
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
