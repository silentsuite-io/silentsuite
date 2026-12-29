//! The network side of etebase-rs, whose own client is left out of the build: it drops the
//! two-factor challenge and the renewal grant from the server's answers. The behaviour follows the
//! web app (`patches/etebase@0.43.1.patch`, `packages/core/src/etebase/client.ts`).
//!
//! Nothing here logs, and no error text holds a password, a code or a token.

use std::cell::{Cell, RefCell};
use std::io::Read;
use std::rc::Rc;
use std::time::Duration;

use etebase::error::Error as SdkError;
use etebase::http_custom_client::{ClientImplementation, Response};
use serde::de::DeserializeOwned;
use serde::Deserialize;
use url::Url;

const CONNECT_TIMEOUT: Duration = Duration::from_secs(15);
/// Shorter than servers wait, which is 5 seconds for uvicorn. A request on a connection that the
/// server is just closing would get no answer.
const IDLE_TIMEOUT: Duration = Duration::from_secs(4);
const TIMEOUT: Duration = Duration::from_secs(60);
/// For the short requests of the core itself.
const SHORT_TIMEOUT: Duration = Duration::from_secs(15);
/// Match the web client's limit for calendar connection responses.
pub(crate) const CALENDAR_LIMIT: u64 = 2 * 1024 * 1024;
/// More than a page of items can be; it only keeps a broken server from filling the memory.
const MAX_ANSWER: u64 = 256 * 1024 * 1024;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum Method {
    Get,
    Post,
    Put,
    Patch,
    Delete,
}

pub(crate) struct Request<'a> {
    pub(crate) method: Method,
    pub(crate) url: Url,
    pub(crate) authorization: Option<String>,
    pub(crate) body: &'a [u8],
    /// Else MessagePack, which the SDK uses.
    pub(crate) json: bool,
    pub(crate) timeout: Duration,
}

impl Request<'_> {
    fn calendar_header(&self) -> Option<(&'static str, &'static str)> {
        let path = self.url.path();
        let base = "/api/v1/hosted-caldav/sources";
        let part = path.strip_prefix(base)?.strip_prefix('/').unwrap_or("");
        let changes = part
            .strip_suffix("/changes")
            .is_some_and(crate::account::connections::identifier);
        (self.json && self.method == Method::Post && (path == base || changes))
            .then_some(("X-SilentSuite-Native", "1"))
    }
}

