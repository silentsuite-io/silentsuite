//! Signing in, with a second step for accounts with two-factor authentication.
//!
//! The SDK signs in with one call and knows no second step. So a sign-in that needs a code ends
//! there, and [`SignIn::confirm`] exchanges the code itself and then lets the SDK sign in again
//! with the server's answers from both steps. No request is sent for that.

mod signup;

use std::cell::RefCell;
use std::rc::Rc;
use std::time::{Duration, Instant};

use etebase::http_custom_client::{ClientImplementation, Response};
use etebase::{Account, Client};
use serde::{Deserialize, Serialize};
use serde_bytes::ByteBuf;
use url::Url;

use crate::admission::Admission;
use crate::server::{Hosted, Server};
use crate::transport::{
    api_path, api_root, decode, sdk_answer, sdk_failure, sdk_refusal, Answer, Http, Method,
    NoAnswer, Request, SdkClient, Session, Tokens,
};
use crate::types::{CoreError, SignInStep, TwoFactorMethod};
use crate::{contained, Result};

const TIMEOUT: Duration = Duration::from_secs(30);
/// The server's limits for one sign-in that waits for a code.
const CODE_LIFETIME: Duration = Duration::from_secs(5 * 60);
const CODE_ATTEMPTS: u32 = 5;

const LOGIN_CHALLENGE: &str = "authentication/login_challenge/";
const LOGIN: &str = "authentication/login/";
const VERIFY: &str = "authentication/mfa/verify/";

/// Everything needed to open the account again. All of it is secret.
pub(crate) struct SignedIn {
    pub(crate) server: Server,
    /// As the server spells it, which can differ from what the user typed.
    pub(crate) username: String,
    /// The SDK's account, with its keys.
    pub(crate) account: String,
    pub(crate) tokens: Tokens,
    /// `None` for a self-hosted server, and until Billing has admitted the account.
    pub(crate) admission: Option<Admission>,
    /// When that was, in milliseconds since 1970.
    pub(crate) admitted_at: Option<i64>,
}

/// A [`SignedIn`] in the app's secret store.
#[derive(Serialize, Deserialize)]
struct Secret {
    version: u8,
    server: String,
    username: String,
    account: String,
    access: String,
    grant: Option<String>,
    admission: Option<Admission>,
    /// Missing in what an older app has stored.
    #[serde(default)]
    admitted_at: Option<i64>,
}

const SECRET_VERSION: u8 = 1;

impl SignedIn {
    pub(crate) fn to_secret(&self) -> Vec<u8> {
        rmp_serde::to_vec_named(&Secret {
            version: SECRET_VERSION,
            server: self.server.url.to_string(),
            username: self.username.clone(),
            account: self.account.clone(),
            access: self.tokens.access.clone(),
            grant: self.tokens.grant.clone(),
            admission: self.admission,
            admitted_at: self.admitted_at,
        })
        .expect("strings can be encoded")
    }

    pub(crate) fn from_secret(secret: &[u8], hosted: &Hosted) -> Option<Self> {
        let secret: Secret = decode(secret)?;
        if secret.version != SECRET_VERSION {
            return None;
        }
        Some(Self {
            server: Server::parse(&secret.server, false, hosted).ok()?,
            username: secret.username,
            account: secret.account,
            tokens: Tokens {
                access: secret.access,
                grant: secret.grant,
            },
            admission: secret.admission,
            admitted_at: secret.admitted_at,
        })
    }

    /// `store` keeps renewed tokens.
    pub(crate) fn open(
        &self,
        http: Rc<dyn Http>,
        store: Box<dyn Fn(&Tokens)>,
    ) -> Result<(Account, Rc<Session>)> {
        let session = Session::new(http, &self.server.url, self.tokens.clone(), store);
        let client = Client::new_with_impl(
            self.server.url.as_str(),
            Box::new(SdkClient(session.clone())),
        );
        let account = client
            .and_then(|client| Account::restore(client, &self.account, None))
            .map_err(|_| internal("the stored account cannot be read"))?;
        Ok((account, session))
    }
}

