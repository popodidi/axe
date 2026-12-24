//! HTTP client for `axe server`, used by every CLI command except `server`
//! and `config`.

use std::time::{Duration, Instant};

use anyhow::{bail, Result};
use serde::de::DeserializeOwned;
use serde_json::Value;

use crate::config;
use crate::version::{PROTOCOL, PROTOCOL_HEADER};

/// `axe server`'s default listen address.
pub const DEFAULT_SERVER: &str = "http://127.0.0.1:8790";
/// How long the CLI rides out a server outage (a restart is ~30-90s).
pub const DEFAULT_RETRY_SECS: u64 = 120;
/// The largest JSON reply the client reads, plain or once decompressed: a
/// few kB of gzip can hold gigabytes.
const MAX_REPLY_BYTES: u64 = 256 << 20;
/// Header carrying a write's client-generated id; see `server::replayable`.
pub const REQUEST_ID_HEADER: &str = "X-Axe-Request-Id";

#[derive(Clone)]
pub struct Client {
    base: String,
    agent: ureq::Agent,
    actor: String,
    session: Option<String>,
    /// Explicit token instead of `$AXE_TOKEN` or the token file.
    token: Option<String>,
    /// Retry budget for [`retryable`] errors; zero means a single attempt.
    retry: Duration,
    /// The node node-wide requests (runtimes, admission) target: `?node=`
    /// on each request ([`Client::with_node`]).
    node: Option<String>,
    /// A node's own identity: each request carries a fresh signed token
    /// ([`crate::node_identity`]) instead of a static secret.
    identity: Option<std::sync::Arc<crate::node_identity::Identity>>,
    /// Sends no credential at all ([`Client::anonymous`]).
    anonymous: bool,
    /// What a 401 tells to do ([`Client::on_unauthorized`]); `None`: set
    /// an API key ([`API_KEY_HINT`]).
    unauthorized: Option<std::sync::Arc<str>>,
}

/// What a 401 tells to do by default.
pub const API_KEY_HINT: &str = "set AXE_TOKEN or AXE_TOKEN_FILE to an API key (`axe token create`, or `axe web login-link` and the portal's Access page)";

/// `$AXE_RETRY_SECS`, else [`DEFAULT_RETRY_SECS`]; `0` disables retries.
pub fn retry_budget() -> Duration {
    Duration::from_secs(
        env_nonempty("AXE_RETRY_SECS")
            .and_then(|v| v.trim().parse().ok())
            .unwrap_or(DEFAULT_RETRY_SECS),
    )
}

fn env_nonempty(key: &str) -> Option<String> {
    std::env::var(key).ok().filter(|v| !v.is_empty())
}

impl Client {
    /// Server from `$AXE_SERVER`, session from `$AXE_SESSION`.
    pub fn from_env(actor: String) -> Client {
        let base = env_nonempty("AXE_SERVER").unwrap_or_else(|| DEFAULT_SERVER.into());
        Self::at(base, actor)
    }
    pub fn at(base: String, actor: String) -> Client {
        Client {
            base: base.trim_end_matches('/').to_string(),
            agent: agent_builder().build(),
            actor,
            session: env_nonempty("AXE_SESSION"),
            token: None,
            retry: Duration::ZERO,
            node: None,
            identity: None,
            anonymous: false,
            unauthorized: None,
        }
    }

    /// Signs every request with node identity `id` (a fresh token each
    /// time) instead of `$AXE_TOKEN` or the token file.
    pub fn with_identity(mut self, id: crate::node_identity::Identity) -> Client {
        self.identity = Some(std::sync::Arc::new(id));
        self
    }

    /// Says `hint` on a 401 instead of [`API_KEY_HINT`] (a node by its own
    /// key: an API key is not what it lacks).
    pub fn on_unauthorized(mut self, hint: String) -> Client {
        self.unauthorized = Some(hint.into());
        self
    }

