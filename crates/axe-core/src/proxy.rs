//! Outbound HTTP through a forward proxy from the environment.
//!
//! ureq 2 reads proxy variables only with `try_proxy_from_env` and never
//! honours `NO_PROXY`, so every outbound agent (blob store, providers,
//! downloads, Telegram, self-upgrade) is built by [`agent_builder`], which
//! picks the proxy for its target URL:
//!
//! - `https://` targets: `HTTPS_PROXY`, then `ALL_PROXY`; `http://` targets:
//!   `HTTP_PROXY`, then `ALL_PROXY` (each upper case first, then lower case;
//!   an empty value is unset).
//! - No proxy when the target host matches `NO_PROXY` (or `no_proxy`): a
//!   comma- or space-separated list of `*`, host names (`example.com` and
//!   `.example.com` both match it and its subdomains) and IP literals, case
//!   insensitive, any `:port` ignored.
//!
//! ureq 2 also loses its timeouts behind a proxy: reading the CONNECT reply
//! clears them on the socket, so a peer that goes silent in the TLS handshake
//! that follows would block the thread forever, whatever `.timeout()` says.
//! These agents do TLS over [`Bounded`], which never reads or writes the
//! socket without a timeout. A panic in ureq is an error ([`no_panic`]).
//!
//! With none of these set, agents connect directly as before. The CLI and
//! node clients of the axe server (`client.rs`, `node_link.rs`) never use a
//! proxy.

use std::io::{self, Read, Write};
use std::net::{IpAddr, TcpStream};
use std::sync::{Arc, LazyLock, OnceLock};
use std::time::{Duration, Instant};

use ureq::{rustls, ReadWrite, TlsConnector};

/// The longest a whole TLS handshake may take.
const HANDSHAKE_TIMEOUT: Duration = Duration::from_secs(15);
/// The longest one read or write may wait where ureq set no timeout.
const IDLE_TIMEOUT: Duration = Duration::from_secs(120);

/// A `ureq::AgentBuilder` for requests to `url`, with the proxy the
/// environment chooses for it (module docs). An agent is bound to one
/// proxy, so build one per target origin.
pub fn agent_builder(url: &str) -> ureq::AgentBuilder {
    static TLS: LazyLock<Arc<BoundedTls>> = LazyLock::new(|| {
        let roots = webpki_roots::TLS_SERVER_ROOTS.iter().cloned().collect();
        Arc::new(BoundedTls::new(roots, HANDSHAKE_TIMEOUT, IDLE_TIMEOUT))
    });
    builder(url, Arc::clone(&TLS))
}

/// The certificate authorities to trust: the web's, or a test's own.
#[derive(Clone)]
pub enum Roots {
    Web,
    Only(Arc<rustls::RootCertStore>),
}

/// [`agent_builder`] with TLS sessions of its own, shared with no other
/// agent. Without `resume` it never takes one up again either, so the other
/// side cannot tell that two connections are from the same place.
pub fn own_agent_builder(url: &str, roots: &Roots, resume: bool) -> ureq::AgentBuilder {
    let roots = match roots {
        Roots::Web => webpki_roots::TLS_SERVER_ROOTS.iter().cloned().collect(),
        Roots::Only(r) => (**r).clone(),
    };
    let mut tls = BoundedTls::new(roots, HANDSHAKE_TIMEOUT, IDLE_TIMEOUT);
    if !resume {
        let config = Arc::get_mut(&mut tls.config).expect("just made");
        config.resumption = rustls::client::Resumption::disabled();
    }
    let b = builder(url, Arc::new(tls));
    if resume {
        b
    } else {
        // Nor the connection itself.
        b.max_idle_connections(0)
    }
}

fn builder(url: &str, tls: Arc<BoundedTls>) -> ureq::AgentBuilder {
    let b = no_panic(ureq::AgentBuilder::new()).tls_connector(tls);
    let Some((var, value)) = proxy_for(url, |k| std::env::var(k).ok()) else {
        return b;
    };
    match ureq::Proxy::new(&value) {
        Ok(p) => b.proxy(p),
        Err(_) => {
            // The value may hold credentials: name the variable only.
            static WARNED: std::sync::Once = std::sync::Once::new();
            WARNED.call_once(|| {
                crate::warn!("axe: {var} is not a usable proxy URL (want http://host:port); connecting directly")
            });
            b
        }
    }
}

