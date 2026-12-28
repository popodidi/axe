//! The node's half of a tunnel (design 2A c, 2B c): on `tunnel_open
//! {stream, tunnel}` from the server's control socket it checks the target
//! against its own policy, dials the target, dials the server back at
//! `/api/dispatcher/tunnel/<stream>` with its token (a WebSocket, so it
//! passes whatever the control socket passes), and joins the two. The
//! server parses and rewrites HTTP; the node only moves bytes. A
//! `protocol` of `tcp` or `shell` asks for a session of the owner's, which
//! this node may turn off (`[tunnels] tcp`, `shell`). The owner's end of a
//! TCP session (`axe tunnel tcp`) joins its own socket with the same
//! [`relay`], and so do both ends of a shell. The node runs a shell in
//! `axe pty --stdio`, a process of its own: it ends the shell and all its
//! jobs once the node's end of it closes, also when the node dies.
//!
//! The policy is the node's alone: loopback, plus its own `[tunnels] allow`
//! (never set by a bot or the server). A name is resolved once, and only
//! the resolved addresses the policy allows are dialled (no second lookup
//! for DNS rebinding to answer differently), and the server's own port is never a
//! target. The node itself listens on no port.
use std::io::{ErrorKind, Read, Write};
use std::net::{IpAddr, Ipv4Addr, Ipv6Addr, Shutdown, SocketAddr, TcpStream, ToSocketAddrs};
use std::os::fd::{AsRawFd, RawFd};
use std::os::unix::net::UnixStream;
use std::process::{Command, Stdio};
use std::sync::atomic::{AtomicU32, Ordering};
use std::sync::Arc;
use std::time::{Duration, Instant};

use axe_core::telemetry::child::Start;
use axe_core::telemetry::names::Program;
use axe_core::tunnel::{canonical, AllowEntry};
use axe_core::tunnel_session;
use axe_core::tunnel_wire::Activity;
use serde_json::{json, Value};
use tungstenite::client::IntoClientRequest;
use tungstenite::stream::MaybeTlsStream;
use tungstenite::{Bytes, Message, WebSocket};

use crate::pty::{self, Frame};

