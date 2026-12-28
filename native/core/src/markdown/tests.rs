use super::{note_blocks, NotePart};
use serde_json::{json, Value};

fn description(parts: &[NotePart]) -> Value {
    use NotePart::*;
    let mut blocks: Vec<String> = vec![];
    let mut inline = vec![];
    let mut links = vec![];
    let mut tasks = vec![];
    let mut images = vec![];
    let mut text = String::new();
    let mut depth = 0;
    let mut breaks = 0;
    for (i, part) in parts.iter().enumerate() {
        let contents = || {
            let mut nested = 0;
            let mut s = String::new();
            for next in &parts[i + 1..] {
                match next {
                    End if nested == 0 => break,
                    End => nested -= 1,
                    Text { value } | Code { value } => s.push_str(value),
                    Strong | Emphasis | Strike | Link { .. } => nested += 1,
                    _ => {}
                }
            }
            s
        };
        match part {
            End => {
                depth -= 1;
                continue;
            }
            Text { value } => text.push_str(value),
            Code { value } => {
                inline.push(json!({"kind":"code","text":value}));
                text.push_str(value);
            }
            Image { alt } => images.push(alt),
            HardBreak => breaks += 1,
            Rule => blocks.push("rule".into()),
            Checkbox { checked } => {
                tasks.push(if *checked { "checked" } else { "unchecked" });
                if let Some(last) = blocks.last_mut() {
                    if last == "list:bullet" {
                        *last = "list:task".into();
                    }
                }
            }
            _ => {
                if depth == 0 {
                    blocks.push(match part {
                        Paragraph => "paragraph".into(),
                        Heading { level } => format!("heading:{level}"),
                        CodeBlock => "code".into(),
                        HtmlBlock => "html".into(),
                        Quote => "quote".into(),
                        List { start: None } => "list:bullet".into(),
                        List { .. } => "list:ordered".into(),
                        Table { alignment } => {
                            let rows = parts[i..].iter().filter(|p| matches!(p, Row)).count() + 1;
                            format!("table:{rows}x{}", alignment.len())
                        }
                        _ => panic!("unexpected top level {part:?}"),
                    });
                }
                depth += 1;
                match part {
                    Strong | Emphasis | Strike => {
                        let kind = match part {
                            Strong => "strong",
                            Strike => "del",
                            _ => "em",
                        };
                        inline.push(json!({"kind":kind,"text":contents()}));
                    }
                    Link { target: Some(href) } => {
                        links.push(json!({"href":href,"text":contents()}));
                    }
                    _ => {}
                }
                continue;
            }
        }
    }
    assert_eq!(depth, 0);
    json!({"blocks":blocks,"inline":inline,"links":links,"images":images,
        "tasks":tasks,"text":text,"hardBreaks":breaks})
}

#[test]
fn shared_profile() {
    // Strings crossing the native boundary have already replaced unpaired surrogates.
    let data = include_str!("../../../../contracts/notes-markdown/v1-vectors.json")
        .replace("\\ud800", "�")
        .replace("\\udc00", "�");
    let vectors: Value = serde_json::from_str(&data).unwrap();
    assert_eq!(vectors["contract"], "silentsuite.notes.markdown");
    assert_eq!(vectors["version"], 1);
    let cases = vectors["cases"].as_array().unwrap();
    assert_eq!(cases.len(), 73);
    for case in cases {
        let id = &case["id"];
        let expected = &case["expect"];
        let body = case["markdown"].as_str().unwrap();
        let actual = match note_blocks(body.into()) {
            Some(parts) => description(&parts),
            None => {
                assert!(expected["blocks"].is_null(), "{id}");
                json!({"text":body,"links":[],"images":[]})
            }
        };
        for (key, value) in expected.as_object().unwrap() {
            match key.as_str() {
                "text" | "textAbsent" | "absent" => {
                    for needle in value.as_array().unwrap() {
                        let needle = needle.as_str().unwrap();
                        if key == "absent" {
                            for link in actual["links"].as_array().unwrap() {
                                assert!(!link["href"].as_str().unwrap().contains(needle), "{id}");
                            }
                        } else {
                            let found = actual["text"].as_str().unwrap().contains(needle);
                            assert_eq!(found, key == "text", "{id}: {needle:?}");
                        }
                    }
                }
                _ => assert_eq!(&actual[key], value, "{id}: {key}"),
            }
        }
    }
}

#[test]
fn table_budget_includes_padding() {
    let head = format!("{}\n{}\n", "|a".repeat(100), "|---".repeat(100));
    let table = head + &"|b|\n".repeat(99);
    assert!(note_blocks(table.clone()).is_some());
    assert!(note_blocks(table + "|b|").is_none());
}

#[test]
fn preview_keeps_text_after_carriage_returns() {
    let source = "\u{feff}# Title\r\n\r    code\r\rAfter";
    let parts = note_blocks(source.into()).unwrap();
    assert!(matches!(parts[0], NotePart::Heading { level: 1 }));
    let expected = note_blocks("# Title\n\n    code\n\nAfter".into()).unwrap();
    assert_eq!(description(&parts), description(&expected));
    assert!(description(&parts)["text"]
        .as_str()
        .unwrap()
        .contains("After"));
}

#[test]
fn one_megabyte_body() {
    let mut section = "# Title\n\n- [x] **Done**\n- [ ] [Next](https://example.org)\n\n".to_owned();
    section.push_str(&"Paragraph with a summary and action items. ".repeat(32));
    section.push_str("\n\n");
    let mut body = section.repeat(1024 * 1024 / section.len());
    body.push_str(&"a".repeat(1024 * 1024 - body.len()));
    let start = std::time::Instant::now();
    assert!(note_blocks(body).is_some());
    eprintln!("1 MiB note preview: {:?}", start.elapsed());
}
