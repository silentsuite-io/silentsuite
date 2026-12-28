//! Native preview of the shared Notes Markdown profile. A flat stream keeps
//! rendering iterative and never hands HTML or an image address to a web view.
use pulldown_cmark::{Alignment, Event, LinkType, Options, Parser, Tag, TagEnd};

#[derive(Debug, uniffi::Enum)]
pub enum NotePart {
    Paragraph,
    Heading {
        level: u8,
    },
    Quote,
    CodeBlock,
    HtmlBlock,
    List {
        start: Option<u64>,
    },
    Item,
    Table {
        alignment: Vec<NoteAlignment>,
    },
    HeaderRow,
    Row,
    Cell,
    Strong,
    Emphasis,
    Strike,
    Link {
        target: Option<String>,
    },
    /// Closes one of the containers above.
    End,
    Text {
        value: String,
    },
    Code {
        value: String,
    },
    Image {
        alt: String,
    },
    Checkbox {
        checked: bool,
    },
    Rule,
    HardBreak,
}

#[derive(Debug, uniffi::Enum)]
pub enum NoteAlignment {
    Left,
    Center,
    Right,
}

fn link(kind: LinkType, dest: &str) -> Option<String> {
    let target = if kind == LinkType::Email {
        format!("mailto:{dest}")
    } else {
        dest.to_owned()
    };
    let allowed = ["https://", "http://", "mailto:"].iter().any(|prefix| {
        target
            .get(..prefix.len())
            .is_some_and(|s| s.eq_ignore_ascii_case(prefix))
    });
    (allowed && target.len() <= 8192 && !target.chars().any(char::is_control)).then_some(target)
}

fn container(tag: Tag<'_>) -> Option<NotePart> {
    use NotePart::*;
    Some(match tag {
        Tag::Paragraph => Paragraph,
        Tag::Heading { level, .. } => Heading { level: level as u8 },
        Tag::BlockQuote(_) => Quote,
        Tag::CodeBlock(_) => CodeBlock,
        Tag::HtmlBlock => HtmlBlock,
        Tag::List(start) => List { start },
        Tag::Item => Item,
        Tag::Table(columns) => Table {
            alignment: columns
                .into_iter()
                .map(|column| match column {
                    Alignment::Center => NoteAlignment::Center,
                    Alignment::Right => NoteAlignment::Right,
                    _ => NoteAlignment::Left,
                })
                .collect(),
        },
        Tag::TableHead => HeaderRow,
        Tag::TableRow => Row,
        Tag::TableCell => Cell,
        Tag::Emphasis => Emphasis,
        Tag::Strong => Strong,
        Tag::Strikethrough => Strike,
        Tag::Link {
            link_type,
            dest_url,
            ..
        } => Link {
            target: link(link_type, &dest_url),
        },
        _ => return None,
    })
}

// Bound indentation and repeated markers before the parser constructs its tree.
fn too_deep(line: &str) -> bool {
    let mut rest = line.trim_start_matches('\u{feff}').as_bytes();
    let mut columns = 0;
    while let Some(&next) = rest.first() {
        let digits = rest
            .iter()
            .take(9)
            .take_while(|c| c.is_ascii_digit())
            .count();
        let marker = match next {
            b' ' | b'\t' => {
                columns += if next == b' ' { 1 } else { 4 };
                rest = &rest[1..];
                continue;
            }
            b'>' | b'-' | b'*' | b'+' => 1,
            _ if digits > 0 && matches!(rest.get(digits), Some(b'.' | b')')) => digits + 1,
            _ => break,
        };
        let space = matches!(rest.get(marker), Some(b' ' | b'\t'));
        if next != b'>' && !space {
            break;
        }
        columns += 2;
        rest = &rest[marker + usize::from(space)..];
    }
    columns > 201
}

/// Call off the UI thread. None means show the source as plain text.
#[uniffi::export]
pub fn note_blocks(text: String) -> Option<Vec<NotePart>> {
    crate::contained(|| parse(&text)).flatten()
}

fn parse(text: &str) -> Option<Vec<NotePart>> {
    use NotePart::*;
    if text.len() > 1024 * 1024 || text.split(['\r', '\n']).any(too_deep) {
        return None;
    }
    // Normalize only the preview. The editor keeps the exact source, including line endings.
    let text = text.strip_prefix('\u{feff}').unwrap_or(text);
    let text = text.replace('\0', "\u{fffd}");
    let text = if text.contains('\r') {
        text.replace("\r\n", "\n").replace('\r', "\n")
    } else {
        text
    };
    let options =
        Options::ENABLE_TABLES | Options::ENABLE_TASKLISTS | Options::ENABLE_STRIKETHROUGH;
    let mut parts = Vec::new();
    let mut images = 0;
    let mut alt = String::new();
    let mut cells = 0;
    let mut depth = 0;
    let mut bytes = 0;
    for event in Parser::new_ext(&text, options) {
        if parts.len() >= 65536 {
            return None;
        }
        if images > 0 {
            match event {
                Event::Start(Tag::Image { .. }) => images += 1,
                Event::End(TagEnd::Image) => {
                    images -= 1;
                    if images == 0 {
                        parts.push(Image {
                            alt: std::mem::take(&mut alt),
                        });
                    }
                }
                Event::Text(s) | Event::Code(s) | Event::InlineHtml(s) => alt.push_str(&s),
                Event::SoftBreak | Event::HardBreak => alt.push(' '),
                _ => {}
            }
            continue;
        }
        let part = match event {
            Event::Start(Tag::Image { .. }) => {
                images = 1;
                continue;
            }
            Event::Start(tag) => {
                depth += 1;
                if depth > 256 {
                    return None;
                }
                container(tag)?
            }
            Event::End(_) => {
                depth -= 1;
                End
            }
            Event::Text(s) | Event::Html(s) | Event::InlineHtml(s) => Text { value: s.into() },
            Event::Code(s) => Code { value: s.into() },
            Event::SoftBreak => Text { value: " ".into() },
            Event::HardBreak => HardBreak,
            Event::Rule => Rule,
            Event::TaskListMarker(checked) => Checkbox { checked },
            _ => return None,
        };
        match &part {
            Cell => cells += 1,
            Text { value } | Code { value } => bytes += value.len(),
            Link { target: Some(s) } => bytes += s.len(),
            _ => {}
        }
        if cells > 10000 || bytes > 2 * 1024 * 1024 {
            return None;
        }
        parts.push(part);
    }
    (depth == 0 && images == 0).then_some(parts)
}

#[cfg(test)]
mod tests;
