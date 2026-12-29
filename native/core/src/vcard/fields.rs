//! Editable contact properties shared with the web client. Match legacy names on
//! read and retain the original property name on edit.
use super::*;
use crate::contact::rows::Row;
use crate::days::invalid;
use crate::types::ContactField;
use crate::Result;

const FIELDS: &[(&str, &str)] = &[
    ("nickname", "NICKNAME"),
    ("phoneticGiven", "X-PHONETIC-FIRST-NAME"),
    ("phoneticMiddle", "X-PHONETIC-MIDDLE-NAME"),
    ("phoneticFamily", "X-PHONETIC-LAST-NAME"),
    ("role", "ROLE"),
    ("website", "URL"),
    ("social", "SOCIALPROFILE"),
    ("im", "IMPP"),
    ("anniversary", "ANNIVERSARY"),
    ("gender", "GENDER"),
    ("relationship", "RELATED"),
    ("language", "LANG"),
    ("timezone", "TZ"),
    ("coordinates", "GEO"),
    ("date", "X-ABDATE"),
    ("calendar", "CALURI"),
    ("availability", "FBURL"),
    ("calendarAddress", "CALADRURI"),
    ("kind", "KIND"),
    ("member", "MEMBER"),
    ("pronouns", "PRONOUNS"),
    ("expertise", "EXPERTISE"),
    ("hobby", "HOBBY"),
    ("interest", "INTEREST"),
    ("birthplace", "BIRTHPLACE"),
    ("deathplace", "DEATHPLACE"),
    ("deathdate", "DEATHDATE"),
    ("directory", "ORG-DIRECTORY"),
    ("mailer", "MAILER"),
    ("sortName", "SORT-STRING"),
    ("agent", "AGENT"),
    ("deliveryLabel", "LABEL"),
];

fn field(name: &str) -> Option<&'static str> {
    match name {
        "X-ANNIVERSARY" | "X-EVOLUTION-ANNIVERSARY" => Some("anniversary"),
        "X-GENDER" | "X-WAB-GENDER" => Some("gender"),
        "X-AIM" | "X-JABBER" | "X-SKYPE" | "X-SKYPE-USERNAME" | "X-MSN" | "X-YAHOO" | "X-ICQ"
        | "X-SIP" | "X-GOOGLE-TALK" | "X-GADUGADU" | "X-GROUPWISE" => Some("im"),
        "X-NICKNAME" => Some("nickname"),
        "X-YOMI-LASTNAME" => Some("phoneticFamily"),
        "X-YOMI-FIRSTNAME" => Some("phoneticGiven"),
        "X-SPOUSE" | "X-ABRELATEDNAMES" | "X-MANAGER" | "X-ASSISTANT" | "X-EVOLUTION-SPOUSE" => {
            Some("relationship")
        }
        "X-SOCIALPROFILE" => Some("social"),
        _ => FIELDS.iter().find(|(_, key)| *key == name).map(|p| p.0),
    }
}

fn text(key: &str, prop: &Property) -> bool {
    if prop.parameter("VALUE").is_some() {
        return prop.has_value_type("text");
    }
    !matches!(
        key,
        "website"
            | "social"
            | "im"
            | "calendar"
            | "availability"
            | "calendarAddress"
            | "directory"
            | "member"
            | "gender"
            | "coordinates"
    )
}

fn absolute(value: &str) -> bool {
    let Some((scheme, _)) = value.split_once(':') else {
        return false;
    };
    scheme.starts_with(|c: char| c.is_ascii_alphabetic())
        && scheme
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || "+.-".contains(c))
}

fn parameter(label: &str) -> String {
    let label = label.replace('^', "^^").replace('"', "^'");
    if label.contains([';', ':', ',']) {
        format!("\"{label}\"")
    } else {
        label
    }
}

fn service(value: &str) -> String {
    let mut chars = value.chars().peekable();
    let mut result = String::new();
    while let Some(c) = chars.next() {
        if c == '^' {
            let decoded = match chars.peek() {
                Some('^') => Some('^'),
                Some('\'') => Some('"'),
                Some('n' | 'N') => Some('\n'),
                _ => None,
            };
            if let Some(decoded) = decoded {
                result.push(decoded);
                chars.next();
                continue;
            }
        }
        result.push(c);
    }
    result
}