/// Not `Debug`: the body can hold a session.
#[derive(Clone)]
pub(crate) struct Answer {
    pub(crate) status: u16,
    pub(crate) body: Vec<u8>,
    pub(crate) retry_after: Option<u32>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum NoAnswer {
    /// The request did not reach a server that takes it.
    NotSent,
    /// The request was sent. Whether the server acted on it is not known.
    Unanswered,
}

/// One exchange with a server. Tests replace it with scripted answers.
pub(crate) trait Http {
    fn send(&self, request: &Request) -> Result<Answer, NoAnswer>;
}

/// HTTPS with the system's trusted certificates and proxy settings.
pub(crate) struct HttpClient(reqwest::blocking::Client);

impl HttpClient {
    /// `loopback_http` is for tests against a server on this machine.
    pub(crate) fn new(loopback_http: bool) -> Result<Self, String> {
        reqwest::blocking::Client::builder()
            .user_agent(concat!("SilentSuite-Desktop/", env!("CARGO_PKG_VERSION")))
            // A redirect could send the session to another server.
            .redirect(reqwest::redirect::Policy::none())
            .https_only(!loopback_http)
            .connect_timeout(CONNECT_TIMEOUT)
            .pool_idle_timeout(IDLE_TIMEOUT)
            .build()
            .map(Self)
            .map_err(|error| error.without_url().to_string())
    }
}

impl Http for HttpClient {
    fn send(&self, request: &Request) -> Result<Answer, NoAnswer> {
        let method = match request.method {
            Method::Get => reqwest::Method::GET,
            Method::Post => reqwest::Method::POST,
            Method::Put => reqwest::Method::PUT,
            Method::Patch => reqwest::Method::PATCH,
            Method::Delete => reqwest::Method::DELETE,
        };
        let format = if request.json {
            "application/json"
        } else {
            "application/msgpack"
        };
        let mut builder = self
            .0
            .request(method, request.url.clone())
            .timeout(request.timeout)
            .header("Accept", format)
            .header("Content-Type", format);
        if let Some((name, value)) = request.calendar_header() {
            builder = builder.header(name, value);
        }
        if let Some(authorization) = &request.authorization {
            builder = builder.header("Authorization", authorization);
        }
        if matches!(request.method, Method::Post | Method::Put | Method::Patch) {
            builder = builder.body(request.body.to_vec());
        }
        let answer = builder.send().map_err(|error| {
            if error.is_connect() || error.is_builder() {
                NoAnswer::NotSent
            } else {
                NoAnswer::Unanswered
            }
        })?;
        let status = answer.status().as_u16();
        // A server that redirects did not take the request.
        if (300..400).contains(&status) {
            return Err(NoAnswer::NotSent);
        }
        let retry_after = answer
            .headers()
            .get("Retry-After")
            .and_then(|value| value.to_str().ok()?.trim().parse().ok());
        let mut body = Vec::new();
        let limit = if request.json && request.url.path().starts_with("/api/v1/hosted-caldav/") {
            CALENDAR_LIMIT
        } else {
            MAX_ANSWER
        };
        let read = answer.take(limit + 1).read_to_end(&mut body);
        match read {
            Ok(length) if length as u64 <= limit => Ok(Answer {
                status,
                body,
                retry_after,
            }),
            _ => Err(NoAnswer::Unanswered),
        }
    }
}

/// The two secrets of a session. They change together, and are stored as one secret.
#[derive(Clone, PartialEq, Eq)]
pub(crate) struct Tokens {
    pub(crate) access: String,
    /// Renews the session once. `None` when the server offers no renewal or refused the last one.
    pub(crate) grant: Option<String>,
}

impl Tokens {
    /// `None` for an answer that is not a session. A grant that is not one is left out.
    pub(crate) fn from_answer(body: &[u8]) -> Option<Self> {
        #[derive(Deserialize)]
        #[serde(rename_all = "camelCase")]
        struct Body {
            token: String,
            #[serde(default)]
            refresh_token: Option<String>,
        }
        let body: Body = decode(body)?;
        let is_token = !body.token.is_empty() && body.token.bytes().all(|b| b.is_ascii_graphic());
        is_token.then(|| Self {
            access: body.token,
            grant: body.refresh_token.filter(|grant| is_grant(grant)),
        })
    }
}

fn is_grant(text: &str) -> bool {
    (20..=200).contains(&text.len())
        && text
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || byte == b'_' || byte == b'-')
}

/// The server gives one with each no. A proxy in front of it does not.
pub(crate) fn code_of(answer: &Answer) -> Option<String> {
    #[derive(Deserialize)]
    struct Body {
        code: String,
    }
    decode(&answer.body).map(|body: Body| body.code)
}

pub(crate) fn decode<T: DeserializeOwned>(body: &[u8]) -> Option<T> {
    rmp_serde::from_slice(body).ok()
}

/// The server's API below `url`, as the SDK joins it.
pub(crate) fn api_root(server: &Url) -> Url {
    server.join("api/v1/").expect("a relative path")
}

/// The path of `url` below the API root, or `None` for any other address.
pub(crate) fn api_path<'a>(root: &Url, url: &'a Url) -> Option<&'a str> {
    (url.origin() == root.origin())
        .then(|| url.path().strip_prefix(root.path()))
        .flatten()
}

pub(crate) fn sdk_answer(answer: Answer) -> Response {
    Response::new(answer.body, answer.status)
}

pub(crate) fn sdk_failure(failure: NoAnswer) -> Response {
    Response::new_err(SdkError::Connection(
        match failure {
            NoAnswer::NotSent => "the server cannot be reached",
            NoAnswer::Unanswered => "the server did not answer",
        }
        .to_owned(),
    ))
}

pub(crate) fn sdk_refusal(detail: &'static str) -> Response {
    Response::new_err(SdkError::ProgrammingError(detail))
}