/// How long dialling the target or the server may take.
const DIAL_TIMEOUT: Duration = Duration::from_secs(5);
/// How long the server has to take the last bytes of a stream.
const CLOSE_WAIT: Duration = Duration::from_secs(5);
/// The server pings a session every 30 s: with nothing from it for this long
/// the connection is lost.
pub const LOST: Duration = Duration::from_secs(90);
/// Bytes moved per read, and so the largest frame.
const BUF: usize = 16 * 1024;
/// Where clouds serve an instance's credentials: never a target, not even
/// with `[tunnels] allow`.
const METADATA: [IpAddr; 7] = [
    IpAddr::V4(Ipv4Addr::new(169, 254, 169, 254)),
    IpAddr::V4(Ipv4Addr::new(169, 254, 170, 2)),
    IpAddr::V4(Ipv4Addr::new(169, 254, 170, 23)),
    IpAddr::V4(Ipv4Addr::new(100, 100, 100, 200)),
    IpAddr::V6(Ipv6Addr::new(0xfd00, 0xec2, 0, 0, 0, 0, 0, 0x254)),
    IpAddr::V6(Ipv6Addr::new(0xfd00, 0xec2, 0, 0, 0, 0, 0, 0x23)),
    IpAddr::V6(Ipv6Addr::new(0xfd20, 0xce, 0, 0, 0, 0, 0, 0x254)),
];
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
    /// talks to (`http[s]://host:port`). Bad entries were refused when the
    /// config loaded; any left are skipped.
    pub fn new(allow: &[String], server: &str) -> Policy {
        let (host, port) = server_addr(server).unwrap_or_default();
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
        if METADATA.contains(&ip) {
            return Err(Denied(format!(
                "{name}:{port} ({ip}) is a cloud metadata address: never a tunnel target"
            )));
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
    split_authority(url.strip_prefix("http://")?, 80)
}

/// The server's URL, `http://` or `https://`, as [`split_url`].
fn server_addr(url: &str) -> Option<(String, u16)> {
    match url.strip_prefix("https://") {
        Some(rest) => split_authority(rest, 443),
        None => split_url(url),
    }
}

fn split_authority(rest: &str, default_port: u16) -> Option<(String, u16)> {
    let authority = rest.split('/').next()?;
    let (host, port) = match authority.rsplit_once(':') {
        Some((h, p)) if !h.ends_with(':') && (h.starts_with('[') || !h.contains(':')) => {
            (h, p.parse().ok()?)
        }
        _ => (authority, default_port),
    };
    (!host.is_empty()).then(|| (host.to_string(), port))
}

/// How the node reaches the server for reverse connections, and what it
/// opens for it.
#[derive(Clone)]
pub struct Server {
    /// The server URL (`http[s]://host:port`).
    pub base: String,
    /// The node's client: each dial carries its credential, made fresh (a
    /// node identity's signed token is short-lived).
    pub client: crate::client::Client,
    /// How long a tunnelled connection may move no byte: the longest of the
    /// server's idle times (a WebSocket's); the server enforces its own.
    pub idle: Duration,
    /// This node's `[tunnels] tcp` and `shell`.
    pub tcp: bool,
    pub shell: bool,
    /// The shells open on this node, and `[tunnels] max_shell_sessions`.
    pub shells: Arc<AtomicU32>,
    pub max_shells: u32,
}

/// A shell's place among the node's.
struct Place(Arc<AtomicU32>);

impl Place {
    fn take(server: &Server) -> Option<Place> {
        let place = Place(Arc::clone(&server.shells));
        // Over the limit, `place` gives it back.
        (place.0.fetch_add(1, Ordering::SeqCst) < server.max_shells).then_some(place)
    }
}

impl Drop for Place {
    fn drop(&mut self) {
        self.0.fetch_sub(1, Ordering::SeqCst);
    }
}

/// Handles a `tunnel_open` from the control socket: answers at once (the
/// socket's loop serves everything else too) and does the work on its own
/// thread.
pub fn open(policy: &Arc<Policy>, server: &Server, q: &Value) -> Value {
    let stream = q["stream"].as_str().unwrap_or_default().to_string();
    if stream.is_empty()
        || !stream
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'-')
    {
        return json!({"error":"tunnel_open needs a stream"});
    }
    let off = |kind: &str| {
        let error =
            format!("{kind} sessions are turned off on this node ([tunnels] {kind} = false)");
        json!({"error": error, "denied": true})
    };
    let tcp = match q["protocol"].as_str().unwrap_or("http") {
        "http" => false,
        "tcp" if !server.tcp => return off("tcp"),
        "tcp" => true,
        "shell" if !server.shell => return off("shell"),
        "shell" => {
            let Some(place) = Place::take(server) else {
                let n = server.max_shells;
                let error = format!("{n} shells are open on it ([tunnels] max_shell_sessions)");
                return json!({"error": error});
            };
            let server = server.clone();
            std::thread::spawn(move || {
                if let Err(e) = shell(&server, &stream) {
                    axe_core::warn!("axe node: shell stream {stream}: {e:#}");
                }
                drop(place);
            });
            return json!({"ok":true});
        }
        kind => return json!({"error": format!("{kind} sessions are not supported by this node")}),
    };
    let target = if tcp {
        &q["target"]
    } else {
        &q["tunnel"]["target"]
    };
    let Some(target) = target.as_str().map(String::from) else {
        return json!({"error":"tunnel_open needs a target"});
    };
    let policy = Arc::clone(policy);
    let server = server.clone();
    std::thread::spawn(move || {
        if let Err(e) = answer(&server, &stream, connect(&policy, &target)) {
            axe_core::warn!("axe node: tunnel stream {stream}: {e:#}");
        }
    });
    json!({"ok":true})
}

fn resolve(host: &str, port: u16) -> std::io::Result<Vec<SocketAddr>> {
    Ok((host, port).to_socket_addrs()?.collect())
}

/// Dials `target` within `policy`; an error says whether the policy refused.
fn connect(policy: &Policy, target: &str) -> Result<TcpStream, (bool, String)> {
    let addrs = policy.check(target, &resolve).map_err(|d| (true, d.0))?;
    // The checked addresses only, in order; never a new lookup.
    dial(&addrs).map_err(|e| {
        let to = target.trim_start_matches("http://");
        (false, format!("cannot connect to {to}: {e}"))
    })
}

/// The first of `addrs` that answers.
fn dial(addrs: &[SocketAddr]) -> std::io::Result<TcpStream> {
    let mut last = std::io::ErrorKind::AddrNotAvailable.into();
    for addr in addrs {
        match TcpStream::connect_timeout(addr, DIAL_TIMEOUT) {
            Ok(s) => return Ok(s),
            Err(e) => last = e,
        }
    }
    Err(last)
}

