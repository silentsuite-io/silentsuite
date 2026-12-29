//! Reading and writing vCard text. The rules follow `packages/core/src/utils/vcard-parser.ts`, so
//! that a card another client wrote is read the same way here as in the web app. Unlike there, a card
//! keeps its version, and each line that is not changed keeps every byte.

pub(crate) mod fields;

use std::collections::BTreeMap;

use crate::ical::{escape, fold, outside_quotes, split_unescaped, unescape};

/// The name Apple's label for a phone number, an email or a postal address has.
const LABEL: &str = "X-ABLABEL";
/// A property name with its parameters that is longer does not say how its value is encoded. This
/// limits the work for a damaged card.
const LONGEST_HEADER: usize = 4096;

pub(crate) struct Property<'a> {
    /// In capitals, without its group.
    pub(crate) name: String,
    /// In capitals. Empty without one.
    pub(crate) group: String,
    /// The names are in capitals. A value without a name is a TYPE.
    parameters: Vec<(String, &'a str)>,
    /// As written.
    pub(crate) value: &'a str,
}

impl<'a> Property<'a> {
    pub(crate) fn read(line: &'a str) -> Self {
        let (name, parts, value) = split(line);
        let (group, name) = name.rsplit_once('.').unwrap_or(("", name));
        let unquoted = |value: &'a str| {
            let inner = value.strip_prefix('"');
            inner.and_then(|v| v.strip_suffix('"')).unwrap_or(value)
        };
        let parameter = |part: &'a str| match part.split_once('=') {
            Some((name, value)) => (name.to_uppercase(), unquoted(value)),
            None => ("TYPE".to_owned(), part),
        };
        Self {
            name: name.to_uppercase(),
            group: group.to_uppercase(),
            parameters: parts.into_iter().map(parameter).collect(),
            value,
        }
    }

    /// All values of this name in one, with commas. `None` without any.
    pub(crate) fn parameter(&self, name: &str) -> Option<String> {
        let parts = self.parameters.iter().filter(|(key, _)| key == name);
        let parts: Vec<&str> = parts.map(|(_, value)| *value).collect();
        let joined = parts.join(",");
        (!joined.is_empty()).then_some(joined)
    }

    pub(crate) fn has_value_type(&self, name: &str) -> bool {
        let types = self.parameter("VALUE").unwrap_or_default();
        let mut types = types.split(',');
        types.any(|one| one.trim().eq_ignore_ascii_case(name))
    }

    pub(crate) fn encoding(&self) -> Option<String> {
        self.parameter("ENCODING").map(|name| name.to_uppercase())
    }

    fn is_quoted_printable(&self) -> bool {
        self.encoding().as_deref() == Some("QUOTED-PRINTABLE")
    }

    /// `None` if nobody can say what the text is.
    fn decoded(&self, value: &str) -> Option<String> {
        match self.encoding().as_deref() {
            None | Some("8BIT" | "7BIT") => return Some(unescape(value)),
            Some("QUOTED-PRINTABLE") => {}
            Some(_) => return None,
        }
        let mut bytes = Vec::with_capacity(value.len());
        let mut rest = value.as_bytes();
        while let [first, after @ ..] = rest {
            rest = after;
            if *first != b'=' {
                bytes.push(*first);
                continue;
            }
            let digit = |at: usize| char::from(*after.get(at)?).to_digit(16);
            let byte = digit(0)? * 16 + digit(1)?;
            bytes.push(u8::try_from(byte).ok()?);
            rest = &after[2..];
        }
        if !value.is_ascii() {
            return None;
        }
        let set = self.parameter("CHARSET").unwrap_or_default();
        let text = match set.to_ascii_lowercase().as_str() {
            "" | "utf-8" | "utf8" | "us-ascii" => String::from_utf8(bytes).ok()?,
            // What differs between these two is left out.
            "iso-8859-1" | "windows-1252" if !bytes.iter().any(|b| (0x80..0xa0).contains(b)) => {
                bytes.into_iter().map(char::from).collect()
            }
            _ => return None,
        };
        Some(unescape(&text))
    }

    pub(crate) fn is_readable(&self) -> bool {
        self.decoded(self.value).is_some()
    }

    /// A text that cannot be decoded is given as it is written.
    pub(crate) fn text(&self) -> String {
        let decoded = self.decoded(self.value);
        decoded.unwrap_or_else(|| self.value.to_owned())
    }

    fn parts(&self, separator: char) -> Vec<String> {
        let is_readable = self.is_readable();
        let parts = split_unescaped(self.value, separator).into_iter();
        let parts = parts.map(|part| {
            let decoded = is_readable.then(|| self.decoded(part)).flatten();
            decoded.unwrap_or_else(|| part.to_owned())
        });
        parts.collect()
    }

    /// The parts of a name or an address.
    pub(crate) fn components(&self) -> Vec<String> {
        self.parts(';')
    }

    /// A list, such as the labels.
    pub(crate) fn texts(&self) -> Vec<String> {
        self.parts(',')
    }
}

