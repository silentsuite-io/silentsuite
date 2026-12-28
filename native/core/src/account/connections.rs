//! Settings reads the server's view. The app never contacts a provider here.

use super::*;
use crate::transport::{Method, CALENDAR_LIMIT};

impl RealAccount {
    pub(crate) fn calendar_connections(&mut self) -> Result<Option<CalendarConnections>> {
        let open = self.opened()?;
        if open.due.is_none() {
            return Err(CoreError::SessionEnded);
        }
        if open.is_locked() || open.access == AccountAccess::Unconfirmed {
            return Err(CoreError::AccessUnconfirmed);
        }
        let server = open.kept.signed_in.borrow().server.clone();
        if server.url.scheme() != "https" || server.url.path() != "/" {
            return Ok(None);
        }
        let reply = open
            .session
            .ask_json(Method::Post, "hosted-caldav/sources", b"{}");
        if open.session.has_ended() {
            return Err(self.report(&Failure::SessionEnded));
        }
        let status = reply.ok().filter(|answer| answer.status == 200);
        let Some(answer) = status else {
            // Own servers offer this optional feature only after a successful probe.
            if !server.hosted {
                return Ok(None);
            }
            return Err(CoreError::ServerUnreachable {
                detail: "could not load connected calendars".into(),
            });
        };
        let sources = parse(&answer.body);
        if server.hosted && sources.is_none() {
            return Err(internal("could not read connected calendars"));
        }
        Ok(sources)
    }
}

fn identifier(id: &str) -> bool {
    id.len() == 36
        && id.bytes().enumerate().all(|(index, byte)| match index {
            8 | 13 | 18 | 23 => byte == b'-',
            _ => matches!(byte, b'0'..=b'9' | b'a'..=b'f'),
        })
}

fn rights(values: &[String]) -> bool {
    values.len() <= 4
        && values.iter().all(|value| {
            matches!(value.as_str(), "read" | "create" | "update" | "delete")
        })
}

fn parse(body: &[u8]) -> Option<CalendarConnections> {
    if body.len() as u64 > CALENDAR_LIMIT {
        return None;
    }
    let result: CalendarConnections = serde_json::from_slice(body).ok()?;
    if result.sources.len() > 8 {
        return None;
    }
    let mut ids = HashSet::new();
    for source in &result.sources {
        let dates = [&source.valid_until, &source.last_success, &source.next_poll];
        if !identifier(&source.source_id)
            || !ids.insert(&source.source_id)
            || !(1..(1 << 53)).contains(&source.epoch)
            || source.revision >= 1 << 53
            || source.state.len() > 24
            || !rights(&source.capabilities)
            || !rights(&source.rights)
            || source
                .label
                .as_ref()
                .is_some_and(|s| s.encode_utf16().count() > 256)
            || dates
                .into_iter()
                .flatten()
                .any(|s| s.parse::<jiff::Timestamp>().is_err())
            || source.progress.as_ref().is_some_and(|p| p.done > p.total)
            || source
                .overflow
                .as_ref()
                .and_then(|o| o.file_label.as_ref())
                .is_some_and(|s| s.encode_utf16().count() > 64)
        {
            return None;
        }
    }
    Some(result)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn lists_are_bounded_and_have_distinct_ids_and_known_rights() {
        let source = json!({
            "sourceId": "f31f2932-7f10-454e-baee-4cc7f7a16b74",
            "epoch": 1, "revision": 0, "state": "initializing",
            "validUntil": null, "lastSuccess": null, "nextPoll": null,
            "stale": false, "pending": 0, "atCapacity": false,
            "label": "Personal", "capabilities": ["read"], "rights": [],
            "progress": {"done": 3, "total": 7}
        });
        let read = |rows| {
            let input = json!({"enabled": true, "sources": rows});
            parse(&serde_json::to_vec(&input).unwrap())
        };
        let status = read(vec![source.clone()]).unwrap();
        assert_eq!(status.sources[0].progress.as_ref().unwrap().done, 3);
        assert!(read(vec![source.clone(), source.clone()]).is_none());
        for (field, invalid) in [
            ("epoch", json!(0)),
            ("sourceId", json!("unknown")),
            ("rights", json!(["all"])),
            ("label", json!("x".repeat(257))),
            ("lastSuccess", json!("today")),
            ("progress", json!({"done": 8, "total": 7})),
        ] {
            let mut row = source.clone();
            row[field] = invalid;
            assert!(read(vec![row]).is_none());
        }
    }
}