    /// Sends no credential (`POST /api/nodes/join`: the code is the
    /// credential).
    pub fn anonymous(mut self) -> Client {
        self.anonymous = true;
        self
    }

    /// Sends `?node=<node>` with every request: node-wide routes
    /// (runtimes, admission) act on that node (`--node`).
    pub fn with_node(mut self, node: Option<String>) -> Client {
        self.node = node.filter(|n| !n.trim().is_empty());
        self
    }

    /// Retries transient errors ([`retryable`]) with backoff for up to
    /// `budget`. Each write carries one request id across its attempts so the
    /// server applies it once.
    pub fn retrying(mut self, budget: Duration) -> Client {
        self.retry = budget;
        self
    }

    /// Runs `attempt` until it succeeds, fails non-retryably, or the retry
    /// budget runs out. Writes get a request id, the same on every attempt.
    /// Each attempt is in the activity log (`telemetry.rs`) by the template
    /// of `path` and, for a node operation, its name `op`.
    fn attempts<T>(
        &self,
        write: bool,
        (method, path, op): (&str, &str, Option<&str>),
        mut attempt: impl FnMut(Option<&str>) -> Result<T>,
    ) -> Result<T> {
        let id = (write && !self.retry.is_zero()).then(|| uuid::Uuid::new_v4().to_string());
        let deadline = Instant::now() + self.retry;
        let mut delay = Duration::from_millis(500);
        let mut warned = false;
        loop {
            let started = Instant::now();
            let r = attempt(id.as_deref());
            record(method, path, op, started, r.as_ref().err());
            match r {
                Err(e) if retryable(&e) && Instant::now() + delay <= deadline => {
                    if !warned {
                        crate::warn!(
                            "axe: server unavailable ({e}); retrying for up to {}s",
                            self.retry.as_secs()
                        );
                        warned = true;
                    }
                    std::thread::sleep(delay);
                    delay = (delay * 2).min(Duration::from_secs(8));
                }
                r => return r,
            }
        }
    }

    /// Fails fast for an interactive build (`axe workspace`): no retries, and
    /// a host name lookup that gives up after `dns` (ureq's own timeouts do
    /// not cover it, so an unanswered DNS query would otherwise hang).
    pub fn fail_fast(mut self, dns: Duration) -> Client {
        self.retry = Duration::ZERO;
        self.agent = agent_builder()
            .resolver(move |netloc: &str| resolve_within(netloc, dns))
            .build();
        self
    }

    /// The same server and credential, writing as `actor`, with no retries.
    pub fn as_actor(&self, actor: &str) -> Client {
        Client {
            actor: actor.to_string(),
            retry: Duration::ZERO,
            ..self.clone()
        }
    }

    /// Uses `token` for writes instead of the environment or token file.
    pub fn with_token(mut self, token: &str) -> Client {
        self.token = Some(token.to_string());
        self
    }

    /// `$AXE_TOKEN`, else the token file; a signed token for a node
    /// identity ([`Client::with_identity`]).
    pub fn token(&self) -> Result<Option<String>> {
        if self.anonymous {
            return Ok(None);
        }
        if let Some(t) = &self.token {
            return Ok(Some(t.clone()));
        }
        if let Some(id) = &self.identity {
            return id.token(crate::remote::epoch()).map(Some);
        }
        match env_nonempty("AXE_TOKEN") {
            Some(t) => Ok(Some(t.trim().to_string())),
            None => config::read_token(&config::token_path()?),
        }
    }

    /// Every request to the server: this build's protocol level (the server
    /// answers 426 below its `min_protocol`) and the token, when there is one.
    fn authed(&self, req: ureq::Request) -> Result<ureq::Request> {
        let req = req.set(PROTOCOL_HEADER, &PROTOCOL.to_string());
        Ok(match self.token()? {
            Some(token) => req.set("Authorization", &format!("Bearer {token}")),
            None => req,
        })
    }

