//! Whether a hosted account may be used. The sync server says who signed in and proves it to
//! Billing, which says what the subscription allows, as in `apps/web/app/lib/desktop-auth.ts`. A
//! self-hosted server is never asked any of this.

use std::thread;
use std::time::Duration;

use serde::{Deserialize, Serialize};
use url::Url;

use crate::transport::{code_of, Answer, Http, Method, Request, Session};
use crate::types::EndedNotice;

const TIMEOUT: Duration = Duration::from_secs(15);
/// The sync server gives one account at most one proof per second.
const FRESH_PROOF: Duration = Duration::from_millis(1100);
const SHORT_WAIT: u32 = 60;

/// What Billing last said about the account. Kept with the session.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub(crate) struct Admission {
    account_id: u64,
    pub(crate) read_only: bool,
    #[serde(default)]
    pub(crate) plan: Plan,
    #[serde(default)]
    pub(crate) trial: Option<(i64, u32)>,
    #[serde(default)]
    pub(crate) ended: Option<EndedNotice>,
}

/// A stored session from before plan support needs a fresh summary.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
pub(crate) enum Plan {
    #[default]
    Unknown,
    Legacy,
    Free,
    Premium,
}

// Match the web notice parser. Jiff also accepts offsets, other separators
// and leap seconds, none of which the summary sends.
fn notice_time(value: &serde_json::Value) -> Option<i64> {
    let date = value.as_str()?;
    let utc = date.strip_suffix('Z')?;
    let (clock, fraction) = utc.split_once('.').unwrap_or((utc, "000"));
    if clock.len() != 19
        || clock.get(10..11) != Some("T")
        || clock.get(17..19)? >= "60"
        || !(1..=3).contains(&fraction.len())
        || !fraction.bytes().all(|b| b.is_ascii_digit())
    {
        return None;
    }
    Some(date.parse::<jiff::Timestamp>().ok()?.as_millisecond())
}

fn ended(notice: &serde_json::Value) -> Option<EndedNotice> {
    let fields = notice.as_object()?;
    if fields.len() != 2 {
        return None;
    }
    let at = fields.get("endedAt")?;
    match notice["kind"].as_str()? {
        "trial_ended" => notice_time(at).map(|_| EndedNotice::Trial),
        "access_ended" if at.is_null() || notice_time(at).is_some() => Some(EndedNotice::Access),
        _ => None,
    }
}

fn trial(notice: &serde_json::Value) -> Option<(i64, u32)> {
    let fields = notice.as_object()?;
    if fields.len() != 3 || notice["kind"] != "trial_days_left" {
        return None;
    }
    let days = u32::try_from(notice["daysRemaining"].as_u64()?).ok()?;
    let end = notice_time(&notice["trialEndsAt"])?;
    (days > 0).then_some((end, days))
}

#[derive(Debug, PartialEq, Eq)]
pub(crate) enum Verdict {
    Admitted(Admission),
    /// The account has no access, or is not the one that was admitted before.
    Refused,
    /// Billing cannot say now. An account that was admitted before goes on.
    Unavailable {
        /// How long it wants to be left alone.
        wait: Option<Duration>,
    },
    /// The sync server did not answer as it should, or the session has ended.
    Unproven,
}

pub(crate) fn check(
    http: &dyn Http,
    billing: &Url,
    session: &Session,
    before: Option<Admission>,
) -> Verdict {
    let account_id = match account_id(session) {
        Ok(id) => id,
        Err(verdict) => return verdict,
    };
    if before.is_some_and(|before| before.account_id != account_id) {
        return Verdict::Refused;
    }
    for is_last in [false, true] {
        let proof = match status_proof(session) {
            Ok(proof) => proof,
            Err(verdict) => return verdict,
        };
        let body = serde_json::json!({ "contractVersion": 2, "statusProof": proof });
        let answer = http.send(&Request {
            method: Method::Post,
            url: billing.join("subscription/summary").expect("a path"),
            authorization: None,
            body: body.to_string().as_bytes(),
            json: true,
            timeout: TIMEOUT,
        });
        let Ok(answer) = answer else {
            return Verdict::Unavailable { wait: None };
        };
        return match answer.status {
            // The proof was too old.
            401 if !is_last => {
                thread::sleep(FRESH_PROOF);
                continue;
            }
            200..=299 => read_summary(&answer.body, account_id),
            429 => limited(&answer),
            500..=599 => Verdict::Unavailable { wait: None },
            // With 404 the sign-up was never finished.
            _ if is_from_billing(&answer) => Verdict::Refused,
            _ => Verdict::Unavailable { wait: None },
        };
    }
    Verdict::Refused
}

