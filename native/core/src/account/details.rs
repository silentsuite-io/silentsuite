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

    pub(crate) fn two_factor_status(
        &mut self,
        owner: &SessionState,
    ) -> Result<Option<TwoFactorStatus>> {
        let open = self.opened()?;
        let current = || {
            let view = lock(&self.view);
            &view.session == owner
                && !open.is_locked()
                && matches!(view.require_access(), Ok(()) | Err(CoreError::ReadOnly))
        };
        if !current() || open.due.is_none() {
            return Err(CoreError::AccessUnconfirmed);
        }
        let answer = open.session.two_factor_status();
        if open.session.has_ended() {
            return Err(self.report(&Failure::SessionEnded));
        }
        if !current() {
            return Err(CoreError::AccessUnconfirmed);
        }
        let unknown = || CoreError::ServerUnreachable {
            detail: "could not check two-factor settings".into(),
        };
        let answer = answer.map_err(|_| unknown())?;
        match answer.status {
            200 => crate::transport::decode(&answer.body)
                .map(Some)
                .ok_or_else(unknown),
            404 => Ok(None),
            _ => Err(unknown()),
        }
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
        let trial_days_left = lock(&self.view).trial_countdown().map(|t| t.days_left);
        Ok(DesktopAccount {
            fingerprint,
            plan,
            storage_percent,
            trial_days_left,
        })
    }
}

impl View {
    pub(crate) fn trial_countdown(&self) -> Option<TrialCountdown> {
        let hosted = matches!(
            self.session,
            SessionState::SignedIn {
                hosted: true,
                access: AccountAccess::ReadWrite,
                ..
            }
        );
        if self.is_locked || !hosted {
            return None;
        }
        let (end, days) = self.trial?;
        countdown(end, days, now())
    }
}

fn countdown(end: i64, days: u32, at: i64) -> Option<TrialCountdown> {
    use crate::zones::DAY_MS;

    let remaining = end.saturating_sub(at);
    if remaining <= 0 || days == 0 {
        return None;
    }
    // Never increase the advertised trial if the device clock moves back.
    let whole = (remaining - 1) / DAY_MS;
    Some(TrialCountdown {
        days_left: i64::from(days).min(whole + 1) as u32,
        refresh_after_ms: (remaining - whole * DAY_MS) as u32,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::zones::DAY_MS;

    #[test]
    fn countdown_hides_at_expiry_without_deciding_access() {
        let end = 3 * DAY_MS;
        let first = countdown(end, 3, DAY_MS - 1).unwrap();
        assert_eq!(first.days_left, 3);
        assert_eq!(first.refresh_after_ms, 1);
        let next = countdown(end, 3, DAY_MS).unwrap();
        assert_eq!(next.days_left, 2);
        assert_eq!(i64::from(next.refresh_after_ms), DAY_MS);
        assert_eq!(countdown(end, 3, -DAY_MS).unwrap().days_left, 3);
        assert_eq!(countdown(end, 3, end - 1).unwrap().days_left, 1);
        assert!(countdown(end, 3, end).is_none());
        assert!(countdown(end, 3, end + 1).is_none());
    }
}