    /// [`Client::authed`] for a JSON reply, which [`read_json`] also takes
    /// gzipped. Files, blobs, backups and streams never ask for it.
    fn authed_json(&self, req: ureq::Request) -> Result<ureq::Request> {
        Ok(self.authed(req)?.set("Accept-Encoding", "gzip"))
    }

    /// A GET with the token: a server with a token refuses reads without it.
    pub fn get<T: DeserializeOwned>(&self, path: &str, query: &[(&str, &str)]) -> Result<T> {
        self.get_timeout(path, query, None)
    }

    /// [`Client::get`] with a per-request timeout (long-waiting calls such as
    /// `axe rc show` waiting on an owner consent prompt).
    pub fn get_timeout<T: DeserializeOwned>(
        &self,
        path: &str,
        query: &[(&str, &str)],
        timeout: Option<Duration>,
    ) -> Result<T> {
        let start = Instant::now();
        let r = self.attempts(false, ("GET", path, None), |_| {
            let mut req = self.agent.get(&format!("{}{path}", self.base));
            if let Some(n) = &self.node {
                req = req.query("node", n);
            }
            if let Some(t) = timeout {
                req = req.timeout(t);
            }
            for (k, v) in query {
                req = req.query(k, v);
            }
            req = self.authed_json(req)?;
            self.finish(req.call())
        });
        self.trace(start, "GET", path, query, r.is_ok());
        r
    }

    /// Sends a write with the actor, session, and bearer token.
    pub fn send<T: DeserializeOwned>(&self, method: &str, path: &str, body: Value) -> Result<T> {
        self.send_timeout(method, path, body, None)
    }

    /// [`Client::send`] with a per-request timeout (slow server-side work,
    /// such as paced Telegram sends).
    pub fn send_timeout<T: DeserializeOwned>(
        &self,
        method: &str,
        path: &str,
        mut body: Value,
        timeout: Option<Duration>,
    ) -> Result<T> {
        body["actor"] = Value::from(self.actor.as_str());
        body["session"] = self.session.as_deref().map_or(Value::Null, Value::from);
        let start = Instant::now();
        let op = match path {
            "/api/dispatcher/operation" => body["op"].as_str(),
            _ => None,
        };
        let r = self.attempts(true, (method, path, op), |id| {
            let mut req = self.agent.request(method, &format!("{}{path}", self.base));
            if let Some(n) = &self.node {
                req = req.query("node", n);
            }
            if let Some(t) = timeout {
                req = req.timeout(t);
            }
            req = self.authed_json(req)?;
            if let Some(id) = id {
                req = req.set(REQUEST_ID_HEADER, id);
            }
            self.finish(req.send_json(body.clone()))
        });
        self.trace(start, method, path, &[], r.is_ok());
        r
    }

    /// Sends a JSON request for any HTTP method, with optional query
    /// parameters and JSON body (used by `axe call` and `axe mcp`).
    ///
    /// For non-GET methods, fills `actor` and `session` into the body object
    /// only if not already provided; the server's auth/actor binding remains
    /// authoritative.
    pub fn request_json(
        &self,
        method: &str,
        path: &str,
        query: &[(&str, &str)],
        body: Option<Value>,
    ) -> Result<Value> {
        if method == "GET" {
            return self.get_private(path, query);
        }
        let mut body = body.unwrap_or_else(|| serde_json::json!({}));
        if let Some(obj) = body.as_object_mut() {
            if self.actor != "human" {
                obj.entry("actor".to_string())
                    .or_insert_with(|| Value::from(self.actor.as_str()));
            }
            if let Some(session) = self.session.as_deref() {
                obj.entry("session".to_string())
                    .or_insert_with(|| Value::from(session));
            }
        }
        let start = Instant::now();
        let r = self.attempts(true, (method, path, None), |id| {
            let mut req = self.agent.request(method, &format!("{}{path}", self.base));
            if let Some(n) = &self.node {
                req = req.query("node", n);
            }
            for (k, v) in query {
                req = req.query(k, v);
            }
            req = self.authed_json(req)?;
            if let Some(id) = id {
                req = req.set(REQUEST_ID_HEADER, id);
            }
            self.finish(req.send_json(body.clone()))
        });
        self.trace(start, method, path, query, r.is_ok());
        r
    }