/// Billing repeats the status in each no. A proxy in front of it does not, and it cannot take the
/// access away, which would end the session and remove what is stored on this device.
fn is_from_billing(answer: &Answer) -> bool {
    #[derive(Deserialize)]
    struct Problem {
        status: u16,
    }
    let problem = serde_json::from_slice::<Problem>(&answer.body);
    problem.is_ok_and(|problem| problem.status == answer.status)
}

fn account_id(session: &Session) -> Result<u64, Verdict> {
    #[derive(Deserialize)]
    #[serde(rename_all = "camelCase")]
    struct Identity {
        id: u64,
        username: String,
        #[serde(rename = "loginVersion")]
        _login_version: u64,
    }
    let answer = session
        .ask(Method::Get, "authentication/whoami/")
        .map_err(|_| Verdict::Unproven)?;
    match answer.status {
        200..=299 => serde_json::from_slice(&answer.body)
            .ok()
            .filter(|identity: &Identity| identity.id > 0 && !identity.username.is_empty())
            .map(|identity| identity.id)
            .ok_or(Verdict::Unproven),
        403 if code_of(&answer).is_some() => Err(Verdict::Refused),
        _ => Err(Verdict::Unproven),
    }
}

fn status_proof(session: &Session) -> Result<String, Verdict> {
    #[derive(Deserialize)]
    #[serde(rename_all = "camelCase")]
    struct Proof {
        status_proof: String,
    }
    let answer = session
        .ask(Method::Post, "billing/status-proof/")
        .map_err(|_| Verdict::Unproven)?;
    match answer.status {
        200..=299 => serde_json::from_slice(&answer.body)
            .ok()
            .map(|proof: Proof| proof.status_proof)
            .filter(|proof| !proof.is_empty())
            .ok_or(Verdict::Unproven),
        429 => Err(limited(&answer)),
        _ => Err(Verdict::Unproven),
    }
}

fn limited(answer: &Answer) -> Verdict {
    let seconds = answer.retry_after.unwrap_or(SHORT_WAIT).max(1);
    Verdict::Unavailable {
        wait: Some(Duration::from_secs(seconds.into())),
    }
}

/// Anything this app does not know counts as a refusal.
fn read_summary(body: &[u8], account_id: u64) -> Verdict {
    #[derive(Deserialize)]
    #[serde(rename_all = "camelCase")]
    struct Summary {
        contract_version: u32,
        signup: String,
        status: Option<String>,
        /// Can be null, but not missing.
        #[serde(deserialize_with = "Option::deserialize")]
        hosted_access: Option<String>,
        read_only: Option<bool>,
        #[serde(default)]
        hosted_plan: serde_json::Value,
        #[serde(default)]
        notice: serde_json::Value,
    }
    const STATUSES: [&str; 6] = [
        "none",
        "trialing",
        "active",
        "past_due",
        "cancelled",
        "expired",
    ];
    const HOSTED_ACCESS: [&str; 3] = ["entitled", "trial_ended", "unknown"];
    let Ok(summary) = serde_json::from_slice::<Summary>(body) else {
        return Verdict::Refused;
    };
    let status = summary.status.as_deref().unwrap_or_default();
    let access = summary.hosted_access.as_deref();
    match summary.read_only {
        Some(read_only)
            if summary.contract_version == 2
                && summary.signup == "complete"
                && STATUSES.contains(&status)
                && access.is_none_or(|access| HOSTED_ACCESS.contains(&access)) =>
        {
            Verdict::Admitted(Admission {
                account_id,
                read_only,
                // planId is not evidence of a quota. Only hostedPlan is.
                plan: match summary.hosted_plan.as_str() {
                    Some("free") => Plan::Free,
                    Some("premium") => Plan::Premium,
                    None if summary.hosted_plan.is_null() => Plan::Legacy,
                    _ => Plan::Unknown,
                },
                trial: trial(&summary.notice),
                ended: ended(&summary.notice),
            })
        }
        _ => Verdict::Refused,
    }
}

#[cfg(test)]
pub(crate) mod tests {
    use std::rc::Rc;

    use super::*;
    use crate::transport::script::{answer, refused, Script};
    use crate::transport::{NoAnswer, Tokens};

    pub(crate) type Reply = Result<Answer, NoAnswer>;

    pub(crate) fn json(status: u16, body: &str) -> Reply {
        Ok(Answer {
            status,
            body: body.as_bytes().to_vec(),
            retry_after: None,
        })
    }

