//! Which servers the app may talk to, and whether one is the hosted service.

use url::Url;

use crate::types::{CoreError, ServerChoice};
use crate::Result;

/// The hosted service. Only tests use other addresses than the default ones.
#[derive(Clone)]
pub(crate) struct Hosted {
    pub(crate) sync: Url,
    pub(crate) billing: Url,
}

impl Default for Hosted {
    fn default() -> Self {
        let url = |address| Url::parse(address).expect("a valid address");
        Self {
            sync: url("https://server.silentsuite.io/"),
            billing: url("https://api.silentsuite.io/"),
        }
    }
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) struct Server {
    /// Ends with a slash and may have a path, for a server behind a reverse proxy.
    pub(crate) url: Url,
    pub(crate) hosted: bool,
}

impl Server {
    /// Only HTTPS. This is stricter than the web app's desktop build on purpose: the address and
    /// the session would otherwise cross the network in the clear.
    pub(crate) fn choose(choice: &ServerChoice, hosted: &Hosted) -> Result<Self> {
        match choice {
            ServerChoice::Hosted => Self::parse(hosted.sync.as_str(), false, hosted),
            ServerChoice::SelfHosted { url } => Self::parse(url, false, hosted),
        }
    }

    /// `loopback_http` is for tests against a server on this machine.
    pub(crate) fn parse(address: &str, loopback_http: bool, hosted: &Hosted) -> Result<Self> {
        let refuse = |detail: &str| CoreError::InvalidServer {
            detail: detail.to_owned(),
        };
        let mut url = Url::parse(address.trim()).map_err(|_| refuse("not a web address"))?;
        let host = url
            .host_str()
            .ok_or_else(|| refuse("the address has no host"))?;
        let loopback = matches!(host, "127.0.0.1" | "[::1]" | "localhost");
        if url.scheme() != "https" && !(loopback_http && loopback && url.scheme() == "http") {
            return Err(refuse("the address must start with https://"));
        }
        if !url.username().is_empty()
            || url.password().is_some()
            || url.query().is_some()
            || url.fragment().is_some()
        {
            return Err(refuse("the address has more than a host and a path"));
        }
        // Another spelling of the hosted address must not pass for a self-hosted server, which
        // has no subscription check. The parser has already lowered the case of the host and left
        // out the default port; a trailing dot remains.
        if url.scheme() == "https"
            && url.port() == hosted.sync.port()
            && Some(host.trim_end_matches('.')) == hosted.sync.host_str()
        {
            return Ok(Self {
                url: hosted.sync.clone(),
                hosted: true,
            });
        }
        let path = format!("{}/", url.path().trim_end_matches('/'));
        url.set_path(&path);
        Ok(Self { url, hosted: false })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn parse(address: &str, loopback_http: bool) -> Result<Server> {
        Server::parse(address, loopback_http, &Hosted::default())
    }

    #[test]
    fn every_spelling_of_the_hosted_address_is_the_hosted_service() {
        let hosted = Server::choose(&ServerChoice::Hosted, &Hosted::default()).unwrap();
        assert!(hosted.hosted);
        assert_eq!(hosted.url.as_str(), "https://server.silentsuite.io/");
        for address in [
            "https://server.silentsuite.io",
            "https://SERVER.SilentSuite.io/",
            "https://server.silentsuite.io.",
            "https://server.silentsuite.io:443/any/path",
            " https://server.silentsuite.io ",
        ] {
            assert_eq!(parse(address, false), Ok(hosted.clone()));
        }
    }

    #[test]
    fn a_self_hosted_server_keeps_its_port_and_path() {
        let server = parse("https://home.example.com:8443/sync//", false).unwrap();
        assert_eq!(server.url.as_str(), "https://home.example.com:8443/sync/");
        assert!(!server.hosted);
        let other_port = parse("https://server.silentsuite.io:8443", false).unwrap();
        assert!(!other_port.hosted);
    }

    #[test]
    fn only_https_is_accepted() {
        for address in [
            "http://home.example.com",
            "http://127.0.0.1:3735",
            "ftp://home.example.com",
            "https://user:pass@home.example.com",
            "https://home.example.com/?x=1",
            "https://home.example.com/#x",
            "home.example.com",
            "",
        ] {
            let refused = parse(address, false);
            assert!(
                matches!(refused, Err(CoreError::InvalidServer { .. })),
                "{address}"
            );
        }
        assert!(parse("http://127.0.0.1:3735", true).is_ok());
        assert!(parse("http://home.example.com", true).is_err());
    }
}