/// A sign-in that waits for a code. It holds the password until then.
struct Waiting {
    server: Server,
    username: String,
    password: String,
    challenge: Answer,
    mfa_token: String,
    since: Instant,
    wrong_codes: u32,
}

pub(crate) struct SignIn {
    http: Rc<dyn Http>,
    waiting: Option<Waiting>,
    /// Set when the last step finished the sign-in.
    done: Option<SignedIn>,
}

impl SignIn {
    pub(crate) fn new(http: Rc<dyn Http>) -> Self {
        Self {
            http,
            waiting: None,
            done: None,
        }
    }

    pub(crate) fn cancel(&mut self) {
        self.waiting = None;
        self.done = None;
    }

    pub(crate) fn take(&mut self) -> Option<SignedIn> {
        self.done.take()
    }

    pub(crate) fn start(
        &mut self,
        server: Server,
        username: String,
        password: String,
    ) -> Result<SignInStep> {
        self.cancel();
        let exchange = Exchange::new(self.http.clone(), &server.url, None);
        let result = exchange.sign_in(&server, &username, &password);
        if let Some((challenge, mfa_token)) = exchange.second_step() {
            self.waiting = Some(Waiting {
                server,
                username,
                password,
                challenge,
                mfa_token,
                since: Instant::now(),
                wrong_codes: 0,
            });
            return Ok(SignInStep::TwoFactorNeeded);
        }
        self.done = Some(result?);
        Ok(SignInStep::Done)
    }

    /// After a wrong code, or without an answer from the server, the sign-in still waits.
    pub(crate) fn confirm(&mut self, method: TwoFactorMethod, code: &str) -> Result<()> {
        let mut waiting = self.waiting.take().ok_or(CoreError::NoSignInWaiting)?;
        if waiting.since.elapsed() >= CODE_LIFETIME {
            return Err(CoreError::NoSignInWaiting);
        }
        let answer = match self.verify(&waiting, method, code.trim()) {
            Ok(answer) => answer,
            Err(failure) => {
                self.waiting = Some(waiting);
                return Err(unreachable(failure));
            }
        };
        match (answer.status, error_of(&answer).code.as_deref()) {
            (200, _) => {
                let recorded = (waiting.challenge.clone(), answer);
                let exchange =
                    Exchange::new(self.http.clone(), &waiting.server.url, Some(recorded));
                self.done = Some(exchange.sign_in(
                    &waiting.server,
                    &waiting.username,
                    &waiting.password,
                )?);
                Ok(())
            }
            (401, Some("mfa_invalid_code")) => {
                waiting.wrong_codes += 1;
                if waiting.wrong_codes >= CODE_ATTEMPTS {
                    return Err(CoreError::TooManyAttempts {
                        retry_after_seconds: None,
                    });
                }
                self.waiting = Some(waiting);
                Err(CoreError::WrongTwoFactorCode)
            }
            (401, _) => Err(CoreError::NoSignInWaiting),
            (503, _) => {
                self.waiting = Some(waiting);
                Err(refused(&answer))
            }
            _ => Err(refused(&answer)),
        }
    }

    fn verify(
        &self,
        waiting: &Waiting,
        method: TwoFactorMethod,
        code: &str,
    ) -> std::result::Result<Answer, NoAnswer> {
        #[derive(Serialize)]
        #[serde(rename_all = "camelCase")]
        struct Body<'a> {
            mfa_token: &'a str,
            method: &'a str,
            code: &'a str,
        }
        let body = rmp_serde::to_vec_named(&Body {
            mfa_token: &waiting.mfa_token,
            method: match method {
                TwoFactorMethod::AuthenticatorCode => "totp",
                TwoFactorMethod::RecoveryCode => "recovery",
            },
            code,
        })
        .expect("strings can be encoded");
        let api = api_root(&waiting.server.url);
        self.http.send(&Request {
            method: Method::Post,
            url: api.join(VERIFY).expect("a relative path"),
            authorization: None,
            body: &body,
            json: false,
            timeout: TIMEOUT,
        })
    }
}