    /// A GET with the token.
    pub fn get_private<T: DeserializeOwned>(
        &self,
        path: &str,
        query: &[(&str, &str)],
    ) -> Result<T> {
        self.get_timeout(path, query, None)
    }

    /// Opens a long-lived SSE stream (`Accept: text/event-stream`) with no
    /// total request timeout; non-2xx JSON errors are parsed like [`Self::get`].
    pub fn stream(
        &self,
        path: &str,
        query: &[(&str, &str)],
    ) -> Result<Box<dyn std::io::Read + Send + Sync>> {
        let agent = ureq::AgentBuilder::new()
            .timeout_connect(Duration::from_secs(5))
            .build();
        let mut req = agent
            .get(&format!("{}{path}", self.base))
            .set("Accept", "text/event-stream");
        if let Some(n) = &self.node {
            req = req.query("node", n);
        }
        for (k, v) in query {
            req = req.query(k, v);
        }
        req = self.authed(req)?;
        let started = Instant::now();
        let r = match req.call() {
            Ok(resp) => Ok(resp.into_reader() as Box<dyn std::io::Read + Send + Sync>),
            Err(e) => self.finish::<Value>(Err(e)).map(|_| unreachable!()),
        };
        record("GET", path, None, started, r.as_ref().err());
        r
    }

    /// One HTTP call, at `-vv` (`trace.rs`).
    fn trace(&self, start: Instant, method: &str, path: &str, query: &[(&str, &str)], ok: bool) {
        if crate::trace::level() < 2 {
            return;
        }
        let q: Vec<String> = query.iter().map(|(k, v)| format!("{k}={v}")).collect();
        crate::trace::detail(
            start.elapsed(),
            format_args!(
                "{method} {}{path}{}{}{}",
                self.base,
                if q.is_empty() { "" } else { "?" },
                q.join("&"),
                if ok { "" } else { "  (failed)" }
            ),
        );
    }

    /// Downloads a file route: (percent-decoded `X-Axe-File-Name`, bytes).
    pub fn get_file(&self, path: &str) -> Result<(Option<String>, Vec<u8>)> {
        self.attempts(false, ("GET", path, None), |_| {
            let mut req = self.agent.get(&format!("{}{path}", self.base));
            req = self.authed(req)?;
            match req.call() {
                Ok(resp) => {
                    let name = resp
                        .header("X-Axe-File-Name")
                        .map(|n| crate::url::pct_decode(n, false));
                    let mut bytes = Vec::new();
                    std::io::Read::read_to_end(&mut resp.into_reader(), &mut bytes)?;
                    Ok((name, bytes))
                }
                Err(e) => self.finish(Err(e)),
            }
        })
    }

    /// POSTs raw bytes; the actor and session go in the query.
    pub fn upload<T: DeserializeOwned>(
        &self,
        path: &str,
        query: &[(&str, String)],
        bytes: &[u8],
    ) -> Result<T> {
        self.attempts(true, ("POST", path, None), |id| {
            let mut req = self
                .agent
                .post(&format!("{}{path}", self.base))
                .timeout(Duration::from_secs(600))
                .set("Content-Type", "application/octet-stream")
                .query("actor", &self.actor);
            if let Some(s) = &self.session {
                req = req.query("session", s);
            }
            for (k, v) in query {
                req = req.query(k, v);
            }
            req = self.authed(req)?;
            if let Some(id) = id {
                req = req.set(REQUEST_ID_HEADER, id);
            }
            self.finish(req.send_bytes(bytes))
        })
    }