impl Card {
    pub(crate) fn fields(&self) -> Vec<(usize, ContactField)> {
        let mut labels = None;
        let mut rows = Vec::new();
        for (at, prop) in self.properties() {
            let Some(key) = field(&prop.name) else {
                continue;
            };
            // Leave undecodable values in their original form, outside the editor.
            if !prop.is_readable() || prop.value.trim().is_empty() {
                continue;
            }
            let value = if prop.name == "NICKNAME" {
                prop.texts()
                    .iter()
                    .map(|s| s.replace('\\', "\\\\").replace(',', "\\,"))
                    .collect::<Vec<_>>()
                    .join(",")
            } else if text(key, &prop) || prop.encoding().is_some() {
                prop.text()
            } else {
                prop.value.to_owned()
            };
            if value.trim().is_empty() {
                continue;
            }
            let kind = labels
                .get_or_insert_with(|| self.labels())
                .get(&prop.group)
                .filter(|s| !s.is_empty())
                .cloned()
                .or_else(|| prop.parameter("SERVICE-TYPE").map(|s| service(&s)))
                .or_else(|| prop.parameter("TYPE"))
                .unwrap_or_else(|| {
                    if prop.name == "X-SPOUSE" {
                        "spouse".into()
                    } else {
                        String::new()
                    }
                });
            rows.push((
                at,
                ContactField {
                    stored_row: None,
                    field: key.to_owned(),
                    value,
                    kind,
                },
            ));
        }
        rows
    }

    pub(crate) fn set_fields(&mut self, typed: &[ContactField]) -> Result<()> {
        let stored = self.fields();
        // New fields belong at the end in draft order, even when another line
        // has the same name. Queued edits refer to these positions.
        let first = typed.partition_point(|row| row.stored_row.is_some());
        let mut left = typed[..first].iter().rev().peekable();
        for (index, (at, old)) in stored.iter().enumerate().rev() {
            if left.peek().and_then(|row| row.place()) != Some(index) {
                self.remove_labeled(*at);
                continue;
            }
            let row = left.next().expect("checked above");
            row.write_value(old, self, *at);
            if row.kind != old.kind {
                self.field_label(*at, &row.kind);
            }
        }
        if left.next().is_some() {
            return Err(invalid("unknown contact property"));
        }
        for row in &typed[first..] {
            let name = row.name()?;
            let at = self
                .lines
                .iter()
                .rposition(|l| boundary(&l.text) == Some(false))
                .ok_or_else(|| invalid("missing end of contact"))?;
            let header = if name == "RELATED" {
                "RELATED;VALUE=text"
            } else {
                name
            };
            self.lines.insert(at, Line::new(format!("{header}:")));
            row.replace_value(self, at);
            if !row.kind.is_empty() {
                self.field_label(at, &row.kind);
            }
        }
        Ok(())
    }

    fn field_label(&mut self, at: usize, label: &str) {
        let line = self.lines[at].text.clone();
        let prop = Property::read(&line);
        let grouped = !prop.group.is_empty()
            && self
                .properties()
                .any(|(_, one)| one.group == prop.group && one.name == LABEL);
        if grouped || prop.name == "X-ABDATE" || label.chars().any(char::is_control) {
            let (prefix, _, _) = split(&line);
            let start = prefix.rfind('.').map_or(0, |i| i + 1);
            let group = self.new_group();
            self.replace(at, format!("{group}.{}", &line[start..]));
            self.drop_label(&prop.group);
            if !label.is_empty() {
                self.add_label(at, &group, label);
            }
            return;
        }
        let key = if prop.name == "SOCIALPROFILE" || prop.parameter("SERVICE-TYPE").is_some() {
            "SERVICE-TYPE"
        } else {
            "TYPE"
        };
        let mut prefix = header(&line, &[key]);
        if !label.is_empty() {
            prefix.push_str(&format!(";{key}={}", parameter(label)));
        }
        self.replace(at, format!("{prefix}:{}", prop.value));
    }
}

impl ContactField {
    fn name(&self) -> Result<&'static str> {
        FIELDS
            .iter()
            .find(|p| p.0 == self.field)
            .map(|p| p.1)
            .ok_or_else(|| invalid("unknown contact field"))
    }

    fn replace_value(&self, card: &mut Card, at: usize) {
        let line = &card.lines[at].text;
        let prop = Property::read(line);
        let mut prefix = header(line, &["ENCODING", "CHARSET"]);
        let mut is_text = text(&self.field, &prop);
        if prop.name == "SOCIALPROFILE" {
            is_text = !absolute(&self.value);
            if is_text || prop.has_value_type("text") {
                prefix = header(line, &["ENCODING", "CHARSET", "VALUE"]);
                prefix.push_str(if is_text { ";VALUE=text" } else { ";VALUE=uri" });
            }
        }
        // A kept row may have come from an explicitly text-valued URI property.
        // When rebuilding it from a deleted card, never write raw line breaks.
        if !is_text && self.value.contains(['\r', '\n']) {
            prefix = header(line, &["ENCODING", "CHARSET", "VALUE"]);
            prefix.push_str(";VALUE=text");
            is_text = true;
        }
        let value = if prop.name == "NICKNAME" {
            split_unescaped(&self.value, ',')
                .into_iter()
                .map(|part| escape(&part.replace("\\,", ",").replace("\\\\", "\\")))
                .collect::<Vec<_>>()
                .join(",")
        } else if prop.name == "GENDER"
            && !matches!(
                self.value.split(';').next(),
                Some("" | "M" | "F" | "O" | "N" | "U" | "m" | "f" | "o" | "n" | "u")
            )
        {
            format!(";{}", self.new_value())
        } else if is_text {
            self.new_value()
        } else {
            self.value.clone()
        };
        card.replace(at, format!("{prefix}:{value}"));
    }
}