/// The name with its group, the parameters and the value.
fn split(line: &str) -> (&str, Vec<&str>, &str) {
    let (left, value) = match outside_quotes(line, ':').next() {
        Some(colon) => (&line[..colon], &line[colon + 1..]),
        None => (line, ""),
    };
    let mut parts = Vec::new();
    let mut from = 0;
    for at in outside_quotes(left, ';') {
        parts.push(&left[from..at]);
        from = at + 1;
    }
    parts.push(&left[from..]);
    let name = parts.remove(0);
    if parts.last() == Some(&"") {
        parts.pop();
    }
    (name, parts, value)
}

/// Whether the line begins or ends a card. An indented one goes on with the line before it.
fn boundary(line: &str) -> Option<bool> {
    let line = line.trim_end();
    if line.eq_ignore_ascii_case("BEGIN:VCARD") {
        Some(true)
    } else if line.eq_ignore_ascii_case("END:VCARD") {
        Some(false)
    } else {
        None
    }
}

struct Line {
    /// As stored, with its folds and its end.
    raw: String,
    /// In one piece. Empty for a line that was removed.
    text: String,
    /// Whether its value goes on after a `=` at the end, once that is known.
    is_encoded: Option<bool>,
}

impl Line {
    fn new(text: String) -> Self {
        let mut raw = String::new();
        fold(&text, &mut raw);
        // Keep a quoted-printable escape intact across a vCard fold. Otherwise
        // readers consume the '=' as a soft break and lose the encoded byte.
        if raw.contains("=\r\n ") && Property::read(&text).is_quoted_printable() {
            raw = raw.replace("=\r\n ", "=\r\n=");
        }
        Self {
            raw,
            text,
            is_encoded: None,
        }
    }

    fn goes_on(&mut self) -> bool {
        if !self.text.ends_with('=') {
            return false;
        }
        if let Some(known) = self.is_encoded {
            return known;
        }
        let is_encoded = Property::read(&self.text).is_quoted_printable();
        let is_complete = outside_quotes(&self.text, ':').next().is_some();
        if is_complete || self.text.len() > LONGEST_HEADER {
            self.is_encoded = Some(is_encoded);
        }
        is_encoded
    }
}

pub(crate) struct Card {
    lines: Vec<Line>,
}

impl Card {
    pub(crate) fn new(uid: &str) -> Self {
        let lines = [
            "BEGIN:VCARD".to_owned(),
            "VERSION:3.0".to_owned(),
            "PRODID:-//SilentSuite//EN".to_owned(),
            format!("UID:{uid}"),
            // This version always has one.
            "N:;;;;".to_owned(),
            "END:VCARD".to_owned(),
        ];
        Self {
            lines: lines.map(Line::new).into(),
        }
    }