fn internal(detail: &str) -> CoreError {
    CoreError::Internal {
        detail: detail.to_owned(),
    }
}

fn unreachable(failure: NoAnswer) -> CoreError {
    CoreError::ServerUnreachable {
        detail: match failure {
            NoAnswer::NotSent => "the server cannot be reached",
            NoAnswer::Unanswered => "the server did not answer",
        }
        .to_owned(),
    }
}

/// The error for an answer other than 200. The server's own text is left out: a self-hosted
/// server, or a proxy in front of it, can put anything there.
fn refused(answer: &Answer) -> CoreError {
    match answer.status {
        401 => CoreError::WrongCredentials,
        404 | 405 => not_a_server(),
        429 => CoreError::TooManyAttempts {
            retry_after_seconds: answer.retry_after,
        },
        status => CoreError::ServerUnreachable {
            detail: format!("HTTP {status}"),
        },
    }
}

fn not_a_server() -> CoreError {
    CoreError::InvalidServer {
        detail: "no SilentSuite server at this address".to_owned(),
    }
}

#[derive(Default, Deserialize)]
#[serde(rename_all = "camelCase")]
struct ErrorBody {
    #[serde(default)]
    code: Option<String>,
    #[serde(default)]
    mfa_token: Option<String>,
}

fn error_of(answer: &Answer) -> ErrorBody {
    decode(&answer.body).unwrap_or_default()
}

/// What the SDK's sign-in sent and got.
struct Exchange {
    http: Rc<dyn Http>,
    api: Url,
    /// Answers from before, for the login challenge and the login.
    recorded: Option<(Answer, Answer)>,
    seen: RefCell<Seen>,
}

#[derive(Default)]
struct Seen {
    challenge: Option<Answer>,
    mfa_token: Option<String>,
    login: Option<(Tokens, String)>,
    failure: Option<CoreError>,
}

impl Exchange {
    fn new(http: Rc<dyn Http>, server: &Url, recorded: Option<(Answer, Answer)>) -> Rc<Self> {
        Rc::new(Self {
            http,
            api: api_root(server),
            recorded,
            seen: RefCell::default(),
        })
    }

    fn second_step(&self) -> Option<(Answer, String)> {
        let mut seen = self.seen.borrow_mut();
        let token = seen.mfa_token.take()?;
        Some((seen.challenge.take()?, token))
    }

    fn sign_in(
        self: &Rc<Self>,
        server: &Server,
        username: &str,
        password: &str,
    ) -> Result<SignedIn> {
        let account = contained(|| {
            Client::new_with_impl(server.url.as_str(), Box::new(LoginClient(self.clone())))
                .and_then(|client| Account::login(client, username, password))
                .and_then(|account| account.save(None))
        });
        let mut seen = self.seen.borrow_mut();
        if let Some(failure) = seen.failure.take() {
            return Err(failure);
        }
        // The SDK's error can hold text from the server.
        let account = account
            .and_then(std::result::Result::ok)
            .ok_or_else(|| internal("the sign-in answer cannot be used"))?;
        let (tokens, username) = seen.login.take().ok_or_else(not_a_server)?;
        Ok(SignedIn {
            server: server.clone(),
            username,
            account,
            tokens,
            admission: None,
            admitted_at: None,
        })
    }

    fn post(&self, url: &str, body: &[u8]) -> Response {
        let url = Url::parse(url).ok();
        let path = url.as_ref().and_then(|url| api_path(&self.api, url));
        // The SDK creates an account when the server says that the user has none. Signing in must
        // never do that, so only these two requests get out.
        let sent = match path {
            Some(LOGIN_CHALLENGE) => self.challenge(body),
            Some(LOGIN) => self.login(body),
            _ => return sdk_refusal("signing in sends nothing else"),
        };
        match sent {
            Ok(answer) => sdk_answer(answer),
            Err(failure) => {
                self.fail(unreachable(failure));
                sdk_failure(failure)
            }
        }
    }