    /// Streams a file to `POST /api/blobs`. Blobs are content-addressed, so a
    /// retried upload stores nothing twice and needs no request id.
    pub fn put_blob(&self, file: &std::path::Path, content_type: &str) -> Result<Value> {
        self.attempts(false, ("POST", "/api/blobs", None), |_| {
            let f = std::fs::File::open(file)?;
            let len = f.metadata()?.len();
            let mut req = self
                .agent
                .post(&format!("{}/api/blobs", self.base))
                .timeout(Duration::from_secs(3600))
                .set("Content-Type", content_type)
                .set("Content-Length", &len.to_string());
            req = self.authed(req)?;
            self.finish(req.send(f))
        })
    }

    /// Streams `GET path` (with the token) into `out`; returns the byte count.
    pub fn download(&self, path: &str, out: &mut dyn std::io::Write) -> Result<u64> {
        let mut req = self
            .agent
            .get(&format!("{}{path}", self.base))
            .timeout(Duration::from_secs(3600));
        req = self.authed(req)?;
        let started = Instant::now();
        let r = match req.call() {
            Ok(resp) => std::io::copy(&mut resp.into_reader(), out).map_err(Into::into),
            Err(e) => self.finish(Err(e)),
        };
        record("GET", path, None, started, r.as_ref().err());
        r
    }

    pub fn backup(&self, to: &std::path::Path) -> Result<()> {
        if to.exists() {
            bail!("backup target {} already exists", to.display());
        }
        // A large database takes longer than the default timeout to snapshot
        // and stream, as a download does.
        let mut req = self
            .agent
            .post(&format!("{}/api/backup", self.base))
            .timeout(Duration::from_secs(3600));
        req = self.authed(req)?;
        let response = match req.call() {
            Ok(r) => r,
            // The server's reason (`{"error": ...}`), not just the status.
            Err(e @ ureq::Error::Status(..)) => return self.finish::<Value>(Err(e)).map(drop),
            Err(e) => return Err(e.into()),
        };
        let mut file = std::fs::OpenOptions::new()
            .create_new(true)
            .write(true)
            .open(to)?;
        let result =
            std::io::copy(&mut response.into_reader(), &mut file).and_then(|_| file.sync_all());
        if result.is_err() {
            let _ = std::fs::remove_file(to);
        }
        result?;
        Ok(())
    }

    /// `POST /api/telemetry`: a batch of telemetry for the server to pass on.
    /// Once, with short limits; its status, `Retry-After` and body. `Err`: no
    /// answer.
    pub fn relay(&self, batch: &[u8]) -> Result<(u16, Option<String>, Vec<u8>)> {
        let path = "/api/telemetry";
        let req = self
            .agent
            .post(&format!("{}{path}", self.base))
            .timeout(Duration::from_secs(20))
            .set("Content-Type", axe_telemetry::CONTENT_TYPE);
        let req = self.authed(req)?;
        let started = Instant::now();
        let r = match req.send_bytes(batch) {
            Ok(r) | Err(ureq::Error::Status(_, r)) => r,
            Err(e) => {
                crate::telemetry::call("POST", path, None, None, started.elapsed());
                return Err(e.into());
            }
        };
        crate::telemetry::call("POST", path, None, Some(r.status()), started.elapsed());
        let (status, after) = (r.status(), r.header("Retry-After").map(String::from));
        let mut body = Vec::new();
        std::io::Read::read_to_end(&mut std::io::Read::take(r.into_reader(), 4096), &mut body)?;
        Ok((status, after, body))
    }

    pub fn base(&self) -> &str {
        &self.base
    }