/// A signed-in account's connection. When the server refuses the access token it renews the
/// session once and sends the request again; the server refuses a stale token before it does
/// anything, so nothing is done twice.
///
/// It lives on the core's one thread, so two renewals never run at the same time. The app is a
/// single instance for the same reason: a grant works once.
pub(crate) struct Session {
    http: Rc<dyn Http>,
    api: Url,
    tokens: RefCell<Tokens>,
    /// Stores changed tokens. Called before the renewed ones are used.
    store: Box<dyn Fn(&Tokens)>,
    ended: Cell<bool>,
    unanswered: Cell<bool>,
    /// What the server gave as the reason for its last no.
    refusal: RefCell<Option<String>>,
}

impl Session {
    pub(crate) fn new(
        http: Rc<dyn Http>,
        server: &Url,
        tokens: Tokens,
        store: Box<dyn Fn(&Tokens)>,
    ) -> Rc<Self> {
        Rc::new(Self {
            http,
            api: api_root(server),
            tokens: RefCell::new(tokens),
            store,
            ended: Cell::new(false),
            unanswered: Cell::new(false),
            refusal: RefCell::default(),
        })
    }

    /// The server refuses the session and it cannot be renewed: sign in again.
    pub(crate) fn has_ended(&self) -> bool {
        self.ended.get()
    }

    /// Whether the last request was sent without learning what the server did with it.
    pub(crate) fn last_was_unanswered(&self) -> bool {
        self.unanswered.get()
    }

    /// The code of the server's last no, which the SDK drops.
    pub(crate) fn refusal(&self) -> Option<String> {
        self.refusal.borrow().clone()
    }

    /// Ends the session on the server as well. False if the server did not say that it is over.
    pub(crate) fn log_out(&self) -> bool {
        let tokens = self.tokens.borrow().clone();
        if let Some(grant) = tokens.grant {
            // A two-factor change can revoke just the grant, including when
            // the app missed the reply. A refusal does not prove logout.
            match self.post("authentication/logout/", format!("Refresh {grant}")) {
                Ok(answer) if answer.status == 401 => {}
                Ok(answer) => return (200..=299).contains(&answer.status),
                Err(_) => return false,
            }
        }
        let answer = self.post("authentication/logout/", format!("Token {}", tokens.access));
        // With 401 it was over before.
        matches!(
            answer,
            Ok(Answer {
                status: 200..=299 | 401,
                ..
            })
        )
    }

    /// With 401, 404 and 409 the session, the data or a revision is no more. Only the server knows
    /// that. A proxy in front of it can answer the same, for example while the server starts again.
    /// Then nobody knows what the server says, as with a 500.
    ///
    /// Nothing is ended or removed after a 403. One from a proxy that will not pass on a certain
    /// change is a no to that change and does not hold up the others.
    fn send_to_server(&self, request: &Request) -> Result<Answer, NoAnswer> {
        let mut answer = self.http.send(request)?;
        if matches!(answer.status, 401 | 404 | 409) && code_of(&answer).is_none() {
            // The calendar service returns JSON, while sync errors use MessagePack.
            let expected = match answer.status {
                401 => "unauthorized",
                404 => "not_found",
                _ => "conflict",
            };
            let known = request.calendar_header().is_some()
                && serde_json::from_slice::<serde_json::Value>(&answer.body)
                    .is_ok_and(|value| value["code"] == expected);
            if !known {
                answer.status = 500;
            }
        }
        Ok(answer)
    }

    fn post(&self, path: &str, authorization: String) -> Result<Answer, NoAnswer> {
        self.send_to_server(&Request {
            method: Method::Post,
            url: self.api.join(path).expect("a relative path"),
            authorization: Some(authorization),
            body: &[],
            json: false,
            timeout: SHORT_TIMEOUT,
        })
    }

    fn request(&self, method: Method, url: &str, authorized: bool, body: &[u8]) -> Response {
        self.unanswered.set(false);
        let Ok(url) = Url::parse(url) else {
            return sdk_refusal("not an address");
        };
        // The SDK takes the address from the stored account; the session goes to its server only.
        match api_path(&self.api, &url) {
            Some(path) if !path.starts_with("authentication/") => {}
            _ => return sdk_refusal("not an address of this account"),
        }
        match self.send(method, &url, authorized, body) {
            Ok(answer) if authorized && answer.status == 401 => {
                match self.renew() {
                    Ok(true) => {}
                    Ok(false) => return sdk_answer(answer),
                    // The request itself was refused, so it is not an unanswered one.
                    Err(failure) => return sdk_failure(failure),
                }
                let again = self.send(method, &url, authorized, body);
                if matches!(&again, Ok(answer) if answer.status == 401) {
                    self.ended.set(true);
                }
                self.finish(again)
            }
            sent => self.finish(sent),
        }
    }