    fn challenge(&self, body: &[u8]) -> std::result::Result<Answer, NoAnswer> {
        #[derive(Deserialize)]
        struct Challenge {
            salt: ByteBuf,
        }
        let mut answer = match &self.recorded {
            Some((challenge, _)) => challenge.clone(),
            None => self.send(LOGIN_CHALLENGE, body)?,
        };
        if answer.status != 200 {
            self.fail(refused(&answer));
        } else if decode(&answer.body).is_some_and(|body: Challenge| body.salt.len() >= 16) {
            self.seen.borrow_mut().challenge = Some(answer.clone());
        } else {
            // The SDK panics on a shorter salt, so it must not see this answer.
            self.fail(not_a_server());
            answer.body.clear();
        }
        Ok(answer)
    }

    fn login(&self, body: &[u8]) -> std::result::Result<Answer, NoAnswer> {
        #[derive(Deserialize)]
        struct Login {
            user: User,
        }
        #[derive(Deserialize)]
        struct User {
            username: String,
        }
        let answer = match &self.recorded {
            Some((_, login)) => login.clone(),
            // Asks for a session that can be renewed. A server without renewal ignores it.
            None => self.send(&format!("{LOGIN}?refreshable=true"), body)?,
        };
        if answer.status == 200 {
            let tokens = Tokens::from_answer(&answer.body);
            let login: Option<Login> = decode(&answer.body);
            match tokens.zip(login) {
                Some((tokens, login)) => {
                    self.seen.borrow_mut().login = Some((tokens, login.user.username));
                }
                None => self.fail(not_a_server()),
            }
            return Ok(answer);
        }
        let error = error_of(&answer);
        match (error.code.as_deref(), error.mfa_token) {
            (Some("mfa_required"), Some(token)) if answer.status == 401 => {
                self.seen.borrow_mut().mfa_token = Some(token);
            }
            _ => self.fail(refused(&answer)),
        }
        Ok(answer)
    }

    fn send(&self, path: &str, body: &[u8]) -> std::result::Result<Answer, NoAnswer> {
        self.http.send(&Request {
            method: Method::Post,
            url: self.api.join(path).expect("a relative path"),
            authorization: None,
            body,
            json: false,
            timeout: TIMEOUT,
        })
    }

    fn fail(&self, error: CoreError) {
        self.seen.borrow_mut().failure = Some(error);
    }
}

struct LoginClient(Rc<Exchange>);

impl LoginClient {
    fn refuse(&self) -> Response {
        sdk_refusal("signing in sends nothing else")
    }
}

impl ClientImplementation for LoginClient {
    fn get(&self, _: &str, _: Option<&str>) -> Response {
        self.refuse()
    }

    fn post(&self, url: &str, _: Option<&str>, body: Vec<u8>) -> Response {
        self.0.post(url, &body)
    }

    fn put(&self, _: &str, _: Option<&str>, _: Vec<u8>) -> Response {
        self.refuse()
    }

    fn patch(&self, _: &str, _: Option<&str>, _: Vec<u8>) -> Response {
        self.refuse()
    }

    fn delete(&self, _: &str, _: Option<&str>) -> Response {
        self.refuse()
    }
}

#[cfg(test)]
pub(crate) mod tests {
    use std::collections::hash_map::RandomState;
    use std::hash::{BuildHasher, Hasher};
    use std::sync::LazyLock;

    use etebase::test_helpers::crypto::{derive_key, CryptoManager};

    use super::*;
    use crate::transport::script::{answer, Script};

    /// Not constants, which a code scan takes for real secrets.
    pub(crate) static PASSWORD: LazyLock<String> = LazyLock::new(|| random().to_string());
    pub(crate) static SALT: LazyLock<Vec<u8>> = LazyLock::new(|| random().to_le_bytes().repeat(4));
    const GRANT: &str = "grant-aaaaaaaaaaaaaaaaaaaa";