/// Turns a panic inside ureq into an error: it unwraps the write of CONNECT,
/// so a proxy that resets a new connection would end the calling thread.
#[allow(clippy::result_large_err)]
fn no_panic(b: ureq::AgentBuilder) -> ureq::AgentBuilder {
    b.middleware(|req: ureq::Request, next: ureq::MiddlewareNext| {
        let call = std::panic::AssertUnwindSafe(|| next.handle(req));
        std::panic::catch_unwind(call).unwrap_or_else(|_| {
            Err(io::Error::new(
                io::ErrorKind::ConnectionReset,
                "the HTTP client panicked (a proxy that resets connections?)",
            )
            .into())
        })
    })
}

/// ureq's rustls connector, over a [`Bounded`] socket.
struct BoundedTls {
    config: Arc<rustls::ClientConfig>,
    handshake: Duration,
    idle: Duration,
}

impl BoundedTls {
    fn new(roots: rustls::RootCertStore, handshake: Duration, idle: Duration) -> BoundedTls {
        // As ureq's default: ring, TLS 1.2 and 1.3.
        let config = rustls::ClientConfig::builder_with_provider(
            rustls::crypto::ring::default_provider().into(),
        )
        .with_protocol_versions(&[&rustls::version::TLS12, &rustls::version::TLS13])
        .expect("ring supports TLS 1.2 and 1.3")
        .with_root_certificates(roots)
        .with_no_client_auth();
        BoundedTls {
            config: Arc::new(config),
            handshake,
            idle,
        }
    }
}

impl TlsConnector for BoundedTls {
    fn connect(
        &self,
        dns_name: &str,
        io: Box<dyn ReadWrite>,
    ) -> Result<Box<dyn ReadWrite>, ureq::Error> {
        // A direct connection still has what is left of the request's
        // deadline as its timeout: keep to it, and put it back afterwards.
        let (read, write) = match io.socket() {
            Some(s) => (s.read_timeout()?, s.write_timeout()?),
            None => (None, None),
        };
        let limit = read.map_or(self.handshake, |t| t.min(self.handshake));
        let connected = Arc::new(OnceLock::new());
        let bounded = Bounded {
            io,
            handshake: Instant::now() + limit,
            connected: Arc::clone(&connected),
            idle: self.idle,
        };
        let tls = self.config.connect(dns_name, Box::new(bounded))?;
        let _ = connected.set(());
        if let Some(s) = tls.socket() {
            s.set_read_timeout(read)?;
            s.set_write_timeout(write)?;
        }
        Ok(tls)
    }
}

/// A connection that never waits on its socket without a timeout: up to the
/// `handshake` deadline until `connected`, then ureq's own timeout, or `idle`
/// where ureq has none (it clears them on a proxied or reused connection).
#[derive(Debug)]
struct Bounded {
    io: Box<dyn ReadWrite>,
    handshake: Instant,
    connected: Arc<OnceLock<()>>,
    idle: Duration,
}

impl Bounded {
    /// The timeout to set before an operation whose current one is `now`;
    /// `None` leaves it.
    fn timeout(&self, now: Option<Duration>) -> io::Result<Option<Duration>> {
        if self.connected.get().is_some() {
            return Ok(now.is_none().then_some(self.idle));
        }
        let left = self.handshake.saturating_duration_since(Instant::now());
        if left.is_zero() {
            return Err(timed_out());
        }
        Ok(Some(left))
    }
}

fn timed_out() -> io::Error {
    io::Error::new(io::ErrorKind::TimedOut, "timed out waiting for the peer")
}

/// A socket timeout is `WouldBlock` on Unix.
fn or_timed_out<T>(r: io::Result<T>) -> io::Result<T> {
    r.map_err(|e| match e.kind() {
        io::ErrorKind::WouldBlock => timed_out(),
        _ => e,
    })
}

impl Read for Bounded {
    fn read(&mut self, buf: &mut [u8]) -> io::Result<usize> {
        if let Some(s) = self.io.socket() {
            if let Some(t) = self.timeout(s.read_timeout()?)? {
                s.set_read_timeout(Some(t))?;
            }
        }
        or_timed_out(self.io.read(buf))
    }
}

impl Write for Bounded {
    fn write(&mut self, buf: &[u8]) -> io::Result<usize> {
        if let Some(s) = self.io.socket() {
            if let Some(t) = self.timeout(s.write_timeout()?)? {
                s.set_write_timeout(Some(t))?;
            }
        }
        or_timed_out(self.io.write(buf))
    }

    fn flush(&mut self) -> io::Result<()> {
        self.io.flush()
    }
}

impl ReadWrite for Bounded {
    fn socket(&self) -> Option<&TcpStream> {
        self.io.socket()
    }
}