/// Dials the server back for `stream` and joins it to the opened target, or
/// reports why there is none, so its client gets the reason at once.
fn answer(
    server: &Server,
    stream: &str,
    opened: Result<TcpStream, (bool, String)>,
) -> anyhow::Result<()> {
    match opened {
        Ok(up) => {
            up.set_nodelay(true)?;
            let path = format!("/api/dispatcher/tunnel/{stream}");
            let ws = dial_server(&server.client, &server.base, &path)?;
            relay(up, ws, server.idle, Side::Node)?;
            Ok(())
        }
        Err((denied, error)) => {
            let path = format!("/api/dispatcher/tunnel/{stream}");
            let denied = if denied { "1" } else { "" };
            let _: Value = server
                .client
                .clone()
                .fail_fast(DIAL_TIMEOUT)
                .get(&path, &[("error", &error), ("denied", denied)])?;
            anyhow::bail!(error)
        }
    }
}

pub type Socket = WebSocket<MaybeTlsStream<TcpStream>>;

/// What the server says first on a shell's stream.
#[derive(serde::Deserialize)]
struct Begin {
    cols: u16,
    rows: u16,
    /// The owner's token for this one shell (`axe shell --owner`): only ever
    /// in the environment of the shell and of its `axe pty`.
    token: Option<String>,
}

/// Dials the server back for `stream` and runs the user's shell on it.
fn shell(server: &Server, stream: &str) -> anyhow::Result<()> {
    let path = format!("/api/dispatcher/tunnel/{stream}");
    let mut ws = dial_server(&server.client, &server.base, &path)?;
    let begin: Begin = loop {
        match ws.read()? {
            // Its content stays out of the error.
            Message::Text(t) => match serde_json::from_str(&t) {
                Ok(b) => break b,
                Err(_) => anyhow::bail!("the server began it in a way this node does not know"),
            },
            Message::Close(_) => return Ok(()),
            _ => {}
        }
    };
    let (near, far) = UnixStream::pair()?;
    let exe = std::env::current_exe()?.display().to_string();
    // As Linux names a binary that an upgrade replaced.
    let mut cmd = Command::new(exe.strip_suffix(" (deleted)").unwrap_or(&exe));
    let (cols, rows) = (begin.cols.to_string(), begin.rows.to_string());
    cmd.args(["pty", "--stdio", "--cols", &cols, "--rows", &rows]);
    crate::dispatch::strip_node_token(&mut cmd);
    if let Some(token) = &begin.token {
        cmd.arg("--owner")
            .env("AXE_TOKEN", token)
            .env("AXE_SERVER", &server.base);
    }
    cmd.stdin(Stdio::from(std::os::fd::OwnedFd::from(far.try_clone()?)))
        .stdout(Stdio::from(std::os::fd::OwnedFd::from(far)))
        .stderr(Stdio::null());
    let started = cmd.spawn_as(Program::Axe);
    // It holds the other end of `near`.
    drop(cmd);
    let mut child = match started {
        Ok(c) => c,
        Err(e) => {
            let message = format!("the node cannot start a shell: {e}");
            let error = json!({"type": "error", "message": message}).to_string();
            let _ = ws.send(Message::text(error));
            let _ = ws.close(None);
            return Err(e.into());
        }
    };
    let end = relay(near, ws, LOST, Side::Shell);
    child.wait()?;
    end.map(drop)
}

/// Why the server refused a WebSocket.
#[derive(Debug)]
pub struct Refused {
    pub status: u16,
    pub message: String,
}

impl std::fmt::Display for Refused {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(&self.message)
    }
}

impl std::error::Error for Refused {}

/// A WebSocket to `path` of the server at `base`, with `client`'s
/// credential; [`Refused`] when it answers with an error.
pub fn dial_server(
    client: &crate::client::Client,
    base: &str,
    path: &str,
) -> anyhow::Result<Socket> {
    let base = base.trim_end_matches('/');
    let (host, port) =
        server_addr(base).ok_or_else(|| anyhow::anyhow!("bad server URL {base:?}"))?;
    let tcp = dial(&resolve(unbracket(&host), port)?)?;
    tcp.set_read_timeout(Some(DIAL_TIMEOUT * 2))?;
    tcp.set_write_timeout(Some(DIAL_TIMEOUT * 2))?;
    tcp.set_nodelay(true)?;
    let url = format!("{}{path}", base.replacen("http", "ws", 1));
    let mut request = url.into_client_request()?;
    let headers = request.headers_mut();
    headers.insert(
        crate::version::PROTOCOL_HEADER,
        crate::version::PROTOCOL.into(),
    );
    if let Some(t) = client.token()? {
        headers.insert("Authorization", format!("Bearer {t}").parse()?);
    }
    let config = Some(tunnel_session::socket_config());
    match tungstenite::client_tls_with_config(request, tcp, config, None) {
        Ok((ws, _)) => Ok(ws),
        Err(tungstenite::HandshakeError::Failure(tungstenite::Error::Http(r))) => {
            let status = r.status().as_u16();
            let body = r.body().as_deref().unwrap_or_default();
            let message = serde_json::from_slice::<Value>(body)
                .ok()
                .and_then(|v| v["error"].as_str().map(String::from))
                .unwrap_or_else(|| format!("the server refused the tunnel: HTTP {status}"));
            Err(Refused { status, message }.into())
        }
        Err(e) => Err(anyhow::anyhow!("cannot open a tunnel to the server: {e}")),
    }
}

