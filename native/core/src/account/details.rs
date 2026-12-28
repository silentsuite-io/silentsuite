use super::*;
use crate::admission::Plan;
use crate::transport::{api_root, Method, Request};

impl RealAccount {
    /// The self-hosted dashboard checks reachability, not the user's access.
    pub(crate) fn check_server(&self) -> Result<bool> {
        let open = self.opened()?;
        if open.due.is_none() {
            return Err(CoreError::SessionEnded);
        }
        let server = open.kept.signed_in.borrow().server.clone();
        if server.hosted {
            return Err(CoreError::Unsupported {
                detail: "only available on a self-hosted server".into(),
            });
        }
        let request = Request {
            method: Method::Get,
            // The web app can redirect the site root even when sync is healthy.
            url: api_root(&server.url)
                .join("authentication/is_etebase/")
                .expect("a relative path"),
            authorization: None,
            body: &[],
            json: true,
            timeout: Duration::from_secs(10),
        };
        Ok(self.http.send(&request).is_ok())
    }

    pub(crate) fn account_details(&mut self) -> Result<DesktopAccount> {
        let open = self.opened()?;
        if open.due.is_none() {
            return Err(CoreError::SessionEnded);
        }
        if lock(&self.view).is_locked {
            return Err(CoreError::AccessUnconfirmed);
        }
        // As in the web client, use the invitation public key and the SDK's display format.
        let fingerprint = contained(|| etebase::pretty_fingerprint(&open.owner.1));
        let admission = open.kept.signed_in.borrow().admission;
        let plan = match admission.map(|access| access.plan) {
            Some(Plan::Free) => Some("free".to_owned()),
            Some(Plan::Premium) => Some("premium".to_owned()),
            _ => None,
        };
        let storage_percent = if open.is_connected && plan.as_deref() == Some("free") {
            let usage = open.session.ask(Method::Get, "hosted-plan/");
            if open.session.has_ended() {
                return Err(self.report(&Failure::SessionEnded));
            }
            usage
                .ok()
                .filter(|answer| answer.status == 200)
                .and_then(|answer| {
                    let body = serde_json::from_slice::<serde_json::Value>(&answer.body).ok()?;
                    let percent = body["storagePercent"].as_u64()?;
                    (body["plan"] == "free" && percent <= 100).then_some(percent as u32)
                })
        } else {
            None
        };
        let trial_days_left = admission
            .and_then(|access| access.trial)
            .and_then(|(end, days)| {
                let remaining = end.saturating_sub(now());
                let left = remaining.saturating_add(86_399_999) / 86_400_000;
                (remaining > 0).then_some(days.min(left.clamp(1, i64::from(u32::MAX)) as u32))
            });
        Ok(DesktopAccount {
            fingerprint,
            plan,
            storage_percent,
            trial_days_left,
        })
    }
}