/// The (variable, proxy URL) to use for `url`, reading variables with
/// `get`; `None` for a direct connection.
pub fn proxy_for(
    url: &str,
    get: impl Fn(&str) -> Option<String>,
) -> Option<(&'static str, String)> {
    let get = |k: &str| {
        get(k)
            .map(|v| v.trim().to_string())
            .filter(|v| !v.is_empty())
    };
    let (scheme, _) = url.split_once("://")?;
    let host = host_of(url)?;
    let no_proxy = get("NO_PROXY").or_else(|| get("no_proxy"));
    if no_proxy.is_some_and(|l| no_proxy_matches(&l, &host)) {
        return None;
    }
    let vars: &[&'static str] = match scheme.to_ascii_lowercase().as_str() {
        "https" => &["HTTPS_PROXY", "https_proxy", "ALL_PROXY", "all_proxy"],
        "http" => &["HTTP_PROXY", "http_proxy", "ALL_PROXY", "all_proxy"],
        _ => &["ALL_PROXY", "all_proxy"],
    };
    vars.iter().find_map(|&k| get(k).map(|v| (k, v)))
}

/// The lower-case host of `url` (no userinfo, port or IPv6 brackets).
fn host_of(url: &str) -> Option<String> {
    let rest = url.split_once("://")?.1;
    let authority = rest.split(['/', '?', '#']).next()?;
    let hostport = authority.rsplit_once('@').map_or(authority, |(_, h)| h);
    let host = strip_port(hostport);
    let host = host.trim_end_matches('.').to_ascii_lowercase();
    (!host.is_empty()).then_some(host)
}

/// `host[:port]`, `[v6][:port]` or a bare IPv6 literal, without the port
/// and brackets.
fn strip_port(s: &str) -> &str {
    if let Some(inner) = s.strip_prefix('[') {
        return inner.split(']').next().unwrap_or(inner);
    }
    match s.split_once(':') {
        Some((h, p)) if !p.contains(':') => h,
        _ => s,
    }
}