    /// Billing's no.
    pub(crate) fn problem(status: u16) -> Reply {
        json(status, &format!(r#"{{"title":"No","status":{status}}}"#))
    }

    pub(crate) fn whoami() -> Reply {
        json(200, r#"{"id":7,"username":"ada","loginVersion":0}"#)
    }

    pub(crate) fn proof() -> Reply {
        json(200, r#"{"statusProof":"proof"}"#)
    }

    pub(crate) fn summary(read_only: bool) -> Reply {
        let body = r#"{"contractVersion":2,"signup":"complete","status":"active",
            "hostedAccess":"entitled","readOnly":READ_ONLY,"notice":null}"#;
        json(200, &body.replace("READ_ONLY", &read_only.to_string()))
    }

    pub(crate) fn admission(read_only: bool) -> Admission {
        Admission {
            account_id: 7,
            read_only,
            plan: Plan::Legacy,
            trial: None,
            ended: None,
        }
    }

    #[test]
    fn only_a_hosted_plan_names_the_quota_and_bad_notices_do_not_deny_access() {
        for (extra, plan) in [
            (r#""planId":"free""#, Plan::Legacy),
            (r#""hostedPlan":"premium""#, Plan::Premium),
            (r#""hostedPlan":"free""#, Plan::Free),
            (r#""hostedPlan":7"#, Plan::Unknown),
        ] {
            let body = format!(
                r#"{{"contractVersion":2,"signup":"complete","status":"active",
                    "hostedAccess":"entitled","readOnly":false,"notice":true,{extra}}}"#
            );
            let expected = Admission {
                plan,
                ..admission(false)
            };
            assert_eq!(
                read_summary(body.as_bytes(), 7),
                Verdict::Admitted(expected)
            );
        }
    }

    #[test]
    fn ended_notices_are_exact_and_never_decide_access() {
        use serde_json::json;

        let at = "2026-12-29T04:00:00.250Z";
        for (notice, expected) in [
            (
                json!({"kind":"trial_ended","endedAt":at}),
                Some(EndedNotice::Trial),
            ),
            (
                json!({"kind":"access_ended","endedAt":at}),
                Some(EndedNotice::Access),
            ),
            (
                json!({"kind":"access_ended","endedAt":null}),
                Some(EndedNotice::Access),
            ),
            (json!({"kind":"trial_ended","endedAt":null}), None),
            (json!({"kind":"access_ended"}), None),
            (json!({"kind":"access_ended","endedAt":at,"x":1}), None),
            (json!({"kind":"unknown","endedAt":at}), None),
        ] {
            let body = json!({
                "contractVersion":2, "signup":"complete", "status":"expired",
                "hostedAccess":null, "readOnly":true, "notice":notice,
            });
            let expected = Admission {
                ended: expected,
                ..admission(true)
            };
            assert_eq!(
                read_summary(body.to_string().as_bytes(), 7),
                Verdict::Admitted(expected)
            );
        }
    }

    #[test]
    fn notice_dates_match_the_web_precision_and_utc_format() {
        for suffix in ["Z", ".1Z", ".12Z", ".123Z"] {
            let at = format!("2026-12-29T04:00:00{suffix}");
            assert!(notice_time(&at.into()).is_some());
        }
        for at in [
            "2026-12-29T04:00:00.1234Z",
            "2026-12-29T04:00:00+00:00",
            "2026-12-29 04:00:00Z",
            "2026-02-30T00:00:00Z",
            "2026-12-29T04:00:60Z",
        ] {
            assert_eq!(notice_time(&at.into()), None);
        }
    }

    fn limited_for(seconds: u32) -> Reply {
        let mut limited = json(429, "")?;
        limited.retry_after = Some(seconds);
        Ok(limited)
    }

    fn admitted(read_only: bool) -> Verdict {
        Verdict::Admitted(admission(read_only))
    }

    fn check_with(
        answers: impl IntoIterator<Item = Reply>,
        before: Option<Admission>,
    ) -> (Verdict, Rc<Script>) {
        let http = Script::new(answers);
        let session = Session::new(
            http.clone(),
            &Url::parse("https://sync.example.com/").unwrap(),
            Tokens {
                access: "first".to_owned(),
                grant: Some("grant-aaaaaaaaaaaaaaaaaaaa".to_owned()),
            },
            Box::new(|_| {}),
        );
        let billing = Url::parse("https://billing.example.com/").unwrap();
        let verdict = check(&*http, &billing, &session, before);
        (verdict, http)
    }

    #[test]
    fn billing_gets_the_proof_and_nothing_else() {
        let (verdict, http) = check_with([whoami(), proof(), summary(false)], None);
        assert_eq!(verdict, admitted(false));
        let asked = http.asked.borrow();
        let sent: Vec<(&str, &str)> = asked
            .iter()
            .map(|(_, path, authorization)| (path.as_str(), authorization.as_str()))
            .collect();
        assert_eq!(
            sent,
            [
                ("/api/v1/authentication/whoami/", "Token first"),
                ("/api/v1/billing/status-proof/", "Token first"),
                ("/subscription/summary", ""),
            ]
        );
        assert_eq!(
            http.bodies.borrow()[2],
            br#"{"contractVersion":2,"statusProof":"proof"}"#
        );
    }

    #[test]
    fn what_billing_says_decides() {
        let unavailable = || Verdict::Unavailable { wait: None };
        let wait = |seconds| Verdict::Unavailable {
            wait: Some(Duration::from_secs(seconds)),
        };
        let changed = |from: &str, to: &str| {
            let answer = summary(false)?;
            json(
                200,
                &String::from_utf8(answer.body).unwrap().replace(from, to),
            )
        };
        let incomplete = r#"{"contractVersion":2,"signup":"incomplete","status":null,
            "hostedAccess":null,"readOnly":null,"notice":null}"#;
        for (reply, verdict) in [
            (summary(true), admitted(true)),
            (changed("\"entitled\"", "null"), admitted(false)),
            (json(200, incomplete), Verdict::Refused),
            (changed("\"active\"", "\"new\""), Verdict::Refused),
            (changed("\"entitled\"", "\"new\""), Verdict::Refused),
            (
                changed("\"hostedAccess\":\"entitled\",", ""),
                Verdict::Refused,
            ),
            (changed(":2", ":3"), Verdict::Refused),
            (json(200, "<html>"), Verdict::Refused),
            (problem(404), Verdict::Refused),
            (problem(400), Verdict::Refused),
            // From a proxy.
            (json(404, "404 page not found"), unavailable()),
            (json(403, r#"{"status":"denied"}"#), unavailable()),
            (json(503, ""), unavailable()),
            (Err(NoAnswer::NotSent), unavailable()),
            (Err(NoAnswer::Unanswered), unavailable()),
            (json(429, ""), wait(60)),
            (limited_for(0), wait(1)),
            (limited_for(90), wait(90)),
        ] {
            assert_eq!(check_with([whoami(), proof(), reply], None).0, verdict);
        }
    }

    #[test]
    fn an_old_proof_is_replaced_once() {
        let old = || problem(401);
        let answers = [whoami(), proof(), old(), proof(), summary(false)];
        assert_eq!(check_with(answers, None).0, admitted(false));
        let answers = [whoami(), proof(), old(), proof(), old()];
        assert_eq!(check_with(answers, None).0, Verdict::Refused);
        let from_proxy = || json(401, "");
        let answers = [whoami(), proof(), from_proxy(), proof(), from_proxy()];
        let unavailable = Verdict::Unavailable { wait: None };
        assert_eq!(check_with(answers, None).0, unavailable);
    }

    #[test]
    fn without_the_sync_server_billing_is_not_asked() {
        for answers in [
            vec![Err(NoAnswer::NotSent)],
            vec![json(500, "")],
            vec![json(200, r#"{"id":0,"username":"ada","loginVersion":0}"#)],
            vec![whoami(), json(503, "")],
            vec![whoami(), json(200, r#"{"statusProof":""}"#)],
            // The session has ended.
            vec![refused(), refused()],
            // From a proxy.
            vec![json(401, "")],
            vec![json(403, "")],
        ] {
            assert_eq!(check_with(answers, None).0, Verdict::Unproven);
        }
        let denied = answer(403, &[("code", "permission_denied")]);
        assert_eq!(check_with([denied], None).0, Verdict::Refused);
        let limited = check_with([whoami(), limited_for(1)], None).0;
        assert_eq!(
            limited,
            Verdict::Unavailable {
                wait: Some(Duration::from_secs(1))
            }
        );
    }

    #[test]
    fn an_expired_session_is_renewed_first() {
        let renewed = answer(
            200,
            &[
                ("token", "second"),
                ("refreshToken", "grant-bbbbbbbbbbbbbbbbbbbb"),
            ],
        );
        let answers = [refused(), renewed, whoami(), proof(), summary(false)];
        let (verdict, http) = check_with(answers, None);
        assert_eq!(verdict, admitted(false));
        assert_eq!(http.asked.borrow()[3].2, "Token second");
    }

    #[test]
    fn another_account_than_before_is_refused() {
        let before = |account_id| {
            Some(Admission {
                account_id,
                ..admission(false)
            })
        };
        let answers = [whoami(), proof(), summary(true)];
        assert_eq!(check_with(answers, before(7)).0, admitted(true));
        assert_eq!(check_with([whoami()], before(8)).0, Verdict::Refused);
    }
}