    fn send(
        &self,
        method: Method,
        url: &Url,
        authorized: bool,
        body: &[u8],
    ) -> Result<Answer, NoAnswer> {
        // The SDK holds the token from its sign-in or restore, which a renewal has made stale.
        let authorization = authorized.then(|| format!("Token {}", self.tokens.borrow().access));
        self.send_to_server(&Request {
            method,
            url: url.clone(),
            authorization,
            body,
            json: false,
            timeout: TIMEOUT,
        })
    }

    /// A request of the core itself, answered in JSON. It has no body.
    pub(crate) fn ask(&self, method: Method, path: &str) -> Result<Answer, NoAnswer> {
        self.ask_json(method, path, &[])
    }

    pub(crate) fn ask_json(
        &self,
        method: Method,
        path: &str,
        body: &[u8],
    ) -> Result<Answer, NoAnswer> {
        self.ask_with_format(method, path, body, true)
    }

    pub(crate) fn forget_revoked_grant(&self) {
        let mut tokens = self.tokens.borrow_mut();
        if tokens.grant.take().is_some() {
            (self.store)(&tokens);
        }
    }

    // A settings 401 can mean a wrong code. Renewal would repeat the action.
    pub(crate) fn security_post(&self, path: &str, body: &[u8]) -> Result<Answer, NoAnswer> {
        let authorized = path != "authentication/login_challenge/";
        self.send(
            Method::Post,
            &self.api.join(path).expect("a relative path"),
            authorized,
            body,
        )
    }

    pub(crate) fn two_factor_status(&self) -> Result<Answer, NoAnswer> {
        self.ask_with_format(Method::Get, "authentication/mfa/status/", &[], false)
    }

    fn ask_with_format(
        &self,
        method: Method,
        path: &str,
        body: &[u8],
        json: bool,
    ) -> Result<Answer, NoAnswer> {
        let send = || {
            self.send_to_server(&Request {
                method,
                url: self.api.join(path).expect("a relative path"),
                authorization: Some(format!("Token {}", self.tokens.borrow().access)),
                body,
                json,
                timeout: SHORT_TIMEOUT,
            })
        };
        let answer = send()?;
        if answer.status != 401 || !self.renew()? {
            return Ok(answer);
        }
        let again = send()?;
        if again.status == 401 {
            self.ended.set(true);
        }
        Ok(again)
    }

    fn finish(&self, sent: Result<Answer, NoAnswer>) -> Response {
        match sent {
            Ok(answer) => {
                // A proxy in front of the server gives these without knowing what the server did.
                self.unanswered.set((500..=599).contains(&answer.status));
                if (400..=499).contains(&answer.status) {
                    *self.refusal.borrow_mut() = code_of(&answer);
                }
                sdk_answer(answer)
            }
            Err(failure) => {
                self.unanswered.set(failure == NoAnswer::Unanswered);
                sdk_failure(failure)
            }
        }
    }

    /// `Ok(false)` when the session has ended. After an error the grant is kept: without a clear
    /// answer the session may be fine.
    fn renew(&self) -> Result<bool, NoAnswer> {
        let grant = self.tokens.borrow().grant.clone();
        let Some(grant) = grant else {
            self.ended.set(true);
            return Ok(false);
        };
        let answer = self.post(
            "authentication/refresh_session/",
            format!("Refresh {grant}"),
        )?;
        let tokens = match answer.status {
            200 => Tokens::from_answer(&answer.body)
                .filter(|tokens| tokens.grant.is_some())
                .ok_or(NoAnswer::Unanswered)?,
            401 => {
                self.ended.set(true);
                Tokens {
                    grant: None,
                    ..self.tokens.borrow().clone()
                }
            }
            _ => return Err(NoAnswer::Unanswered),
        };
        (self.store)(&tokens);
        *self.tokens.borrow_mut() = tokens;
        Ok(!self.ended.get())
    }
}

