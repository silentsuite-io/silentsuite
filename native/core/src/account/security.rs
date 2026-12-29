//! Two-factor changes are interactive. Never queue a factor or retry a POST.
use super::*;
use crate::transport::{code_of, decode, Answer};
use serde::{Deserialize, Serialize};

pub(super) struct Enrollment {
    id: String,
    token: String,
    owner: SessionState,
    started: Instant,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Setup {
    secret: String,
    enrollment_token: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Codes {
    recovery_codes: Vec<String>,
}

fn unavailable() -> CoreError {
    CoreError::ServerUnreachable {
        detail: "could not confirm two-factor settings".into(),
    }
}

fn rejected(answer: &Answer) -> Option<CoreError> {
    match (answer.status, code_of(answer).as_deref()) {
        (401, Some("mfa_invalid_code")) => Some(CoreError::WrongTwoFactorCode),
        (429, Some("mfa_too_many_attempts" | "rate_limited")) => Some(CoreError::TooManyAttempts {
            retry_after_seconds: answer.retry_after,
        }),
        (400, Some("mfa_enrollment_expired")) => Some(invalid("two-factor setup expired")),
        (400, Some("mfa_not_enabled")) | (409, Some("mfa_already_enabled")) => {
            Some(invalid("two-factor status changed"))
        }
        (403, Some("mfa_enrollment_disabled")) => {
            Some(edit::unsupported("two-factor setup is unavailable"))
        }
        (401, Some("unauthorized" | "authentication_failed")) => Some(CoreError::AccessUnconfirmed),
        _ => None,
    }
}

fn result(answer: Answer, disabling: bool) -> Result<TwoFactorChange> {
    if let Some(error) = rejected(&answer) {
        return Err(error);
    }
    if disabling && answer.status == 204 {
        return Ok(TwoFactorChange::Disabled);
    }
    if !disabling && answer.status == 200 {
        if let Some(codes) = decode::<Codes>(&answer.body) {
            let codes = codes.recovery_codes;
            if !codes.is_empty() && codes.iter().all(|code| !code.trim().is_empty()) {
                return Ok(TwoFactorChange::Enabled {
                    recovery_codes: codes,
                });
            }
        }
    }
    Ok(TwoFactorChange::Unconfirmed)
}

impl RealAccount {
    fn security_owner(&self, owner: &SessionState) -> Result<&Open> {
        let open = self.opened()?;
        let view = lock(&self.view);
        if &view.session != owner
            || open.due.is_none()
            || open.next_check.is_some()
            || open.is_locked()
            || !open.is_connected
            || view.sync.phase != SyncPhase::Idle
            || open.import.is_some()
        {
            return Err(CoreError::AccessUnconfirmed);
        }
        view.require_access()?;
        if !open.queue.is_empty() || open.copy.is_unread() {
            return Err(CoreError::WaitingChanges {
                count: open.queue.count().max(1) as i32,
            });
        }
        Ok(open)
    }

    fn settings_proof(
        &self,
        owner: &SessionState,
        action: &str,
        factor: Option<(&str, &str)>,
    ) -> Result<Vec<u8>> {
        #[derive(Serialize)]
        struct User<'a> {
            username: &'a str,
        }
        #[derive(Deserialize)]
        struct Challenge {
            challenge: serde_bytes::ByteBuf,
        }
        let open = self.security_owner(owner)?;
        let body = rmp_serde::to_vec_named(&User {
            username: &open.account.user.username,
        })
        .map_err(|_| unavailable())?;
        let answer = open
            .session
            .security_post("authentication/login_challenge/", &body)
            .map_err(|_| unavailable())?;
        if answer.status != 200 {
            return Err(rejected(&answer).unwrap_or_else(unavailable));
        }
        let challenge: Challenge = decode(&answer.body).ok_or_else(unavailable)?;
        self.security_owner(owner)?
            .account
            .two_factor_request(&challenge.challenge, action, factor)
            .map_err(|_| unavailable())
    }

    pub(crate) fn start_two_factor(&mut self, owner: SessionState) -> Result<TwoFactorSetup> {
        self.security_owner(&owner)?;
        self.open.as_mut().ok_or(CoreError::NotSignedIn)?.enrollment = None;
        let body = self.settings_proof(&owner, "mfaEnroll", None)?;
        let answer = self
            .security_owner(&owner)?
            .session
            .security_post("authentication/mfa/enroll/", &body)
            .map_err(|_| unavailable())?;
        if answer.status != 200 {
            return Err(rejected(&answer).unwrap_or_else(unavailable));
        }
        let setup: Setup = decode(&answer.body).ok_or_else(unavailable)?;
        if setup.enrollment_token.is_empty()
            || setup.secret.is_empty()
            || !setup
                .secret
                .bytes()
                .all(|b| matches!(b, b'A'..=b'Z' | b'2'..=b'7'))
        {
            return Err(unavailable());
        }
        self.security_owner(&owner)?;
        let id = with_stamp(|stamp| stamp.uid.to_owned());
        self.open.as_mut().ok_or(CoreError::NotSignedIn)?.enrollment = Some(Enrollment {
            id: id.clone(),
            owner,
            token: setup.enrollment_token,
            started: Instant::now(),
        });
        Ok(TwoFactorSetup {
            setup_id: id,
            secret: setup.secret,
        })
    }

    pub(crate) fn cancel_two_factor_setup(&mut self, id: &str) {
        if let Some(open) = &mut self.open {
            if open.enrollment.as_ref().is_some_and(|setup| setup.id == id) {
                open.enrollment = None;
            }
        }
    }

    pub(crate) fn confirm_two_factor_setup(
        &mut self,
        owner: SessionState,
        id: String,
        code: String,
    ) -> Result<TwoFactorChange> {
        #[derive(Serialize)]
        #[serde(rename_all = "camelCase")]
        struct Confirmation<'a> {
            enrollment_token: &'a str,
            code: &'a str,
        }
        let setup = self
            .security_owner(&owner)?
            .enrollment
            .as_ref()
            .filter(|s| {
                s.owner == owner && s.id == id && s.started.elapsed() < Duration::from_secs(15 * 60)
            })
            .ok_or_else(|| invalid("two-factor setup expired"))?;
        if code.len() != 6 || !code.bytes().all(|b| b.is_ascii_digit()) {
            return Err(CoreError::WrongTwoFactorCode);
        }
        let body = rmp_serde::to_vec_named(&Confirmation {
            enrollment_token: &setup.token,
            code: &code,
        })
        .map_err(|_| unavailable())?;
        let result = self.submit_setting(&owner, "authentication/mfa/confirm/", &body, false);
        if !matches!(
            result,
            Err(CoreError::WrongTwoFactorCode | CoreError::TooManyAttempts { .. })
        ) {
            self.cancel_two_factor_setup(&id);
        }
        result
    }