impl Row for ContactField {
    fn stored_row(&self) -> Option<i32> {
        self.stored_row
    }
    fn stored_row_mut(&mut self) -> &mut Option<i32> {
        &mut self.stored_row
    }
    fn kind(&self) -> &str {
        &self.kind
    }
    fn is_empty(&self) -> bool {
        self.value.trim().is_empty()
    }
    fn new_value(&self) -> String {
        escape(&self.value)
    }
    fn write_value(&self, old: &Self, card: &mut Card, at: usize) {
        if self.value != old.value {
            self.replace_value(card, at);
        }
    }
}

pub(crate) fn check(
    rows: &mut Vec<ContactField>,
    before: &[ContactField],
    kept: &[ContactField],
) -> Result<()> {
    rows.retain(|row| !row.is_empty());
    rows.sort_by_key(|row| row.place().unwrap_or(usize::MAX));
    let mut last = None;
    for row in rows {
        row.name()?;
        let old = if let Some(index) = row.place() {
            let old = before
                .get(index)
                .ok_or_else(|| invalid("unknown stored property"))?;
            if last == Some(index) || old.field != row.field {
                return Err(invalid("contact property changed identity"));
            }
            last = Some(index);
            Some(old)
        } else {
            None
        };
        let mut known = old.into_iter().chain(kept).filter(|o| o.field == row.field);
        if row.value.contains('\0')
            || row.kind.contains('\0')
            || (row.value.contains(['\r', '\n']) && !known.clone().any(|o| o.value == row.value))
            || (row.kind.chars().any(char::is_control) && !known.any(|o| o.kind == row.kind))
        {
            return Err(invalid("use a single line for this field"));
        }
    }
    Ok(())
}

fn internal(name: &str) -> bool {
    name.starts_with("X-SILENTSUITE-")
        || name.starts_with("X-EVOLUTION-DEST-")
        || matches!(
            name,
            "X-EVOLUTION-FILE-AS"
                | "X-EVOLUTION-LIST"
                | "X-EVOLUTION-LIST-NAME"
                | "X-EVOLUTION-LIST-SHOW-ADDRESSES"
                | "X-EVOLUTION-BOOK-UID"
                | "X-MOZILLA-HTML"
                | "X-ABUID"
                | "X-ABADR"
                | "X-ABSHOWAS"
                | "X-IMAGEHASH"
                | "X-IMAGETYPE"
                | "X-SHARED-PHOTO-DISPLAY-PREF"
        )
}

pub(crate) fn other(content: &str) -> Vec<crate::types::OtherContactField> {
    let Some(card) = Card::read(content) else {
        return Vec::new();
    };
    let mut fields = Vec::new();
    for (at, prop) in card.properties() {
        let name = prop.name.as_str();
        if matches!(
            name,
            "BEGIN"
                | "END"
                | "VERSION"
                | "UID"
                | "FN"
                | "N"
                | "TEL"
                | "EMAIL"
                | "ADR"
                | "ORG"
                | "TITLE"
                | "CATEGORIES"
                | "NOTE"
                | "BDAY"
                | "PHOTO"
                | "REV"
                | "PRODID"
                | LABEL
        ) || internal(name)
            || (field(name).is_some() && prop.is_readable())
        {
            continue;
        }
        let line = &card.lines[at].text;
        if line.len() > 1_000_000
            || outside_quotes(line, ':').next().is_none()
            || !name.chars().all(|c| c.is_ascii_alphanumeric() || c == '-')
        {
            continue;
        }
        let value = if prop.encoding().is_none()
            && prop
                .parameter("VALUE")
                .is_none_or(|v| v.eq_ignore_ascii_case("text"))
        {
            prop.text()
        } else {
            prop.value.to_owned()
        };
        fields.push(crate::types::OtherContactField {
            name: prop.name,
            value,
        });
    }
    fields
}
