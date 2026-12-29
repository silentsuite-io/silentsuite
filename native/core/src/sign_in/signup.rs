//! Explicit registration on an open, self-hosted server. Ordinary sign-in
//! must never use this client, even when the SDK suggests creating a user.

use super::*;
use crate::types::Registration;
use std::cell::Cell;

impl SignIn {
    pub(crate) fn register(&mut self, server: Server, email: &str, password: &str) -> Registration {
        self.cancel();
        if server.hosted {
            return Registration::Restricted;
        }
        let exchange = Exchange::new(self.http.clone(), &server.url, None);
        let outcome = Rc::new(Cell::new(Registration::NotSent));
        let client = SignupClient {
            exchange: exchange.clone(),
            email: email.to_owned(),
            outcome: outcome.clone(),
            attempted: Cell::new(false),
        };
        let saved = contained(|| {
            Client::new_with_impl(server.url.as_str(), Box::new(client))
                .and_then(|client| {
                    let user = etebase::User::new(email, email);
                    Account::signup(client, &user, password)
                })
                .and_then(|account| account.save(None))
        });
        if let (Some(Ok(account)), Some((tokens, username))) =
            (saved, exchange.seen.borrow_mut().login.take())
        {
            self.done = Some(SignedIn {
                server,
                username,
                account,
                tokens,
                admission: None,
                admitted_at: None,
            });
            return Registration::SignedIn;
        }
        outcome.get()
    }
}

struct SignupClient {
    exchange: Rc<Exchange>,
    email: String,
    outcome: Rc<Cell<Registration>>,
    attempted: Cell<bool>,
}

impl ClientImplementation for SignupClient {
    fn post(&self, url: &str, auth: Option<&str>, body: Vec<u8>) -> Response {
        const PATH: &str = "authentication/signup/";
        let target = self.exchange.api.join(PATH).expect("a relative path");
        if auth.is_some() || url != target.as_str() || self.attempted.replace(true) {
            return sdk_refusal("unexpected registration request");
        }
        // A lost response can mean that the account already exists.
        self.outcome.set(Registration::Unconfirmed);
        let answer = match self.exchange.send(PATH, &body) {
            Ok(answer) => answer,
            Err(error) => {
                if matches!(error, NoAnswer::NotSent) {
                    self.outcome.set(Registration::NotSent);
                }
                return sdk_failure(error);
            }
        };
        match answer.status {
            200 | 201 => {
                #[derive(Deserialize)]
                struct Reply {
                    user: Identity,
                }
                #[derive(Deserialize)]
                struct Identity {
                    username: String,
                }
                let identity: Option<Reply> = decode(&answer.body);
                if let Some((tokens, reply)) = Tokens::from_answer(&answer.body).zip(identity) {
                    if reply.user.username == self.email {
                        self.exchange.seen.borrow_mut().login = Some((tokens, reply.user.username));
                        self.outcome.set(Registration::SignInRequired);
                    }
                }
            }
            403 => self.outcome.set(Registration::Restricted),
            400 | 409 | 422 | 429 => self.outcome.set(Registration::Refused),
            _ => {}
        }
        sdk_answer(answer)
    }

    fn get(&self, _: &str, _: Option<&str>) -> Response {
        sdk_refusal("registration only")
    }

    fn put(&self, _: &str, _: Option<&str>, _: Vec<u8>) -> Response {
        sdk_refusal("registration only")
    }

    fn patch(&self, _: &str, _: Option<&str>, _: Vec<u8>) -> Response {
        sdk_refusal("registration only")
    }

    fn delete(&self, _: &str, _: Option<&str>) -> Response {
        sdk_refusal("registration only")
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::transport::script::{answer, Script};

    #[test]
    fn only_a_matching_registration_reply_confirms_creation() {
        let email = "ada@example.test";
        let url = Url::parse("https://sync.example.com/").unwrap();
        for (name, confirmed) in [(email, true), ("other@example.test", false), ("", false)] {
            let body = serde_json::json!({"token": "test", "user": {"username": name}});
            let http = Script::new([super::super::tests::encoded(201, &body)]);
            let signup = SignupClient {
                exchange: Exchange::new(http.clone(), &url, None),
                email: email.to_owned(),
                outcome: Rc::new(Cell::new(Registration::NotSent)),
                attempted: Cell::new(false),
            };
            let path = "https://sync.example.com/api/v1/authentication/signup/";
            let _ = signup.post(path, None, vec![]);
            assert_eq!(signup.exchange.seen.borrow().login.is_some(), confirmed);
            let expected = if confirmed {
                Registration::SignInRequired
            } else {
                Registration::Unconfirmed
            };
            assert_eq!(signup.outcome.get(), expected);
        }
    }

    #[test]
    fn registration_sends_only_one_request_even_after_a_lost_reply() {
        let http = Script::new([Err(NoAnswer::Unanswered)]);
        let url = Url::parse("https://sync.example.com/team/").unwrap();
        let signup = SignupClient {
            exchange: Exchange::new(http.clone(), &url, None),
            email: "ada@example.test".to_owned(),
            outcome: Rc::new(Cell::new(Registration::NotSent)),
            attempted: Cell::new(false),
        };
        let path = "https://sync.example.com/team/api/v1/authentication/signup/";
        for bad in [
            "https://other.example.com/team/api/v1/authentication/signup/",
            "https://sync.example.com/api/v1/authentication/signup/",
            "https://sync.example.com/team/api/v1/authentication/login/",
        ] {
            assert!(signup.post(bad, None, vec![]).as_result().is_err());
        }
        assert!(http.asked.borrow().is_empty());
        for _ in 0..2 {
            assert!(signup.post(path, None, vec![]).as_result().is_err());
            assert_eq!(signup.outcome.get(), Registration::Unconfirmed);
        }
        assert_eq!(http.paths(), ["/team/api/v1/authentication/signup/"]);
    }

    #[test]
    fn an_installation_grant_is_left_to_the_servers_own_page() {
        let http = Script::new([answer(403, &[])]);
        let mut sign_in = SignIn::new(http.clone());
        let hosted = Hosted::default();
        for url in [
            "https://server.silentsuite.io./",
            "https://sync.example.com/",
        ] {
            let server = Server::parse(url, false, &hosted).unwrap();
            let password = &super::super::tests::PASSWORD;
            let result = sign_in.register(server, "ada@example.test", password);
            assert_eq!(result, Registration::Restricted);
            assert!(sign_in.take().is_none());
        }
        assert_eq!(http.paths(), ["/api/v1/authentication/signup/"]);
    }
}
