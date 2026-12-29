//! Settings reads the server's view. The app never contacts a provider here.

use super::*;
use crate::transport::{Answer, Method, NoAnswer, CALENDAR_LIMIT};

const CHANGES: &[CoreChange] = &[CoreChange::Calendars, CoreChange::Events];

mod pages;

use pages::Pages;

pub(crate) struct Connected {
    pub(crate) list: CollectionView,
    replica: Option<ReplicaStatus>,
    revision: u64,
    loaded: bool,
    pending: u32,
    stale: bool,
    until: Option<i64>,
    stale_at: i64,
}

impl Connected {
    pub(super) fn replica(list: CollectionView, status: ReplicaStatus) -> Self {
        Self {
            list,
            replica: Some(status),
            revision: 0,
            loaded: true,
            pending: 0,
            stale: false,
            until: None,
            stale_at: i64::MAX,
        }
    }

    pub(crate) fn valid(&self) -> bool {
        self.until.is_none_or(|end| now() < end)
    }

    pub(crate) fn status(&self) -> ProviderStatus {
        ProviderStatus {
            replica: self.replica.clone(),
            stale: self.stale,
            pending: self.pending,
        }
    }

    pub(crate) fn name(&self) -> String {
        if self.stale {
            format!("{} (out of date)", self.list.name)
        } else {
            self.list.name.clone()
        }
    }
}

pub(super) struct Download {
    id: String,
    source: CalendarConnection,
    pages: Pages,
    restarted: bool,
}

impl Download {
    fn request(&self, session: &Session) -> std::result::Result<Answer, NoAnswer> {
        let path = format!("hosted-caldav/sources/{}/changes", self.source.source_id);
        let mut data = serde_json::json!({
            "epoch": self.source.epoch,
            "sinceRevision": self.pages.since,
        });
        if let Some(cursor) = &self.pages.cursor {
            data["cursor"] = cursor.as_str().into();
        }
        session.ask_json(Method::Post, &path, data.to_string().as_bytes())
    }
}

impl Open {
    pub(super) fn schedule(&mut self, list: &CalendarConnections, view: &mut View) -> bool {
        let mut changed = false;
        self.downloads.clear();
        let mut prior = std::mem::take(&mut view.connected);
        for source in &list.sources {
            if !list.enabled
                || !matches!(source.state.as_str(), "active" | "uncertain")
                || !source.rights.iter().any(|r| r == "read")
            {
                continue;
            }
            let id = format!("caldav:hosted:{}:{}", source.source_id, source.epoch);
            let until = source.valid_until.as_ref().map(|value| {
                value
                    .parse::<jiff::Timestamp>()
                    .map_or(0, |t| t.as_millisecond())
            });
            let previous = prior.remove(&id);
            let before = previous.as_ref().map(|c| (c.name(), c.status()));
            let mut calendar = previous.unwrap_or_else(|| Connected {
                list: CollectionView {
                    kind: Kind::Event,
                    color: "#047857".to_owned(),
                    ..CollectionView::default()
                },
                until,
                replica: None,
                stale_at: 0,
                revision: 0,
                loaded: false,
                pending: 0,
                stale: true,
            });
            calendar.pending = source.pending;
            calendar.until = until;
            calendar.stale_at = source
                .last_success
                .as_ref()
                .and_then(|s| s.parse::<jiff::Timestamp>().ok())
                .map_or(0, |time| time.as_millisecond() + 600_000);
            if !calendar.valid() {
                changed |= before.is_some();
                continue;
            }
            calendar.list.name = source
                .label
                .clone()
                .filter(|s| !s.is_empty())
                .unwrap_or_else(|| "Connected calendar".to_owned());
            let stale = source.stale || source.state != "active" || now() >= calendar.stale_at;
            if source.revision > calendar.revision || !calendar.loaded {
                // Keep showing the complete snapshot until the last page arrives.
                calendar.stale |= stale;
                self.downloads.push(Download {
                    id: id.clone(),
                    source: source.clone(),
                    pages: Pages::new(calendar.revision),
                    restarted: false,
                });
            } else {
                calendar.stale = stale || source.revision < calendar.revision;
            }
            changed |= before != Some((calendar.name(), calendar.status()));
            view.connected.insert(id, calendar);
        }
        changed || !prior.is_empty()
    }
}