fn tcp_of(ws: &Socket) -> anyhow::Result<&TcpStream> {
    match ws.get_ref() {
        MaybeTlsStream::Plain(s) => Ok(s),
        MaybeTlsStream::Rustls(s) => Ok(&s.sock),
        _ => anyhow::bail!("unsupported tunnel transport"),
    }
}

/// Whether an I/O error only says to wait.
fn waits(e: &std::io::Error) -> bool {
    matches!(e.kind(), ErrorKind::WouldBlock | ErrorKind::Interrupted)
}

/// The socket a tunnel's bytes come from and go to.
pub trait Local: Read + Write + AsRawFd {
    fn set_nonblocking(&self, on: bool) -> std::io::Result<()>;
    fn shutdown(&self, how: Shutdown) -> std::io::Result<()>;
}

impl Local for TcpStream {
    fn set_nonblocking(&self, on: bool) -> std::io::Result<()> {
        TcpStream::set_nonblocking(self, on)
    }
    fn shutdown(&self, how: Shutdown) -> std::io::Result<()> {
        TcpStream::shutdown(self, how)
    }
}

impl Local for UnixStream {
    fn set_nonblocking(&self, on: bool) -> std::io::Result<()> {
        UnixStream::set_nonblocking(self, on)
    }
    fn shutdown(&self, how: Shutdown) -> std::io::Result<()> {
        UnixStream::shutdown(self, how)
    }
}

/// Which end of the tunnel [`relay`] runs on.
#[derive(Clone, Copy, PartialEq, Eq)]
pub enum Side {
    /// The target's: its end of stream ends the tunnel.
    Node,
    /// The owner's: its end of stream is sent as `eof`, and what the target
    /// still answers comes back.
    Client,
    /// Either end of a shell: `up` speaks the frames of [`pty`], so control
    /// passes too, and its end of stream ends the session.
    Shell,
}