    pub(crate) fn change_two_factor(
        &self,
        owner: SessionState,
        method: TwoFactorMethod,
        code: String,
        disabling: bool,
    ) -> Result<TwoFactorChange> {
        let method = match method {
            TwoFactorMethod::AuthenticatorCode => "totp",
            TwoFactorMethod::RecoveryCode => "recovery",
        };
        let (action, path) = if disabling {
            ("mfaDisable", "authentication/mfa/disable/")
        } else {
            ("mfaRegenerate", "authentication/mfa/regenerate/")
        };
        if code.trim().is_empty() {
            return Err(CoreError::WrongTwoFactorCode);
        }
        let body = self.settings_proof(&owner, action, Some((method, &code)))?;
        self.submit_setting(&owner, path, &body, disabling)
    }

    fn submit_setting(
        &self,
        owner: &SessionState,
        path: &str,
        body: &[u8],
        disabling: bool,
    ) -> Result<TwoFactorChange> {
        let session = &self.security_owner(owner)?.session;
        let answer = session.security_post(path, body);
        if matches!(&answer, Ok(reply) if matches!(reply.status, 200 | 204)) {
            session.forget_revoked_grant();
        }
        match answer {
            Ok(answer) if self.security_owner(owner).is_ok() => result(answer, disabling),
            _ => Ok(TwoFactorChange::Unconfirmed),
        }
    }
}

#[test]
fn settings_refusals_do_not_look_like_lost_replies() {
    use crate::transport::script::answer;

    let reason = |status, code| rejected(&answer(status, &[("code", code)]).unwrap());
    assert_eq!(
        reason(401, "authentication_failed"),
        Some(CoreError::AccessUnconfirmed)
    );
    assert!(matches!(
        reason(429, "rate_limited"),
        Some(CoreError::TooManyAttempts { .. })
    ));
    assert!(matches!(
        reason(403, "mfa_enrollment_disabled"),
        Some(CoreError::Unsupported { .. })
    ));
    assert!(matches!(
        reason(409, "mfa_already_enabled"),
        Some(CoreError::InvalidInput { .. })
    ));
    assert!(matches!(
        reason(400, "mfa_not_enabled"),
        Some(CoreError::InvalidInput { .. })
    ));
    assert!(reason(503, "unexpected").is_none());
}