impl RealAccount {
    // Start polling only after this account has confirmed support. A sign-out
    // drops both the timer and the pending pages with the session.
    pub(super) fn connection_deadline(&self, open: &Open) -> Option<Instant> {
        let poll = open.next_connections?;
        let view = lock(&self.view);
        let mut next = poll;
        let clock = now();
        for entry in view.connected.values() {
            let stale = (!entry.stale).then_some(entry.stale_at);
            for end in entry.until.into_iter().chain(stale) {
                let wait = Duration::from_millis(end.saturating_sub(clock).max(0) as u64);
                next = next.min(Instant::now() + wait);
            }
        }
        Some(next)
    }

    pub(super) fn expire_connections(&self) -> bool {
        let mut view = lock(&self.view);
        let mut changed = false;
        view.connected.retain(|_, entry| {
            let valid = entry.valid();
            if !entry.stale && now() >= entry.stale_at {
                changed = true;
                entry.stale = true;
            }
            changed |= !valid;
            valid
        });
        drop(view);
        if changed {
            self.tell(CHANGES);
        }
        changed
    }

    // All requests run on the account worker. A new list or sign-in replaces
    // pending downloads before any more pages can be requested.
    pub(super) fn connected_page(&mut self) {
        let Some(open) = self.open.as_mut() else {
            return;
        };
        if open.due.is_none() || open.is_locked() || open.access == AccountAccess::Unconfirmed {
            open.downloads.clear();
            lock(&self.view).connected.clear();
            self.tell(CHANGES);
            return;
        }
        let Some(mut job) = open.downloads.pop() else {
            return;
        };
        let allowed = lock(&self.view)
            .connected
            .get(&job.id)
            .is_some_and(Connected::valid);
        if !allowed {
            lock(&self.view).connected.remove(&job.id);
            self.tell(CHANGES);
            return;
        }
        let answer = job.request(&open.session);
        if open.session.has_ended() {
            self.stop(&Failure::SessionEnded);
            return;
        }
        let mut view = lock(&self.view);
        let Some(calendar) = view.connected.get_mut(&job.id) else {
            return;
        };
        if !calendar.valid() || open.is_locked() {
            view.connected.remove(&job.id);
        } else {
            // A failed refresh keeps the last snapshot but marks it out of date.
            let Ok(answer) = answer else {
                calendar.stale = true;
                drop(view);
                self.tell(CHANGES);
                return;
            };
            match answer.status {
                200 => {
                    let accepted = job.pages.accept(&answer.body, job.source.revision);
                    if accepted.is_some() && job.pages.cursor.is_some() {
                        open.downloads.push(job);
                        return;
                    }
                    if accepted.is_some() && job.pages.apply(calendar).is_some() {
                        calendar.loaded = true;
                        calendar.stale |= job.source.stale
                            || job.source.state != "active"
                            || now() >= calendar.stale_at;
                    } else {
                        calendar.stale = true;
                    }
                }
                409 if !job.restarted => {
                    job.restarted = true;
                    job.pages = Pages::new(0);
                    open.downloads.push(job);
                    return;
                }
                401 | 403 | 404 => {
                    view.connected.remove(&job.id);
                }
                _ => calendar.stale = true,
            }
        }
        drop(view);
        self.tell(CHANGES);
    }
}