/// Joins `up` and the WebSocket `ws`, bytes to binary frames and back, until
/// either ends or nothing comes or goes for `idle` (the server pings a quiet
/// session); then closes both. One thread serves both ways, and reads a side
/// only when the other took what was read last, so a slow side slows the
/// other. Returns why the server's side ended it, when it was cut short. A
/// shell counts only what the server sends as life: output goes on into a
/// connection that is lost.
pub fn relay(
    mut up: impl Local,
    mut ws: Socket,
    idle: Duration,
    side: Side,
) -> anyhow::Result<Option<String>> {
    let lost = || Some("the connection to the server was lost".to_string());
    let act = Activity::new(idle);
    let mut cut = None;
    let shell = side == Side::Shell;
    // What `up` sent of a frame ([`Side::Shell`]).
    let mut held = Vec::new();
    // `up` sent all it has.
    let mut ended = false;
    up.set_nonblocking(true)?;
    tcp_of(&ws)?.set_nonblocking(true)?;
    let mut buf = vec![0; BUF];
    // A frame on its way to `up`, and whether `ws` still holds bytes to send.
    let mut frame = Bytes::new();
    let mut unsent = false;
    loop {
        let mut moved = false;
        if frame.is_empty() {
            match ws.read() {
                Ok(Message::Binary(b)) if shell => {
                    frame = Frame::encode(Frame::Bytes, &b).into();
                    moved = true;
                    act.touch();
                }
                Ok(Message::Binary(b)) => (frame, moved) = (b, true),
                Ok(Message::Close(_)) => break,
                Ok(Message::Text(t)) if shell => {
                    frame = Frame::encode(Frame::Control, t.as_bytes()).into();
                    moved = true;
                    act.touch();
                }
                Ok(Message::Text(t)) => {
                    let v: Value = serde_json::from_str(&t).unwrap_or_default();
                    match v["type"].as_str() {
                        Some("eof") => drop(up.shutdown(Shutdown::Write)),
                        Some("error") => cut = v["message"].as_str().map(String::from),
                        _ => {}
                    }
                    moved = true;
                    act.touch();
                }
                Ok(_) => {
                    moved = true;
                    act.touch();
                }
                Err(tungstenite::Error::Io(e)) if waits(&e) => {}
                Err(_) => {
                    cut = cut.or_else(lost);
                    break;
                }
            }
        }
        if !frame.is_empty() {
            match up.write(&frame) {
                Ok(n) => {
                    frame = frame.slice(n..);
                    moved = true;
                    if !shell {
                        act.touch();
                    }
                }
                Err(e) if waits(&e) => {}
                Err(_) => break,
            }
        }
        if !unsent && !ended {
            let ready = match shell {
                true => pty::take_frame(&mut held)?,
                false => None,
            };
            let read = match ready {
                Some(_) => Ok(0),
                None => up.read(&mut buf),
            };
            match read {
                Ok(0) if ready.is_none() && side != Side::Client => break,
                Ok(n) if ready.is_none() && shell => {
                    held.extend_from_slice(&buf[..n]);
                    moved = true;
                }
                Ok(n) => {
                    let message = match ready {
                        Some(Frame::Bytes(b)) => Message::binary(b),
                        Some(Frame::Control(c)) => {
                            Message::text(String::from_utf8_lossy(&c).into_owned())
                        }
                        None if n == 0 => {
                            ended = true;
                            Message::text(json!({"type": "eof"}).to_string())
                        }
                        None => Message::binary(buf[..n].to_vec()),
                    };
                    match ws.write(message) {
                        Ok(()) => {}
                        Err(tungstenite::Error::Io(e)) if waits(&e) => {}
                        Err(_) => {
                            cut = cut.or_else(lost);
                            break;
                        }
                    }
                    (unsent, moved) = (true, true);
                    if !shell {
                        act.touch();
                    }
                }
                Err(e) if waits(&e) => {}
                Err(_) => break,
            }
        }
        if unsent {
            match ws.flush() {
                Ok(()) => (unsent, moved) = (false, true),
                Err(tungstenite::Error::Io(e)) if waits(&e) => {}
                Err(_) => {
                    cut = cut.or_else(lost);
                    break;
                }
            }
        }
        if !moved {
            // An owner's program that takes nothing holds the server's pings
            // back too: that is no lost connection.
            if act.expired() && (side != Side::Client || frame.is_empty()) {
                cut = lost();
                break;
            }
            let on = |fd: RawFd, read: bool, write: bool| libc::pollfd {
                // Nothing to do on it now: poll skips a negative descriptor.
                fd: if read || write { fd } else { -1 },
                events: if read { libc::POLLIN } else { 0 } | if write { libc::POLLOUT } else { 0 },
                revents: 0,
            };
            let mut fds = [
                on(tcp_of(&ws)?.as_raw_fd(), frame.is_empty(), unsent),
                on(up.as_raw_fd(), !unsent && !ended, !frame.is_empty()),
            ];
            // SAFETY: both descriptors live through the call, and the array
            // has the length given.
            unsafe { libc::poll(fds.as_mut_ptr(), 2, act.tick().as_millis() as i32) };
        }
    }
    // What the target sent last still goes out, then a close the server
    // answers once it read all of it.
    let tcp = tcp_of(&ws)?;
    tcp.set_nonblocking(false)?;
    tcp.set_read_timeout(Some(CLOSE_WAIT))?;
    tcp.set_write_timeout(Some(CLOSE_WAIT))?;
    let _ = up.shutdown(Shutdown::Both);
    if ws.close(None).is_ok() {
        let until = Instant::now() + CLOSE_WAIT;
        while Instant::now() < until && ws.read().is_ok() {}
    }
    Ok(cut)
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
    fn metadata_addresses_are_refused_even_when_allowed() {
        let allow = [
            "0.0.0.0/0".to_string(),
            "::/0".into(),
            "meta.example".into(),
        ];
        let p = Policy::new(&allow, "https://axe.example");
        assert!(p
            .check("http://10.0.0.5:80", &fixed(vec!["10.0.0.5"]))
            .is_ok());
        for ip in [
            "169.254.169.254",
            "169.254.170.2",
            "::ffff:169.254.169.254",
            "fd00:ec2::254",
        ] {
            let e = p.check("http://meta.example:80", &fixed(vec![ip]));
            assert!(e.unwrap_err().0.contains("metadata"), "{ip}");
        }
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
        assert_eq!(server_addr("https://a"), Some(("a".into(), 443)));
        assert_eq!(server_addr("https://a:1/"), Some(("a".into(), 1)));
        assert_eq!(server_addr("http://a:1"), Some(("a".into(), 1)));
    }
}