/// What the SDK holds of a [`Session`].
pub(crate) struct SdkClient(pub(crate) Rc<Session>);

impl ClientImplementation for SdkClient {
    fn get(&self, url: &str, auth_token: Option<&str>) -> Response {
        self.0.request(Method::Get, url, auth_token.is_some(), &[])
    }

    fn post(&self, url: &str, auth_token: Option<&str>, body: Vec<u8>) -> Response {
        self.0
            .request(Method::Post, url, auth_token.is_some(), &body)
    }

    fn put(&self, url: &str, auth_token: Option<&str>, body: Vec<u8>) -> Response {
        self.0
            .request(Method::Put, url, auth_token.is_some(), &body)
    }

    fn patch(&self, url: &str, auth_token: Option<&str>, body: Vec<u8>) -> Response {
        self.0
            .request(Method::Patch, url, auth_token.is_some(), &body)
    }

    fn delete(&self, url: &str, auth_token: Option<&str>) -> Response {
        self.0
            .request(Method::Delete, url, auth_token.is_some(), &[])
    }
}

/// Answers from a list, and what was asked for.
#[cfg(test)]
pub(crate) mod script {
    use std::collections::VecDeque;

    use super::*;

    type Reply = Result<Answer, NoAnswer>;

    #[derive(Default)]
    pub(crate) struct Script {
        answers: RefCell<VecDeque<Reply>>,
        /// Method, path with query, and Authorization.
        pub(crate) asked: RefCell<Vec<(Method, String, String)>>,
        pub(crate) bodies: RefCell<Vec<Vec<u8>>>,
    }

    impl Script {
        pub(crate) fn new(answers: impl IntoIterator<Item = Reply>) -> Rc<Self> {
            Rc::new(Self {
                answers: RefCell::new(answers.into_iter().collect()),
                ..Self::default()
            })
        }

        pub(crate) fn paths(&self) -> Vec<String> {
            let asked = self.asked.borrow();
            asked.iter().map(|(_, path, _)| path.clone()).collect()
        }
    }

    /// The server does not take the session.
    pub(crate) fn refused() -> Reply {
        answer(401, &[("code", "authentication_failed")])
    }

    impl Http for Script {
        fn send(&self, request: &Request) -> Reply {
            if request
                .url
                .path()
                .starts_with("/api/v1/hosted-caldav/sources")
            {
                let native = ("X-SilentSuite-Native", "1");
                assert_eq!(request.calendar_header(), Some(native));
            } else {
                assert_eq!(request.calendar_header(), None);
            }
            let path = &request.url[url::Position::BeforePath..];
            self.asked.borrow_mut().push((
                request.method,
                path.to_owned(),
                request.authorization.clone().unwrap_or_default(),
            ));
            self.bodies.borrow_mut().push(request.body.to_vec());
            self.answers
                .borrow_mut()
                .pop_front()
                .expect("a request the script does not know")
        }
    }

    pub(crate) fn answer(status: u16, fields: &[(&str, &str)]) -> Reply {
        let fields: std::collections::BTreeMap<_, _> = fields.iter().copied().collect();
        Ok(Answer {
            status,
            body: rmp_serde::to_vec_named(&fields).unwrap(),
            retry_after: None,
        })
    }
}

#[cfg(test)]
mod tests {
    use super::script::{answer, refused, Script};
    use super::*;

    const ITEMS: &str = "https://sync.example.com/base/api/v1/collection/";
    const GRANT: &str = "grant-aaaaaaaaaaaaaaaaaaaa";
    const NEXT: &str = "grant-bbbbbbbbbbbbbbbbbbbb";

    type Stored = Rc<RefCell<Vec<(String, Option<String>)>>>;