    /// `None` for content that is not a card.
    pub(crate) fn read(content: &str) -> Option<Self> {
        let mut lines: Vec<Line> = Vec::new();
        for raw in content.split_inclusive('\n') {
            let text = raw.strip_suffix('\n').unwrap_or(raw);
            let text = text.strip_suffix('\r').unwrap_or(text);
            let before = lines.last_mut().filter(|line| !line.text.is_empty());
            if let Some(before) = before {
                // First, because then spaces belong to the value.
                let goes_on = before.goes_on();
                if goes_on && boundary(text).is_none() {
                    before.text.pop();
                    before.text.push_str(text);
                    before.raw.push_str(raw);
                    continue;
                }
                if let Some(rest) = text.strip_prefix([' ', '\t']).filter(|_| !goes_on) {
                    before.text.push_str(rest);
                    before.raw.push_str(raw);
                    continue;
                }
            }
            lines.push(Line {
                raw: raw.to_owned(),
                text: text.to_owned(),
                is_encoded: None,
            });
        }
        let is_card = lines.iter().any(|line| boundary(&line.text) == Some(true));
        is_card.then_some(Self { lines })
    }

    /// Whether it is one card with nothing around it.
    pub(crate) fn is_whole(&self) -> bool {
        let lines = self.lines.iter().map(|line| line.text.as_str());
        let lines: Vec<&str> = lines.filter(|text| !text.is_empty()).collect();
        let is = |line: Option<&&str>, begins| line.is_some_and(|l| boundary(l) == Some(begins));
        let boundaries = lines.iter().filter(|line| {
            let line = Property::read(line);
            ["BEGIN", "END"].contains(&line.name.as_str())
        });
        is(lines.first(), true) && is(lines.last(), false) && boundaries.count() == 2
    }

    pub(crate) fn write(&self) -> String {
        self.lines.iter().map(|line| line.raw.as_str()).collect()
    }

    /// With the places of their lines.
    pub(crate) fn properties(&self) -> impl Iterator<Item = (usize, Property<'_>)> {
        let lines = self.lines.iter().enumerate();
        let lines = lines.filter(|(_, line)| !line.text.is_empty());
        lines.map(|(at, line)| (at, Property::read(&line.text)))
    }

    /// The last of two equal properties counts.
    pub(crate) fn last(&self, name: &str) -> Option<(usize, Property<'_>)> {
        self.properties()
            .filter(|(_, property)| property.name == name)
            .last()
    }

    pub(crate) fn is_version_4(&self) -> bool {
        let version = self.last("VERSION");
        version.is_some_and(|(_, version)| version.value.trim() == "4.0")
    }

    /// The labels of phone numbers and addresses, by their groups.
    pub(crate) fn labels(&self) -> BTreeMap<String, String> {
        let labels = self.properties().map(|(_, property)| property);
        let labels = labels.filter(|one| one.name == LABEL && !one.group.is_empty());
        let labels = labels.map(|one| (plain(&one.text()), one.group));
        labels.map(|(label, group)| (group, label)).collect()
    }

    /// What kind of number or address it is.
    pub(crate) fn kind(property: &Property, labels: &BTreeMap<String, String>) -> String {
        let label = labels.get(&property.group);
        if let Some(label) = label.filter(|label| !label.is_empty()) {
            return label.clone();
        }
        let kinds = property.parameter("TYPE");
        let kinds = kinds.as_deref().unwrap_or("other").split(',');
        let kinds: Vec<String> = kinds
            .map(|kind| {
                // An exporter marks a kind of its own with one `X-`.
                let own = kind
                    .get(..2)
                    .filter(|start| start.eq_ignore_ascii_case("x-"));
                match own.map(|_| &kind[2..]) {
                    None | Some("") => kind.to_lowercase(),
                    Some(own) if own.eq_ignore_ascii_case("callback") => own.to_lowercase(),
                    Some(own) => own.to_owned(),
                }
            })
            .collect();
        kinds.join(",")
    }

    fn replace(&mut self, at: usize, text: String) {
        self.lines[at] = Line::new(text);
    }

    fn remove_line(&mut self, at: usize) {
        self.lines[at] = Line {
            raw: String::new(),
            text: String::new(),
            is_encoded: None,
        };
    }