    pub(crate) type Reply = std::result::Result<Answer, NoAnswer>;

    fn random() -> u64 {
        RandomState::new().build_hasher().finish()
    }

    pub(crate) fn encoded(status: u16, body: &impl Serialize) -> Reply {
        Ok(Answer {
            status,
            body: rmp_serde::to_vec_named(body).unwrap(),
            retry_after: None,
        })
    }

    pub(crate) fn challenge(salt: &[u8]) -> Reply {
        #[derive(Serialize)]
        struct Body {
            challenge: ByteBuf,
            salt: ByteBuf,
            version: u8,
        }
        encoded(
            200,
            &Body {
                challenge: ByteBuf::from([1; 16]),
                salt: ByteBuf::from(salt),
                version: 1,
            },
        )
    }

    /// The answer of a server that has an account with [`PASSWORD`].
    pub(crate) fn login() -> Reply {
        etebase::init().unwrap();
        let key: [u8; 32] = derive_key(&SALT, &PASSWORD).unwrap().try_into().unwrap();
        let main = CryptoManager::new(&key, b"Main    ", 1).unwrap();
        login_with(main.encrypt(&[3; 64], None).unwrap())
    }

    fn login_with(encrypted_content: Vec<u8>) -> Reply {
        #[derive(Serialize)]
        #[serde(rename_all = "camelCase")]
        struct Body {
            token: &'static str,
            refresh_token: &'static str,
            user: User,
        }
        #[derive(Serialize)]
        #[serde(rename_all = "camelCase")]
        struct User {
            username: &'static str,
            email: &'static str,
            pubkey: ByteBuf,
            encrypted_content: ByteBuf,
        }
        encoded(
            200,
            &Body {
                token: "first",
                refresh_token: GRANT,
                user: User {
                    username: "ada",
                    email: "ada@example.com",
                    pubkey: ByteBuf::from([2; 32]),
                    encrypted_content: ByteBuf::from(encrypted_content),
                },
            },
        )
    }

    fn mfa_required() -> Reply {
        answer(401, &[("code", "mfa_required"), ("mfaToken", "pending")])
    }

    fn wrong_code() -> Reply {
        answer(401, &[("code", "mfa_invalid_code")])
    }

    fn start(http: &Rc<Script>) -> (SignIn, Result<SignInStep>) {
        let server = Server::parse("https://sync.example.com", false, &Hosted::default()).unwrap();
        let mut sign_in = SignIn::new(http.clone());
        let step = sign_in.start(server, "Ada".to_owned(), PASSWORD.clone());
        (sign_in, step)
    }

    fn confirm(sign_in: &mut SignIn) -> Result<()> {
        sign_in.confirm(TwoFactorMethod::AuthenticatorCode, " 123456 ")
    }

    #[test]
    fn a_sign_in_gives_an_account_that_opens() {
        let http = Script::new([challenge(&SALT), login(), answer(200, &[])]);
        let (mut sign_in, step) = start(&http);
        assert_eq!(step, Ok(SignInStep::Done));
        let signed_in = sign_in.take().unwrap();
        assert_eq!(signed_in.username, "ada");
        assert_eq!(signed_in.tokens.access, "first");
        assert_eq!(signed_in.tokens.grant.as_deref(), Some(GRANT));
        let (_account, session) = signed_in.open(http.clone(), Box::new(|_| {})).unwrap();
        session.log_out();
        assert_eq!(
            http.paths(),
            [
                "/api/v1/authentication/login_challenge/",
                "/api/v1/authentication/login/?refreshable=true",
                "/api/v1/authentication/logout/",
            ]
        );
    }

