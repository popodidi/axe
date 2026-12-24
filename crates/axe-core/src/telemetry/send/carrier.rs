//! One upload over the network: short time limits, and an answer for
//! everything that can go wrong.
use std::time::Duration;

use axe_telemetry::{Reply, CONTENT_TYPE, PATH};

use super::outbox::Kind;
use crate::proxy;

const CONNECT: Duration = Duration::from_secs(5);
/// The whole upload, the answer with it.
const TOTAL: Duration = Duration::from_secs(20);
/// An answer is a few bytes; more is somebody else's page.
const MAX_REPLY: u64 = 4096;

/// How an upload went.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Answer {
    Stored(Reply),
    /// The batch itself is refused and will be again.
    Refused,
    /// The node does not know its server yet.
    NotYet,
    /// Not now. `after`: the seconds the other side asked to wait.
    Later {
        why: &'static str,
        after: Option<u64>,
    },
}

/// What a response means. Only a [`Reply`] confirms: the page of a hotel's
/// network is also a 200.
pub fn judge(status: u16, retry_after: Option<&str>, body: &[u8]) -> Answer {
    let after = retry_after.and_then(|v| v.trim().parse().ok());
    let later = |why| Answer::Later { why, after };
    match status {
        200 => Reply::read(body).map_or(later("the answer is not from Axe"), Answer::Stored),
        400 | 413 | 415 | 422 => Answer::Refused,
        408 => later("no answer in time"),
        429 => later("it asked to wait"),
        500.. => later("the server has a problem"),
        // A firewall's block page, a sign-in page, a wrong address.
        _ => later("the address is blocked or wrong"),
    }
}

/// The answer in what ureq returns. The error's text is not used: it can
/// name hosts and proxies.
pub fn answered(r: Result<ureq::Response, ureq::Error>) -> Answer {
    match r {
        Ok(resp) | Err(ureq::Error::Status(_, resp)) => {
            use std::io::Read as _;
            let status = resp.status();
            let after = resp.header("Retry-After").map(String::from);
            let mut body = Vec::new();
            let read = resp
                .into_reader()
                .take(MAX_REPLY)
                .read_to_end(&mut body);
            match read {
                Err(_) if status == 200 => Answer::Later {
                    why: "the connection broke",
                    after: None,
                },
                _ => judge(status, after.as_deref(), &body),
            }
        }
        Err(ureq::Error::Transport(t)) => Answer::Later {
            why: match t.kind() {
                ureq::ErrorKind::Dns => "its address was not found",
                ureq::ErrorKind::ConnectionFailed => "it could not be reached",
                ureq::ErrorKind::ProxyConnect | ureq::ErrorKind::InvalidProxyUrl => {
                    "the proxy did not let it through"
                }
                _ => "the connection broke",
            },
            after: None,
        },
    }
}

/// Uploads to the destination.
pub struct Direct {
    url: String,
    roots: proxy::Roots,
    pub total: Duration,
    /// Usage's connection, and the week it is of. Reusing it saves the
    /// handshake; a new week has a new id, so it starts with a new one.
    usage: Option<(u64, ureq::Agent)>,
}

impl Direct {
    pub fn new(destination: &str) -> Direct {
        Direct::trusting(destination, proxy::Roots::Web)
    }

    pub fn trusting(destination: &str, roots: proxy::Roots) -> Direct {
        Direct {
            url: format!("{destination}{PATH}"),
            roots,
            total: TOTAL,
            usage: None,
        }
    }

    fn agent(&self, resume: bool) -> ureq::Agent {
        proxy::own_agent_builder(&self.url, &self.roots, resume)
            .timeout_connect(CONNECT)
            .timeout(self.total)
            .redirects(0)
            .user_agent("axe")
            .build()
    }

    pub fn send(&mut self, kind: Kind, week: u64, batch: &[u8]) -> Answer {
        let agent = match kind {
            // A connection and TLS session of its own, never used again: two
            // of them have nothing in common.
            Kind::Basic => self.agent(false),
            Kind::Usage | Kind::Relayed => {
                if self.usage.as_ref().is_none_or(|(w, _)| *w != week) {
                    self.usage = Some((week, self.agent(true)));
                }
                self.usage.as_ref().expect("just set").1.clone()
            }
        };
        let req = agent.post(&self.url).set("Content-Type", CONTENT_TYPE);
        answered(req.send_bytes(batch))
    }
}