    pub(crate) fn remove(&mut self, name: &str) {
        let found: Vec<usize> = self
            .properties()
            .filter(|(_, property)| property.name == name)
            .map(|(at, _)| at)
            .collect();
        for at in found {
            self.remove_line(at);
        }
    }

    /// Behind the last one of its name, or at the end. Gives back the place.
    fn add_line(&mut self, line: String) -> usize {
        let name = Property::read(&line).name;
        let at = match self.last(&name) {
            Some((at, _)) => at + 1,
            None => {
                let mut lines = self.lines.iter();
                let end = lines.rposition(|line| boundary(&line.text) == Some(false));
                end.unwrap_or(self.lines.len())
            }
        };
        self.lines.insert(at, Line::new(line));
        at
    }

    fn add_label(&mut self, at: usize, group: &str, kind: &str) {
        let label = format!("{group}.X-ABLabel:{}", escape(kind));
        self.lines.insert(at + 1, Line::new(label));
    }

    /// `value` is already in the form it is written in.
    pub(crate) fn add(&mut self, header: &str, value: &str) {
        self.add_line(format!("{header}:{value}"));
    }

    /// One line in the place of all of this name.
    pub(crate) fn set(&mut self, name: &str, line: String) {
        let first = self
            .properties()
            .find(|(_, property)| property.name == name);
        match first.map(|(at, _)| at) {
            Some(at) => {
                self.remove(name);
                self.replace(at, line);
            }
            None => {
                self.add_line(line);
            }
        }
    }

    /// An empty text is no property. A new one keeps the parameters, such as the language.
    pub(crate) fn set_text(&mut self, name: &str, text: &str) {
        if text.is_empty() {
            self.remove(name);
        } else if let Some(at) = self.last(name).map(|(at, _)| at) {
            self.set_text_at(at, text);
        } else {
            self.add(name, &escape(text));
        }
    }

    pub(crate) fn set_text_at(&mut self, at: usize, text: &str) {
        let header = header(&self.lines[at].text, &["ENCODING", "CHARSET", "VALUE"]);
        self.replace(at, format!("{header}:{}", escape(text)));
    }

    /// Replace the variable-length department list while keeping the group and language.
    pub(crate) fn set_organization(&mut self, company: &str, departments: &[String]) {
        let mut parts = vec![escape(company)];
        parts.extend(departments.iter().map(|name| escape(name)));
        let value = parts.join(";");
        if let Some(at) = self.last("ORG").map(|(at, _)| at) {
            let header = header(&self.lines[at].text, &["ENCODING", "CHARSET"]);
            self.replace(at, format!("{header}:{value}"));
        } else {
            self.add("ORG", &value);
        }
    }

    /// Changes some parts of a name or an address. The others stay as they are written.
    pub(crate) fn set_components(&mut self, at: usize, changed: &[(usize, &str)]) {
        let line = &self.lines[at].text;
        let property = Property::read(line);
        let parts = split_unescaped(property.value, ';').into_iter();
        let is_encoded = property.encoding().is_some();
        let mut parts: Vec<String> = parts
            .map(|part| {
                if !is_encoded {
                    return part.to_owned();
                }
                let texts = split_unescaped(part, ',').into_iter();
                let texts = texts.map(|text| match property.decoded(text) {
                    Some(text) => escape(&text),
                    None => text.to_owned(),
                });
                texts.collect::<Vec<_>>().join(",")
            })
            .collect();
        for (place, text) in changed {
            if parts.len() <= *place {
                // A single backslash at the end would take in what follows.
                if let Some(last) = parts.last_mut() {
                    if (last.len() - last.trim_end_matches('\\').len()) % 2 == 1 {
                        last.push('\\');
                    }
                }
                parts.resize(place + 1, String::new());
            }
            parts[*place] = escape(text);
        }
        let dropped: &[&str] = if is_encoded {
            &["ENCODING", "CHARSET"]
        } else {
            &[]
        };
        let header = header(line, dropped);
        self.replace(at, format!("{header}:{}", parts.join(";")));
    }