    fn finish<T: DeserializeOwned>(
        &self,
        r: std::result::Result<ureq::Response, ureq::Error>,
    ) -> Result<T> {
        match r {
            Ok(resp) => read_json(resp, MAX_REPLY_BYTES),
            Err(ureq::Error::Status(code, resp)) => {
                let body = read_json::<Value>(resp, MAX_REPLY_BYTES).ok();
                // Below the server's `min_protocol`: a typed error, so the
                // node pauses (never exits) and the CLI prints the hint.
                if let Some(u) = body
                    .as_ref()
                    .and_then(crate::version::UpgradeRequired::from_body)
                {
                    return Err(u.into());
                }
                let server_error = body
                    .as_ref()
                    .and_then(|v| v["error"].as_str().map(String::from));
                // Traefik returns a plain 404 while a Recreate service has no
                // endpoints. Keep semantic axe JSON errors non-retryable.
                let ingress_unavailable = code == 404 && server_error.is_none();
                let msg = server_error.unwrap_or_else(|| format!("HTTP {code}"));
                if code == 401 {
                    return Err(ClientError {
                        code: Some(401),
                        ingress_unavailable: false,
                        message: format!(
                            "{msg}: {}",
                            self.unauthorized.as_deref().unwrap_or(API_KEY_HINT)
                        ),
                        body,
                    }
                    .into());
                }
                Err(ClientError {
                    code: Some(code),
                    ingress_unavailable,
                    message: msg,
                    body,
                }
                .into())
            }
            Err(e) => Err(ClientError {
                code: None,
                ingress_unavailable: false,
                message: format!("cannot reach axe server at {}: {e}", self.base),
                body: None,
            }
            .into()),
        }
    }
}

/// A JSON reply of at most `max` bytes, gunzipped when it says it is gzip
/// (a server from before compression never does). One cut short may be
/// whole on a retry; one over `max` never is.
fn read_json<T: DeserializeOwned>(resp: ureq::Response, max: u64) -> Result<T> {
    use std::io::{BufReader, Read};
    let gzip = resp
        .header("Content-Encoding")
        .is_some_and(|e| e.trim().eq_ignore_ascii_case("gzip"));
    let body = resp.into_reader();
    let body: Box<dyn Read> = if gzip {
        Box::new(flate2::read::GzDecoder::new(body))
    } else {
        body
    };
    // One byte past `max` tells a reply over it from one that just fits.
    let mut body = BufReader::new(body.take(max.saturating_add(1)));
    let parsed = serde_json::from_reader(&mut body);
    if body.get_ref().limit() == 0 {
        bail!("the server's reply is larger than {max} bytes");
    }
    parsed.map_err(|e| {
        ClientError {
            code: None,
            ingress_unavailable: false,
            message: format!("incomplete server response: {e}"),
            body: None,
        }
        .into()
    })
}

/// One call to the server for the activity log, as it ended.
fn record(
    method: &str,
    path: &str,
    op: Option<&str>,
    started: Instant,
    error: Option<&anyhow::Error>,
) {
    let status = match error {
        None => Some(200),
        Some(e) if crate::version::UpgradeRequired::of(e).is_some() => Some(426),
        Some(e) => e.downcast_ref::<ClientError>().and_then(|e| e.code),
    };
    crate::telemetry::call(method, path, op, status, started.elapsed());
}

/// The axe server is local or reached directly: never through a proxy from
/// the environment (`crate::proxy` is for outbound calls only; ureq reads
/// proxy variables only when asked to).
fn agent_builder() -> ureq::AgentBuilder {
    ureq::AgentBuilder::new()
        .timeout_connect(Duration::from_secs(5))
        .timeout(Duration::from_secs(60))
}

/// Resolves `netloc` (`host:port`) on a helper thread, giving up after
/// `limit`; a lookup still running then is left to finish on its own.
fn resolve_within(netloc: &str, limit: Duration) -> std::io::Result<Vec<std::net::SocketAddr>> {
    use std::net::ToSocketAddrs;
    let (tx, rx) = std::sync::mpsc::channel();
    let owned = netloc.to_string();
    std::thread::spawn(move || {
        let _ = tx.send(owned.to_socket_addrs().map(|a| a.collect()));
    });
    let host = netloc.rsplit_once(':').map_or(netloc, |(h, _)| h);
    match rx.recv_timeout(limit) {
        Ok(Ok(addrs)) => Ok(addrs),
        Ok(Err(e)) => Err(std::io::Error::new(
            e.kind(),
            format!("DNS lookup of {host} failed: {e}"),
        )),
        Err(_) => Err(std::io::Error::new(
            std::io::ErrorKind::TimedOut,
            format!("DNS lookup of {host} timed out after {}s", limit.as_secs()),
        )),
    }
}