/// Whether `host` (lower case, from [`host_of`]) matches a `NO_PROXY` list.
pub fn no_proxy_matches(list: &str, host: &str) -> bool {
    let host_ip = host.parse::<IpAddr>().ok();
    list.split(|c: char| c == ',' || c.is_whitespace())
        .filter(|e| !e.is_empty())
        .any(|entry| {
            if entry == "*" {
                return true;
            }
            let e = strip_port(entry).to_ascii_lowercase();
            let e = e
                .trim_start_matches("*.")
                .trim_start_matches('.')
                .trim_end_matches('.');
            if e.is_empty() {
                return false;
            }
            match (e.parse::<IpAddr>(), host_ip) {
                (Ok(a), Some(b)) => a == b,
                (Ok(_), None) | (Err(_), Some(_)) => false,
                (Err(_), None) => {
                    host == e || host.strip_suffix(e).is_some_and(|head| head.ends_with('.'))
                }
            }
        })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn env<'a>(vars: &'a [(&'a str, &'a str)]) -> impl Fn(&str) -> Option<String> + 'a {
        move |k| {
            vars.iter()
                .find(|(n, _)| *n == k)
                .map(|(_, v)| v.to_string())
        }
    }

    #[test]
    fn hosts_are_parsed_from_urls() {
        assert_eq!(
            host_of("https://API.Example.com:8443/v1?x=1").as_deref(),
            Some("api.example.com")
        );
        assert_eq!(
            host_of("http://user:pw@host.local/").as_deref(),
            Some("host.local")
        );
        assert_eq!(host_of("http://[::1]:8790/x").as_deref(), Some("::1"));
        assert_eq!(
            host_of("http://169.254.169.254/computeMetadata").as_deref(),
            Some("169.254.169.254")
        );
        assert_eq!(
            host_of("https://example.com.#frag").as_deref(),
            Some("example.com")
        );
        assert_eq!(host_of("no-scheme"), None);
        assert_eq!(host_of("http:///path"), None);
    }

    #[test]
    fn no_proxy_matching() {
        let list = "localhost,127.0.0.1, ::1 169.254.169.254\tmetadata.google.internal,.svc.cluster.local,Example.COM:443,[fd00::1]:80";
        let m = |h: &str| no_proxy_matches(list, h);
        // Exact host, case-insensitive, port in the entry ignored.
        assert!(m("localhost"));
        assert!(m("metadata.google.internal"));
        assert!(m("example.com"));
        // `suffix` and `.suffix` both match subdomains (and the bare name).
        assert!(m("api.example.com"));
        assert!(m("axe-egress.axe-egress.svc.cluster.local"));
        assert!(m("svc.cluster.local"));
        assert!(!m("notexample.com"));
        assert!(!m("cluster.local"));
        assert!(!m("metadata.google.internal.evil.com"));
        // IP literals, compared as addresses; never as a domain suffix.
        assert!(m("127.0.0.1"));
        assert!(m("169.254.169.254"));
        assert!(m("::1"));
        assert!(m("0:0:0:0:0:0:0:1"));
        assert!(m("fd00::1"));
        assert!(!m("127.0.0.2"));
        assert!(!m("10.127.0.0.1"));
        assert!(!m("api.openai.com"));
        // `*` matches everything; empty lists and entries match nothing.
        assert!(no_proxy_matches("foo, *", "anything.example"));
        assert!(!no_proxy_matches("", "localhost"));
        assert!(!no_proxy_matches(" , ,", "localhost"));
        assert!(no_proxy_matches("*.example.com", "a.example.com"));
    }

    #[test]
    fn proxy_choice_per_url() {
        let cloud = [
            ("HTTPS_PROXY", "http://axe-egress.axe-egress.svc.cluster.local:3128"),
            ("HTTP_PROXY", "http://plain:3128"),
            (
                "NO_PROXY",
                "localhost,127.0.0.1,::1,169.254.169.254,169.254.169.252,metadata.google.internal,.svc.cluster.local",
            ),
        ];
        let p = |url: &str| proxy_for(url, env(&cloud));
        assert_eq!(
            p("https://storage.googleapis.com/b/o"),
            Some((
                "HTTPS_PROXY",
                "http://axe-egress.axe-egress.svc.cluster.local:3128".into()
            ))
        );
        assert_eq!(
            p("http://example.com/x"),
            Some(("HTTP_PROXY", "http://plain:3128".into()))
        );
        assert_eq!(
            p("http://169.254.169.254/computeMetadata/v1/instance/service-accounts/default/token"),
            None
        );
        assert_eq!(p("http://metadata.google.internal/x"), None);
        assert_eq!(p("http://127.0.0.1:8790/api/tasks"), None);
        assert_eq!(p("http://axe-server.axe.svc.cluster.local:8790/"), None);

        // Unset: direct, as before.
        assert_eq!(proxy_for("https://api.telegram.org", env(&[])), None);
        // Empty values are unset; lower case and ALL_PROXY fall back in order.
        let e = [
            ("HTTPS_PROXY", " "),
            ("https_proxy", "http://lower:1"),
            ("ALL_PROXY", "http://all:2"),
        ];
        assert_eq!(
            proxy_for("https://x.io", env(&e)),
            Some(("https_proxy", "http://lower:1".into()))
        );
        assert_eq!(
            proxy_for("http://x.io", env(&e)),
            Some(("ALL_PROXY", "http://all:2".into()))
        );
        // HTTPS_PROXY alone does not proxy http:// targets.
        assert_eq!(
            proxy_for("http://x.io", env(&[("HTTPS_PROXY", "http://p:1")])),
            None
        );
        // no_proxy (lower case) is honoured too.
        assert_eq!(
            proxy_for(
                "https://Internal.Corp:443/",
                env(&[("ALL_PROXY", "http://p:1"), ("no_proxy", "internal.corp")])
            ),
            None
        );
    }

    /// Where the test proxy stops answering.
    #[derive(Clone, Copy, Debug, PartialEq)]
    enum Silent {
        /// Before the CONNECT reply.
        Connect,
        /// After the CONNECT reply: no TLS byte.
        Tunnel,
        /// Inside the first TLS record.
        Tls,
        /// After reading the request.
        Request,
        /// Connected to directly, after answering one request (ureq reuses
        /// no connection through a proxy).
        Reused,
    }

    /// A CONNECT proxy that also plays the target, TLS included, and goes
    /// silent at `at`, the socket open. Returns its address and the roots to
    /// trust.
    fn silent_proxy(at: Silent) -> (std::net::SocketAddr, rustls::RootCertStore) {
        let cert = rcgen::generate_simple_self_signed(vec!["target.test".into()]).unwrap();
        let der = cert.cert.der().clone();
        let mut roots = rustls::RootCertStore::empty();
        roots.add(der.clone()).unwrap();
        let key = rustls::pki_types::PrivateKeyDer::try_from(cert.signing_key.serialize_der());
        let config = rustls::ServerConfig::builder_with_provider(
            rustls::crypto::ring::default_provider().into(),
        )
        .with_safe_default_protocol_versions()
        .unwrap()
        .with_no_client_auth()
        .with_single_cert(vec![der], key.unwrap())
        .unwrap();
        let config = Arc::new(config);
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let addr = listener.local_addr().unwrap();
        std::thread::spawn(move || {
            let mut open = vec![];
            for mut s in listener.incoming().flatten() {
                open.push(s.try_clone().unwrap());
                if at != Silent::Reused {
                    read_head(&mut s);
                    if at == Silent::Connect {
                        continue;
                    }
                    s.write_all(b"HTTP/1.1 200 OK\r\n\r\n").unwrap();
                }
                match at {
                    Silent::Connect | Silent::Tunnel => continue,
                    Silent::Tls => {
                        // A handshake record header, then nothing.
                        s.write_all(&[22, 3, 3, 0, 80, 2]).unwrap();
                        continue;
                    }
                    Silent::Request | Silent::Reused => {}
                }
                let conn = rustls::ServerConnection::new(Arc::clone(&config)).unwrap();
                let mut tls = rustls::StreamOwned::new(conn, s);
                read_head(&mut tls);
                if at == Silent::Reused {
                    tls.write_all(b"HTTP/1.1 200 OK\r\nContent-Length: 2\r\n\r\nok")
                        .unwrap();
                }
            }
        });
        (addr, roots)
    }

    fn read_head(s: &mut impl Read) {
        let (mut head, mut byte) = (vec![], [0]);
        while !head.ends_with(b"\r\n\r\n") && s.read(&mut byte).is_ok_and(|n| n == 1) {
            head.push(byte[0]);
        }
    }

    /// GETs through `agent` on a thread; panics when it is still blocked
    /// after 10 s.
    fn get(agent: &ureq::Agent) -> Result<String, String> {
        let (tx, rx) = std::sync::mpsc::channel();
        let agent = agent.clone();
        std::thread::spawn(move || {
            let r = agent.get("https://target.test/").call();
            let _ = tx.send(
                r.map(|r| r.into_string().unwrap())
                    .map_err(|e| e.to_string()),
            );
        });
        rx.recv_timeout(Duration::from_secs(10))
            .expect("the request hangs")
    }

    /// Requests through a silent proxy with 1 s for the handshake and for an
    /// idle socket, and `timeout` for the whole request.
    fn agent(at: Silent, timeout: Option<Duration>) -> ureq::Agent {
        let (addr, roots) = silent_proxy(at);
        let second = Duration::from_secs(1);
        let b = ureq::AgentBuilder::new()
            .tls_connector(Arc::new(BoundedTls::new(roots, second, second)));
        let b = match at {
            Silent::Reused => b.resolver(move |_: &str| Ok(vec![addr])),
            _ => b.proxy(ureq::Proxy::new(format!("http://{addr}")).unwrap()),
        };
        match timeout {
            Some(t) => b.timeout(t),
            None => b.timeout_read(second),
        }
        .build()
    }

    #[test]
    fn a_silent_proxy_or_target_ends_in_an_error() {
        std::thread::scope(|s| {
            for at in [
                Silent::Connect,
                Silent::Tunnel,
                Silent::Tls,
                Silent::Request,
            ] {
                for timeout in [Some(Duration::from_secs(2)), None] {
                    s.spawn(move || {
                        let e = get(&agent(at, timeout)).expect_err("an answer");
                        assert!(e.contains("timed out"), "{at:?} {timeout:?}: {e}");
                    });
                }
            }
        });
    }

    #[test]
    fn a_reused_connection_gone_silent_ends_in_an_error() {
        let agent = agent(Silent::Reused, None);
        assert_eq!(get(&agent).as_deref(), Ok("ok"));
        let e = get(&agent).expect_err("an answer");
        assert!(e.contains("timed out"), "{e}");
    }

    #[test]
    fn a_proxy_that_resets_the_connection_is_an_error() {
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let addr = listener.local_addr().unwrap();
        std::thread::spawn(move || {
            for s in listener.incoming().flatten() {
                // Close with a reset.
                let _ = socket2::SockRef::from(&s).set_linger(Some(Duration::ZERO));
            }
        });
        let agent = no_panic(ureq::AgentBuilder::new())
            .proxy(ureq::Proxy::new(format!("http://{addr}")).unwrap())
            .build();
        // About one in a hundred meets the reset before it writes CONNECT.
        for _ in 0..2000 {
            assert!(agent.get("https://target.test/").call().is_err());
        }
    }
}