    #[test]
    fn calendar_json_errors_are_distinct_from_proxy_errors() {
        use crate::admission::tests::json;
        let unavailable = json(404, r#"{"code":"not_found"}"#);
        let expired = json(401, r#"{"code":"unauthorized"}"#);
        let http = Script::new([expired, renewed(), unavailable, json(404, "<html/>")]);
        let session = Session::new(
            http,
            &Url::parse("https://sync.example.com/").unwrap(),
            Tokens {
                access: "first".to_owned(),
                grant: Some(GRANT.to_owned()),
            },
            Box::new(|_| {}),
        );
        let ask = || session.ask_json(Method::Post, "hosted-caldav/sources", b"{}");
        assert_eq!(ask().unwrap().status, 404);
        assert_eq!(ask().unwrap().status, 500);
    }

    fn session(http: &Rc<Script>, grant: Option<&str>) -> (Rc<Session>, Stored) {
        let stored = Stored::default();
        let keep = stored.clone();
        let session = Session::new(
            http.clone(),
            &Url::parse("https://sync.example.com/base/").unwrap(),
            Tokens {
                access: "first".to_owned(),
                grant: grant.map(str::to_owned),
            },
            Box::new(move |tokens| {
                let tokens = tokens.clone();
                keep.borrow_mut().push((tokens.access, tokens.grant));
            }),
        );
        (session, stored)
    }

    fn renewed() -> Result<Answer, NoAnswer> {
        answer(200, &[("token", "second"), ("refreshToken", NEXT)])
    }

    fn authorizations(http: &Script) -> Vec<String> {
        let asked = http.asked.borrow();
        asked.iter().map(|(_, _, sent)| sent.clone()).collect()
    }

    #[test]
    fn an_expired_session_is_renewed_once_and_the_request_sent_again() {
        let http = Script::new([refused(), renewed(), answer(200, &[]), answer(200, &[])]);
        let (session, stored) = session(&http, Some(GRANT));
        let client = SdkClient(session.clone());
        assert_eq!(client.post(ITEMS, Some("first"), vec![1, 2]).status(), 200);
        // The SDK still holds the old token; the next request carries the new one.
        assert_eq!(client.get(ITEMS, Some("first")).status(), 200);
        assert_eq!(
            http.paths()[1],
            "/base/api/v1/authentication/refresh_session/"
        );
        assert_eq!(
            authorizations(&http),
            [
                "Token first".to_owned(),
                format!("Refresh {GRANT}"),
                "Token second".to_owned(),
                "Token second".to_owned(),
            ]
        );
        assert_eq!(http.bodies.borrow()[2], [1, 2]);
        assert_eq!(
            *stored.borrow(),
            [("second".to_owned(), Some(NEXT.to_owned()))]
        );
        assert!(!session.has_ended());
    }

    #[test]
    fn a_refused_renewal_ends_the_session() {
        let http = Script::new([refused(), refused(), refused()]);
        let (session, stored) = session(&http, Some(GRANT));
        let client = SdkClient(session.clone());
        assert_eq!(client.get(ITEMS, Some("first")).status(), 401);
        assert!(session.has_ended());
        assert_eq!(*stored.borrow(), [("first".to_owned(), None)]);
        // A used grant is not tried again.
        assert_eq!(client.get(ITEMS, Some("first")).status(), 401);
        assert_eq!(http.asked.borrow().len(), 3);
    }

    #[test]
    fn a_renewal_without_a_clear_answer_keeps_the_grant() {
        for unclear in [
            Err(NoAnswer::NotSent),
            Err(NoAnswer::Unanswered),
            answer(503, &[]),
            // Not from the server.
            answer(401, &[]),
            answer(200, &[("token", "second")]),
        ] {
            let http = Script::new([refused(), unclear, refused(), renewed(), answer(200, &[])]);
            let (session, stored) = session(&http, Some(GRANT));
            let client = SdkClient(session.clone());
            let failed = client.put(ITEMS, Some("first"), vec![]);
            assert!(matches!(failed.as_result(), Err(SdkError::Connection(_))));
            // The server refused the write itself, so nothing was saved.
            assert!(!session.last_was_unanswered());
            assert!(!session.has_ended());
            assert!(stored.borrow().is_empty());
            assert_eq!(client.get(ITEMS, Some("first")).status(), 200);
        }
    }

    #[test]
    fn a_session_without_a_grant_ends_at_the_first_refusal() {
        let http = Script::new([refused()]);
        let (session, _) = session(&http, None);
        assert_eq!(
            SdkClient(session.clone())
                .get(ITEMS, Some("first"))
                .status(),
            401
        );
        assert!(session.has_ended());
    }

    #[test]
    fn a_request_without_an_answer_is_told_from_one_not_sent() {
        let http = Script::new([
            Err(NoAnswer::Unanswered),
            Err(NoAnswer::NotSent),
            answer(502, &[]),
            answer(409, &[("code", "wrong_etag")]),
        ]);
        let (session, _) = session(&http, None);
        let client = SdkClient(session.clone());
        let mut unanswered = Vec::new();
        for _ in 0..4 {
            client.post(ITEMS, Some("first"), vec![]);
            unanswered.push(session.last_was_unanswered());
        }
        assert_eq!(unanswered, [true, false, true, false]);
    }

    #[test]
    fn what_only_the_server_can_know_is_not_taken_from_a_proxy() {
        for status in [401, 404, 409] {
            let http = Script::new([answer(status, &[])]);
            let (session, stored) = session(&http, Some(GRANT));
            let answer = SdkClient(session.clone()).put(ITEMS, Some("first"), vec![]);
            assert!(matches!(
                answer.error_for_status(),
                Err(SdkError::ServerError(_))
            ));
            assert!(session.last_was_unanswered() && !session.has_ended());
            // The session is not renewed either.
            assert_eq!(http.asked.borrow().len(), 1);
            assert!(stored.borrow().is_empty());
        }
        let http = Script::new([refused(), renewed(), answer(401, &[])]);
        let (session, _) = session(&http, Some(GRANT));
        let answer = SdkClient(session.clone()).get(ITEMS, Some("first"));
        assert!(matches!(
            answer.error_for_status(),
            Err(SdkError::ServerError(_))
        ));
        assert!(!session.has_ended());
    }

    #[test]
    fn the_session_goes_to_its_own_server_only() {
        let http = Script::new([]);
        let (session, _) = session(&http, Some(GRANT));
        let client = SdkClient(session);
        for url in [
            "https://other.example.com/base/api/v1/collection/",
            // The SDK's own default.
            "https://api.etebase.com/api/v1/collection/",
            "https://sync.example.com:8443/base/api/v1/collection/",
            "http://sync.example.com/base/api/v1/collection/",
            "https://sync.example.com/api/v1/collection/",
            "https://sync.example.com/base/api/v1/../../elsewhere/",
            "https://sync.example.com/base/api/v1/authentication/signup/",
            "nonsense",
        ] {
            assert!(client.get(url, Some("first")).as_result().is_err(), "{url}");
        }
        assert!(http.asked.borrow().is_empty());
    }

    #[test]
    fn signing_out_uses_the_grant() {
        let http = Script::new([answer(204, &[])]);
        let (session, _) = session(&http, Some(GRANT));
        session.log_out();
        assert_eq!(http.paths(), ["/base/api/v1/authentication/logout/"]);
        assert_eq!(authorizations(&http), [format!("Refresh {GRANT}")]);
    }

    #[test]
    fn logout_confirms_the_session_when_only_the_grant_was_revoked() {
        let http = Script::new([refused(), answer(204, &[])]);
        let (current, _) = session(&http, Some(GRANT));
        assert!(current.log_out());
        assert_eq!(
            authorizations(&http),
            [format!("Refresh {GRANT}"), "Token first".to_owned()]
        );
        let http = Script::new([refused(), refused()]);
        let (current, _) = session(&http, Some(GRANT));
        assert!(current.log_out());
        let http = Script::new([refused(), answer(503, &[])]);
        let (current, _) = session(&http, Some(GRANT));
        assert!(!current.log_out());

        let http = Script::new([answer(204, &[])]);
        let (current, stored) = session(&http, Some(GRANT));
        current.forget_revoked_grant();
        assert_eq!(*stored.borrow(), [("first".to_owned(), None)]);
        assert!(current.log_out());
        assert_eq!(authorizations(&http), ["Token first"]);
    }

    #[test]
    fn only_the_server_says_that_a_session_was_over() {
        for (answer, is_over) in [(refused(), true), (answer(401, &[]), false)] {
            let (session, _) = session(&Script::new([answer]), None);
            assert_eq!(session.log_out(), is_over);
        }
    }
}