#[derive(Debug)]
pub struct ClientError {
    pub code: Option<u16>,
    pub ingress_unavailable: bool,
    pub message: String,
    pub body: Option<Value>,
}
impl std::fmt::Display for ClientError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(&self.message)
    }
}
impl std::error::Error for ClientError {}
pub fn retryable(e: &anyhow::Error) -> bool {
    e.downcast_ref::<ClientError>()
        .is_some_and(|e| e.ingress_unavailable || e.code.is_none_or(|c| c >= 500))
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::{BufRead, BufReader, Write};

    fn gzip(body: &[u8]) -> Vec<u8> {
        let mut w = flate2::write::GzEncoder::new(Vec::new(), flate2::Compression::fast());
        w.write_all(body).unwrap();
        w.finish().unwrap()
    }

    /// A server that answers one request with `body` under `headers`.
    fn answer(headers: &str, body: Vec<u8>) -> ureq::Response {
        let l = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let url = format!("http://{}/", l.local_addr().unwrap());
        let head = format!(
            "HTTP/1.1 200 OK\r\n{headers}Content-Length: {}\r\nConnection: close\r\n\r\n",
            body.len()
        );
        std::thread::spawn(move || {
            let (mut s, _) = l.accept().unwrap();
            let mut r = BufReader::new(s.try_clone().unwrap());
            let mut line = String::new();
            while r.read_line(&mut line).unwrap() > 2 {
                line.clear();
            }
            // The client may stop reading early.
            let _ = s
                .write_all(head.as_bytes())
                .and_then(|()| s.write_all(&body));
        });
        ureq::get(&url).call().unwrap()
    }

    const GZIP: &str = "Content-Encoding: gzip\r\n";

    #[test]
    fn a_reply_reads_the_same_plain_and_gzipped() {
        let v = serde_json::json!({"rows": vec!["row"; 5000]});
        let body = serde_json::to_vec(&v).unwrap();
        let max = body.len() as u64;
        assert_eq!(
            read_json::<Value>(answer("", body.clone()), max).unwrap(),
            v
        );
        let small = gzip(&body);
        assert!(small.len() < body.len() / 10);
        assert_eq!(read_json::<Value>(answer(GZIP, small), max).unwrap(), v);
    }

    #[test]
    fn a_reply_over_the_limit_is_refused_and_not_retried() {
        let body = serde_json::to_vec(&vec!["row"; 5000]).unwrap();
        let max = body.len() as u64 - 1;
        let small = gzip(&body);
        assert!((small.len() as u64) < max, "only its content is over");
        for (headers, body) in [("", body), (GZIP, small)] {
            let e = read_json::<Value>(answer(headers, body), max).unwrap_err();
            assert!(e.to_string().contains("larger than"), "{e}");
            assert!(!retryable(&e), "{e}");
        }
    }

    #[test]
    fn a_gzipped_reply_cut_short_or_damaged_is_an_incomplete_one() {
        let body = serde_json::to_vec(&vec!["row"; 5000]).unwrap();
        let whole = gzip(&body);
        let mut damaged = whole.clone();
        // The checksum, right after the last byte of JSON.
        let crc = damaged.len() - 8;
        damaged[crc] ^= 1;
        for bad in [whole[..whole.len() / 2].to_vec(), damaged] {
            let e = read_json::<Value>(answer(GZIP, bad), MAX_REPLY_BYTES).unwrap_err();
            assert!(e.to_string().contains("incomplete server response"), "{e}");
            assert!(retryable(&e), "{e}");
        }
    }
}
