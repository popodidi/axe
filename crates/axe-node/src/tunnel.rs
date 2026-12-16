//! The node's half of a tunnel (design 2A c, 2B c): on `tunnel_open
//! {stream, tunnel}` from the server's control socket it checks the target
//! against its own policy, dials the target, dials the server back at
//! `/api/dispatcher/tunnel/<stream>` with its token, and splices the two
//! sockets. The server parses and rewrites HTTP; the node only moves bytes.
//!
//! The policy is the node's alone: loopback, plus its own `[tunnels] allow`
//! (never set by a bot or the server). A name is resolved once, and only
//! the resolved addresses the policy allows are dialled (no second lookup
//! for DNS rebinding to answer differently), and the server's own port is never a
//! target. The node itself listens on no port.
use std::io::{BufReader, Write};
use std::net::{IpAddr, SocketAddr, TcpStream, ToSocketAddrs};
use std::sync::atomic::AtomicU64;
use std::sync::Arc;
use std::time::Duration;

use axe_core::tunnel::{canonical, AllowEntry};
use axe_core::tunnel_wire::{self, Activity};
use serde_json::{json, Value};

/// How long dialling the target or the server may take.
const DIAL_TIMEOUT: Duration = Duration::from_secs(5);
/// The server's default listen port, denied on loopback even when the node
/// reaches the server elsewhere (a pod shares its loopback).
const SERVER_DEFAULT_PORT: u16 = 8790;

/// What the node's tunnels may reach.
#[derive(Debug, Clone)]
pub struct Policy {
    allow: Vec<AllowEntry>,
    /// Ports never dialled on a local address or on `server_ips`: the
    /// server's listen port.
    deny_ports: Vec<u16>,
    /// The server's addresses, as resolved when the node started.
    server_ips: Vec<IpAddr>,
}

/// Why a target was refused.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Denied(pub String);

impl Policy {
    /// The policy from the node's `[tunnels] allow` and the server URL it
    /// talks to (`http://host:port`). Bad entries were refused when the
    /// config loaded; any left are skipped.
    pub fn new(allow: &[String], server: &str) -> Policy {
        let (host, port) = split_url(server).unwrap_or_default();
        let mut deny_ports = vec![SERVER_DEFAULT_PORT];
        if port != 0 && port != SERVER_DEFAULT_PORT {
            deny_ports.push(port);
        }
        let server_ips = (unbracket(&host), port)
            .to_socket_addrs()
            .map(|a| a.map(|a| canonical(a.ip())).collect())
            .unwrap_or_default();
        Policy {
            allow: allow
                .iter()
                .filter_map(|a| AllowEntry::parse(a).ok())
                .collect(),
            deny_ports,
            server_ips,
        }
    }

    /// Checks `target` (`http://<host>:<port>`), resolving its host once
    /// with `resolve`, and returns the addresses to dial, in the resolver's
    /// order: each one it resolved to that the policy allows (`localhost`
    /// may be `::1` and `127.0.0.1`). Refused when none is allowed, with
    /// the first address's reason.
    pub fn check(
        &self,
        target: &str,
        resolve: &dyn Fn(&str, u16) -> std::io::Result<Vec<SocketAddr>>,
    ) -> Result<Vec<SocketAddr>, Denied> {
        let (host, port) =
            split_url(target).ok_or_else(|| Denied(format!("bad tunnel target {target:?}")))?;
        let name = unbracket(&host).to_ascii_lowercase();
        let addrs =
            resolve(&name, port).map_err(|e| Denied(format!("cannot resolve {name}: {e}")))?;
        let mut allowed = Vec::new();
        let mut first_denied = None;
        for addr in addrs {
            match self.check_addr(&name, canonical(addr.ip()), port) {
                Ok(a) if !allowed.contains(&a) => allowed.push(a),
                Ok(_) => {}
                Err(d) => {
                    first_denied.get_or_insert(d);
                }
            }
        }
        if allowed.is_empty() {
            return Err(
                first_denied.unwrap_or_else(|| Denied(format!("{name} resolves to no address")))
            );
        }
        Ok(allowed)
    }