impl RealAccount {
    pub(crate) fn calendar_connections(&mut self) -> Result<Option<CalendarConnections>> {
        let open = self.open.as_mut().ok_or(CoreError::NotSignedIn)?;
        if open.due.is_none() {
            return Err(CoreError::SessionEnded);
        }
        if open.is_locked() || open.access == AccountAccess::Unconfirmed {
            open.next_connections = None;
            open.downloads.clear();
            lock(&self.view).connected.clear();
            self.tell(CHANGES);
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
        let denied = matches!(&reply, Ok(a) if matches!(a.status, 401 | 403 | 404));
        // Hosted discovery can recover from a transient failure at login. Own
        // servers must first confirm support before we make periodic requests.
        let retry_discovery = server.hosted
            && match &reply {
                Ok(a) => matches!(a.status, 429 | 500..=599),
                Err(_) => true,
            };
        let result = listed(reply);
        if open.next_connections.is_some() || retry_discovery {
            let retry = match &result {
                Err(CoreError::TooManyAttempts {
                    retry_after_seconds: Some(seconds),
                }) => u64::from(*seconds).max(60),
                _ => 60,
            };
            open.next_connections = Some(Instant::now() + Duration::from_secs(retry));
        }
        if denied {
            open.next_connections = None;
            open.downloads.clear();
            lock(&self.view).connected.clear();
            let _ = self.changes.send(CoreChange::Calendars);
            let _ = self.changes.send(CoreChange::Events);
        }
        match result {
            Ok(list) => {
                let seconds = if list.sources.is_empty() { 900 } else { 60 };
                open.next_connections = Some(Instant::now() + Duration::from_secs(seconds));
                let changed = open.schedule(&list, &mut lock(&self.view));
                if changed {
                    self.tell(CHANGES);
                }
                Ok(Some(list))
            }
            Err(error) => {
                let mut view = lock(&self.view);
                let changed = view.connected.values().any(|entry| !entry.stale);
                for entry in view.connected.values_mut() {
                    entry.stale = true;
                }
                drop(view);
                if changed {
                    self.tell(CHANGES);
                }
                // An own server must confirm support before the section appears.
                if server.hosted {
                    Err(error)
                } else {
                    Ok(None)
                }
            }
        }
    }
}

fn listed(reply: std::result::Result<Answer, NoAnswer>) -> Result<CalendarConnections> {
    let answer = reply.map_err(|_| CoreError::ServerUnreachable {
        detail: "could not load connected calendars".into(),
    })?;
    match answer.status {
        200 => parse(&answer.body).ok_or_else(|| internal("could not read connected calendars")),
        404 => Err(CoreError::Unsupported {
            detail: "connected calendars are unavailable on this server".into(),
        }),
        429 => {
            let retry = serde_json::from_slice::<serde_json::Value>(&answer.body)
                .ok()
                .and_then(|v| u32::try_from(v["retryAfter"].as_u64()?).ok());
            let seconds = retry.or(answer.retry_after);
            Err(CoreError::TooManyAttempts {
                retry_after_seconds: seconds.filter(|n| *n > 0),
            })
        }
        _ => Err(internal("calendar connection request failed")),
    }
}

pub(crate) fn identifier(id: &str) -> bool {
    id.len() == 36
        && id.bytes().enumerate().all(|(index, byte)| match index {
            8 | 13 | 18 | 23 => byte == b'-',
            _ => matches!(byte, b'0'..=b'9' | b'a'..=b'f'),
        })
}

fn rights(values: &[String]) -> bool {
    values.len() <= 4
        && values
            .iter()
            .all(|value| matches!(value.as_str(), "read" | "create" | "update" | "delete"))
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
    fn unavailable_throttled_and_offline_are_distinct() {
        use crate::admission::tests::json;
        let unavailable = listed(json(404, r#"{"code":"not_found"}"#));
        assert!(matches!(unavailable, Err(CoreError::Unsupported { .. })));
        let limited = listed(json(429, r#"{"code":"rate_limited","retryAfter":7200}"#));
        assert_eq!(
            limited.err(),
            Some(CoreError::TooManyAttempts {
                retry_after_seconds: Some(7200),
            })
        );
        let offline = listed(Err(NoAnswer::NotSent));
        assert!(matches!(offline, Err(CoreError::ServerUnreachable { .. })));
    }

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