    /// Adds a number or an address of this kind.
    pub(crate) fn add_labeled(&mut self, name: &str, kind: &str, value: &str) {
        match type_of(kind) {
            Some(kind) => self.add(&format!("{name};TYPE={kind}"), value),
            None => {
                let group = self.new_group();
                let at = self.add_line(format!("{group}.{name}:{value}"));
                self.add_label(at, &group, kind);
            }
        }
    }

    pub(crate) fn remove_labeled(&mut self, at: usize) {
        let group = Property::read(&self.lines[at].text).group;
        self.remove_line(at);
        self.drop_label(&group);
    }

    /// The lines behind `at` can move.
    pub(crate) fn set_kind(&mut self, at: usize, kind: &str) {
        let line = self.lines[at].text.clone();
        let (written, _, value) = split(&line);
        let (group, name) = written.rsplit_once('.').unwrap_or(("", written));
        let bare = header(&line, &["TYPE"]);
        let parameters = &bare[written.len()..];
        // Without the line itself, to see whether another one needs the group and its label.
        self.remove_line(at);
        let is_shared = self.drop_label(&group.to_uppercase());
        let group = if is_shared { "" } else { group };
        let prefix = |group: &str| match group {
            "" => String::new(),
            group => format!("{group}."),
        };
        match type_of(kind) {
            Some(kind) => {
                let group = prefix(group);
                self.replace(at, format!("{group}{name}{parameters};TYPE={kind}:{value}"));
            }
            None => {
                let group = match group {
                    "" => self.new_group(),
                    group => group.to_owned(),
                };
                self.replace(at, format!("{group}.{name}{parameters}:{value}"));
                self.add_label(at, &group, kind);
            }
        }
    }

    /// Removes the label of a group unless another property still uses it.
    fn drop_label(&mut self, group: &str) -> bool {
        let is_needed = !group.is_empty()
            && self
                .properties()
                .any(|(_, one)| one.group == group && !matches!(one.name.as_str(), LABEL | "X-ABADR"));
        if !is_needed && !group.is_empty() {
            let labels = self.properties();
            let labels = labels.filter(|(_, one)| one.name == LABEL && one.group == group);
            let labels: Vec<usize> = labels.map(|(at, _)| at).collect();
            for at in labels {
                self.remove_line(at);
            }
        }
        is_needed
    }

    fn new_group(&self) -> String {
        let used: Vec<String> = self.properties().map(|(_, one)| one.group).collect();
        let mut names = (1..).map(|number| format!("item{number}"));
        names
            .find(|name| !used.contains(&name.to_uppercase()))
            .expect("there are more numbers than lines")
    }
}

/// Apple writes its own labels as `_$!<Home>!$_`.
fn plain(label: &str) -> String {
    let inner = label.strip_prefix("_$!<");
    let Some(inner) = inner.and_then(|inner| inner.strip_suffix(">!$_")) else {
        return label.to_owned();
    };
    let lower = inner.to_ascii_lowercase();
    let known = ["home", "work", "other", "mobile", "main", "pager", "fax"];
    if known.contains(&lower.as_str()) {
        lower
    } else {
        inner.to_owned()
    }
}

/// The TYPE for a kind. `None` for one that only a label can hold.
fn type_of(kind: &str) -> Option<&str> {
    let is_type = |part: &str| {
        let is_plain = |c: char| c.is_ascii_lowercase() || c.is_ascii_digit() || c == '-';
        // This would be read as a mark.
        !part.is_empty() && part.chars().all(is_plain) && !part.starts_with("x-")
    };
    match kind {
        "callback" => Some("X-CALLBACK"),
        kind => kind.split(',').all(is_type).then_some(kind),
    }
}

/// The name of a line and its parameters without some of them.
fn header(line: &str, dropped: &[&str]) -> String {
    let (name, parts, _) = split(line);
    let mut header = name.to_owned();
    for part in parts {
        let name = part.split_once('=').map_or("TYPE", |(name, _)| name);
        if !dropped.iter().any(|one| one.eq_ignore_ascii_case(name)) {
            header.push(';');
            header.push_str(part);
        }
    }
    header
}