    /// One resolved address of target `name`.
    fn check_addr(&self, name: &str, ip: IpAddr, port: u16) -> Result<SocketAddr, Denied> {
        let local = ip.is_loopback() || ip.is_unspecified();
        if self.deny_ports.contains(&port) && (local || self.server_ips.contains(&ip)) {
            return Err(Denied(format!(
                "{name}:{port} is the axe server's own port: never a tunnel target"
            )));
        }
        if ip.is_unspecified() {
            return Err(Denied(format!("{name} resolves to {ip}: not a target")));
        }
        if !ip.is_loopback() && !self.allow.iter().any(|a| a.matches(name, ip, port)) {
            return Err(Denied(format!(
                "{name}:{port} ({ip}) is not loopback and not in this node's [tunnels] allow"
            )));
        }
        Ok(SocketAddr::new(ip, port))
    }
}

fn unbracket(host: &str) -> &str {
    host.strip_prefix('[')
        .and_then(|h| h.strip_suffix(']'))
        .unwrap_or(host)
}

/// `http://host:port[/...]` as (host, port); host keeps IPv6 brackets.
fn split_url(url: &str) -> Option<(String, u16)> {
    let rest = url.strip_prefix("http://")?;
    let authority = rest.split('/').next()?;
    let (host, port) = match authority.rsplit_once(':') {
        Some((h, p)) if !h.ends_with(':') && (h.starts_with('[') || !h.contains(':')) => {
            (h, p.parse().ok()?)
        }
        _ => (authority, 80),
    };
    (!host.is_empty()).then(|| (host.to_string(), port))
}

/// How the node reaches the server for reverse connections.
#[derive(Clone)]
pub struct Server {
    /// The server URL (`http://host:port`): v1 reverse connections are
    /// plain TCP, so an `https://` server takes no tunnels.
    pub base: String,
    /// The node's client: each dial carries its credential, made fresh (a
    /// node identity's signed token is short-lived).
    pub client: crate::client::Client,
    /// How long a spliced connection may move no byte: the longest of the
    /// server's idle times (a WebSocket's); the server enforces its own.
    pub idle: Duration,
}

/// Handles a `tunnel_open` from the control socket: answers at once (the
/// relay is lockstep) and does the work on its own thread.
pub fn open(policy: &Arc<Policy>, server: &Server, q: &Value) -> Value {
    let stream = q["stream"].as_str().unwrap_or_default().to_string();
    let target = q["tunnel"]["target"]
        .as_str()
        .unwrap_or_default()
        .to_string();
    if stream.is_empty()
        || !stream
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'-')
        || target.is_empty()
    {
        return json!({"error":"tunnel_open needs a stream and a tunnel target"});
    }
    let policy = Arc::clone(policy);
    let server = server.clone();
    std::thread::spawn(move || {
        if let Err(e) = serve(&policy, &server, &stream, &target) {
            axe_core::warn!("axe node: tunnel stream {stream}: {e:#}");
        }
    });
    json!({"ok":true})
}

fn resolve(host: &str, port: u16) -> std::io::Result<Vec<SocketAddr>> {
    Ok((host, port).to_socket_addrs()?.collect())
}

fn serve(policy: &Policy, server: &Server, stream: &str, target: &str) -> anyhow::Result<()> {
    let dialled = policy
        .check(target, &resolve)
        .map_err(|d| (true, d.0))
        .and_then(|addrs| {
            // The checked addresses only, in order; never a new lookup.
            let mut last = None;
            for addr in &addrs {
                match TcpStream::connect_timeout(addr, DIAL_TIMEOUT) {
                    Ok(s) => return Ok(s),
                    Err(e) => last = Some(e),
                }
            }
            let e = last.map(|e| e.to_string()).unwrap_or_default();
            Err((false, format!("cannot connect to {target}: {e}")))
        });
    let up = match dialled {
        Ok(up) => up,
        Err((denied, error)) => {
            // Tell the server, so the browser gets the reason at once.
            let _ = dial_server(server, stream, Some((denied, &error)))?;
            anyhow::bail!(error);
        }
    };
    let down = dial_server(server, stream, None)?;
    splice(up, down, server.idle);
    Ok(())
}

