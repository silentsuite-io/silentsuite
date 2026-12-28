//! Same key, palette and text contrast as use-label-color-store.ts.
pub(crate) mod index;
use crate::LabelStyle;

const PALETTE: [&str; 8] = [
    "#10b981", "#3b82f6", "#f59e0b", "#ef4444", "#8b5cf6", "#ec4899", "#06b6d4", "#f97316",
];

fn trim(text: &str) -> &str {
    // JavaScript trim includes the byte-order mark and excludes NEXT LINE.
    text.trim_matches(|c: char| c == '\u{feff}' || (c != '\u{85}' && c.is_whitespace()))
}

#[uniffi::export]
pub fn label_style(label: String, custom: Option<String>) -> LabelStyle {
    let key = trim(&label).to_lowercase();
    let stored = custom.as_deref().map(trim).filter(|text| {
        !key.is_empty()
            && text.len() == 7
            && text.starts_with('#')
            && text[1..].bytes().all(|b| b.is_ascii_hexdigit())
    });
    let background = stored.unwrap_or_else(|| {
        // charCodeAt visits UTF-16 code units, including both halves of an emoji.
        let hash = key.encode_utf16().fold(0_i32, |hash, unit| {
            hash.wrapping_mul(31).wrapping_add(i32::from(unit))
        });
        PALETTE[hash.unsigned_abs() as usize % PALETTE.len()]
    });
    let rgb = u32::from_str_radix(&background[1..], 16).expect("six hex digits");
    let r = f64::from(rgb >> 16);
    let g = f64::from((rgb >> 8) & 255);
    let b = f64::from(rgb & 255);
    let light = (0.299 * r + 0.587 * g + 0.114 * b) / 255.0 > 0.62;
    LabelStyle {
        key,
        background: background.to_ascii_lowercase(),
        foreground: if light { "#0f172a" } else { "#ffffff" }.to_owned(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[derive(serde::Deserialize)]
    struct Example {
        label: String,
        custom: Option<String>,
        key: String,
        background: String,
        foreground: String,
    }

    #[test]
    fn label_styles_match_the_web_store() {
        let data = include_str!("../../../packages/core/fixtures/desktop-labels.json");
        let examples: Vec<Example> = serde_json::from_str(data).unwrap();
        for example in examples {
            let style = label_style(example.label, example.custom);
            assert_eq!(style.key, example.key);
            assert_eq!(style.background, example.background);
            assert_eq!(style.foreground, example.foreground);
        }
    }
}