    #[test]
    fn a_code_finishes_the_sign_in_after_a_wrong_one() {
        let http = Script::new([
            challenge(&SALT),
            mfa_required(),
            wrong_code(),
            Err(NoAnswer::NotSent),
            login(),
        ]);
        let (mut sign_in, step) = start(&http);
        assert_eq!(step, Ok(SignInStep::TwoFactorNeeded));
        assert!(sign_in.take().is_none());
        assert_eq!(confirm(&mut sign_in), Err(CoreError::WrongTwoFactorCode));
        assert!(matches!(
            confirm(&mut sign_in),
            Err(CoreError::ServerUnreachable { .. })
        ));
        assert_eq!(confirm(&mut sign_in), Ok(()));
        assert_eq!(sign_in.take().unwrap().username, "ada");
        // The password proof was sent once, and each code once.
        assert_eq!(http.paths().len(), 5);
        let sent: std::collections::BTreeMap<String, String> =
            decode(&http.bodies.borrow()[4]).unwrap();
        assert_eq!(sent["mfaToken"], "pending");
        assert_eq!(sent["method"], "totp");
        assert_eq!(sent["code"], "123456");
        assert_eq!(confirm(&mut sign_in), Err(CoreError::NoSignInWaiting));
    }

    #[test]
    fn five_wrong_codes_end_the_sign_in() {
        let answers = [challenge(&SALT), mfa_required()].into_iter();
        let http = Script::new(answers.chain((0..5).map(|_| wrong_code())));
        let (mut sign_in, _) = start(&http);
        for _ in 0..4 {
            assert_eq!(confirm(&mut sign_in), Err(CoreError::WrongTwoFactorCode));
        }
        let ended = CoreError::TooManyAttempts {
            retry_after_seconds: None,
        };
        assert_eq!(confirm(&mut sign_in), Err(ended));
        assert_eq!(confirm(&mut sign_in), Err(CoreError::NoSignInWaiting));
    }

    #[test]
    fn signing_in_never_creates_an_account() {
        // The answer on which the SDK signs up.
        let unknown = answer(401, &[("detail", "User not properly init")]);
        let http = Script::new([unknown]);
        let (_, step) = start(&http);
        assert_eq!(step, Err(CoreError::WrongCredentials));
        assert_eq!(http.paths(), ["/api/v1/authentication/login_challenge/"]);
    }

    #[test]
    fn a_sign_in_goes_to_the_chosen_server_only() {
        let http = Script::new([]);
        let server = Url::parse("https://sync.example.com/").unwrap();
        let exchange = Exchange::new(http.clone(), &server, None);
        for other in ["https://api.etebase.com", "https://other.example.com"] {
            let url = format!("{other}/api/v1/authentication/login/");
            assert!(exchange.post(&url, &[]).as_result().is_err());
        }
        assert!(http.asked.borrow().is_empty());
    }

    /// The SDK panics on it.
    #[test]
    fn keys_that_are_cut_short_are_an_error() {
        let http = Script::new([challenge(&SALT), login_with(vec![1; 5])]);
        let (mut sign_in, step) = start(&http);
        assert!(matches!(step, Err(CoreError::Internal { .. })));
        assert!(sign_in.take().is_none());
    }

    #[test]
    fn answers_that_are_not_a_sign_in_are_told_apart() {
        let limited = Ok(Answer {
            status: 429,
            body: Vec::new(),
            retry_after: Some(90),
        });
        let too_many = CoreError::TooManyAttempts {
            retry_after_seconds: Some(90),
        };
        let down = CoreError::ServerUnreachable {
            detail: "HTTP 503".to_owned(),
        };
        for (replies, error) in [
            (vec![limited], too_many),
            (vec![answer(503, &[])], down),
            (vec![answer(404, &[])], not_a_server()),
            (vec![answer(200, &[("a", "page")])], not_a_server()),
            (vec![challenge(&random().to_le_bytes())], not_a_server()),
            (vec![Err(NoAnswer::NotSent)], unreachable(NoAnswer::NotSent)),
            (
                vec![challenge(&SALT), answer(401, &[])],
                CoreError::WrongCredentials,
            ),
        ] {
            assert_eq!(start(&Script::new(replies)).1, Err(error));
        }
    }
}