/// Dials the server's `/api/dispatcher/tunnel/<stream>`; with `failed`, only
/// reports why the target is not reached.
fn dial_server(
    server: &Server,
    stream: &str,
    failed: Option<(bool, &str)>,
) -> anyhow::Result<BufReader<TcpStream>> {
    let base = server.base.trim_end_matches('/');
    let (host, port) = split_url(base).ok_or_else(|| {
        anyhow::anyhow!(
            "tunnels need an http:// server URL on the node in this version, not {base}"
        )
    })?;
    let addr = (unbracket(&host), port)
        .to_socket_addrs()?
        .next()
        .ok_or_else(|| anyhow::anyhow!("{host} resolves to no address"))?;
    let mut s = TcpStream::connect_timeout(&addr, DIAL_TIMEOUT)?;
    s.set_read_timeout(Some(DIAL_TIMEOUT * 2))?;
    s.set_write_timeout(Some(DIAL_TIMEOUT * 2))?;
    let query = match failed {
        Some((denied, error)) => format!(
            "?error={}{}",
            axe_core::channel::pct_encode(error),
            if denied { "&denied=1" } else { "" }
        ),
        None => String::new(),
    };
    let auth = server
        .client
        .token()?
        .map(|t| format!("Authorization: Bearer {t}\r\n"))
        .unwrap_or_default();
    let authority = if port == 80 {
        host.clone()
    } else {
        format!("{host}:{port}")
    };
    write!(
        s,
        "GET /api/dispatcher/tunnel/{stream}{query} HTTP/1.1\r\nHost: {authority}\r\n{auth}{header}: {protocol}\r\nConnection: Upgrade\r\nUpgrade: axe-tunnel\r\nContent-Length: 0\r\n\r\n",
        header = crate::version::PROTOCOL_HEADER,
        protocol = crate::version::PROTOCOL,
    )?;
    s.flush()?;
    let mut r = BufReader::new(s);
    let act = Activity::new(DIAL_TIMEOUT * 2);
    let head = tunnel_wire::read_head(&mut r, &act)?
        .ok_or_else(|| anyhow::anyhow!("the server closed the tunnel stream"))?;
    match (failed, head.status()) {
        (None, Some(101)) => Ok(r),
        (Some(_), _) => Ok(r),
        (None, status) => anyhow::bail!("the server answered {status:?} for the tunnel stream"),
    }
}

/// Copies both ways until either side ends or neither moves a byte for
/// `idle`, then closes both.
fn splice(up: TcpStream, down: BufReader<TcpStream>, idle: Duration) {
    let act = Activity::new(idle);
    let down_w = match down.get_ref().try_clone() {
        Ok(s) => s,
        Err(_) => return,
    };
    let count = AtomicU64::new(0);
    for s in [&up, down.get_ref()] {
        let _ = s.set_read_timeout(Some(act.tick()));
        let _ = s.set_write_timeout(Some(idle));
    }
    let mut down = down;
    std::thread::scope(|scope| {
        scope.spawn(|| {
            let mut r = BufReader::new(&up);
            let _ = tunnel_wire::pump(&mut r, &mut &down_w, &act, None, &count);
            let _ = down_w.shutdown(std::net::Shutdown::Both);
            let _ = up.shutdown(std::net::Shutdown::Both);
        });
        let _ = tunnel_wire::pump(&mut down, &mut &up, &act, None, &count);
        let _ = up.shutdown(std::net::Shutdown::Both);
        let _ = down_w.shutdown(std::net::Shutdown::Both);
    });
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::cell::Cell;

    fn fixed(addrs: Vec<&'static str>) -> impl Fn(&str, u16) -> std::io::Result<Vec<SocketAddr>> {
        move |_, port| {
            Ok(addrs
                .iter()
                .map(|a| SocketAddr::new(a.parse().unwrap(), port))
                .collect())
        }
    }

    #[test]
    fn loopback_is_allowed_and_other_hosts_need_the_allowlist() {
        let p = Policy::new(&[], "http://127.0.0.1:8790");
        let ok = p.check("http://127.0.0.1:5173", &fixed(vec!["127.0.0.1"]));
        assert_eq!(ok, Ok(vec!["127.0.0.1:5173".parse().unwrap()]));
        assert!(p.check("http://[::1]:5173", &fixed(vec!["::1"])).is_ok());
        assert!(p
            .check("http://localhost:5173", &fixed(vec!["127.0.0.1"]))
            .is_ok());
        for (t, ip) in [
            ("http://10.0.0.5:80", "10.0.0.5"),
            ("http://169.254.169.254:80", "169.254.169.254"),
            ("http://devbox.lan:3000", "192.168.0.20"),
            ("http://0.0.0.0:3000", "0.0.0.0"),
        ] {
            let e = p.check(t, &fixed(vec![ip])).unwrap_err();
            assert!(!e.0.is_empty(), "{t}");
        }
        let p = Policy::new(
            &[
                "devbox.lan:3000".into(),
                "10.0.0.0/24".into(),
                "[fd00::1]:8080".into(),
            ],
            "http://127.0.0.1:8790",
        );
        assert!(p
            .check("http://devbox.lan:3000", &fixed(vec!["192.168.0.20"]))
            .is_ok());
        assert!(p
            .check("http://devbox.lan:3001", &fixed(vec!["192.168.0.20"]))
            .is_err());
        assert!(p
            .check("http://10.0.0.5:80", &fixed(vec!["10.0.0.5"]))
            .is_ok());
        assert!(p
            .check("http://10.0.1.5:80", &fixed(vec!["10.0.1.5"]))
            .is_err());
        assert!(p
            .check("http://[fd00::1]:8080", &fixed(vec!["fd00::1"]))
            .is_ok());
        assert!(p
            .check("http://[fd00::1]:8081", &fixed(vec!["fd00::1"]))
            .is_err());
    }

    #[test]
    fn the_servers_port_is_never_a_target() {
        let p = Policy::new(&[], "http://127.0.0.1:9000");
        for t in [
            "http://127.0.0.1:8790",
            "http://127.0.0.1:9000",
            "http://[::1]:8790",
            "http://0.0.0.0:8790",
        ] {
            let ip = t.trim_start_matches("http://").rsplit_once(':').unwrap().0;
            let ip: &'static str = Box::leak(unbracket(ip).to_string().into_boxed_str());
            let e = p.check(t, &fixed(vec![ip])).unwrap_err();
            assert!(e.0.contains("axe server's own port"), "{t}: {e:?}");
        }
        // Another loopback port is fine.
        assert!(p
            .check("http://127.0.0.1:9001", &fixed(vec!["127.0.0.1"]))
            .is_ok());
    }

    #[test]
    fn a_name_is_resolved_once_and_that_address_is_dialled() {
        let p = Policy::new(&[], "http://127.0.0.1:8790");
        // A rebinding resolver: loopback first, the metadata server after.
        let calls = Cell::new(0);
        let rebinding = |_: &str, port: u16| {
            calls.set(calls.get() + 1);
            let ip = if calls.get() == 1 {
                "127.0.0.1"
            } else {
                "169.254.169.254"
            };
            Ok(vec![SocketAddr::new(ip.parse().unwrap(), port)])
        };
        let addr = p.check("http://rebind.example:3000", &rebinding).unwrap();
        assert_eq!(calls.get(), 1);
        assert_eq!(addr, vec!["127.0.0.1:3000".parse().unwrap()]);
        // The other way round: the first answer decides, and it is refused.
        let calls = Cell::new(0);
        let rebinding = |_: &str, port: u16| {
            calls.set(calls.get() + 1);
            let ip = if calls.get() == 1 {
                "169.254.169.254"
            } else {
                "127.0.0.1"
            };
            Ok(vec![SocketAddr::new(ip.parse().unwrap(), port)])
        };
        assert!(p.check("http://rebind.example:3000", &rebinding).is_err());
        assert_eq!(calls.get(), 1);
        // A name in the allowlist dials what it resolved to, mapped
        // addresses compare as IPv4.
        let p = Policy::new(&["10.1.0.0/16".into()], "http://127.0.0.1:8790");
        let addr = p
            .check("http://app.lan:80", &fixed(vec!["::ffff:10.1.2.3"]))
            .unwrap();
        assert_eq!(addr, vec!["10.1.2.3:80".parse().unwrap()]);
        // A name resolving to several addresses: the allowed ones, in the
        // resolver's order (both loopbacks for `localhost`), never the rest.
        let p = Policy::new(&[], "http://127.0.0.1:8790");
        let addrs = p
            .check(
                "http://localhost:3000",
                &fixed(vec!["::1", "169.254.169.254", "127.0.0.1"]),
            )
            .unwrap();
        let want: Vec<SocketAddr> = vec![
            "[::1]:3000".parse().unwrap(),
            "127.0.0.1:3000".parse().unwrap(),
        ];
        assert_eq!(addrs, want);
    }

    #[test]
    fn urls_split_into_host_and_port() {
        assert_eq!(split_url("http://a:1"), Some(("a".into(), 1)));
        assert_eq!(split_url("http://a"), Some(("a".into(), 80)));
        assert_eq!(split_url("http://a:1/x"), Some(("a".into(), 1)));
        assert_eq!(split_url("http://[::1]:2"), Some(("[::1]".into(), 2)));
        assert_eq!(split_url("https://a:1"), None);
    }
}
