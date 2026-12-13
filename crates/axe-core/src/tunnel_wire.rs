//! A tunnel's bytes on the wire: HTTP/1.1 heads read and rewritten, bodies
//! framed and streamed, and the raw splice after `101 Switching Protocols`.
//!
//! The server (`axe-server` `server.rs`) parses and rewrites each request
//! head before it goes to the app and each response head before it goes to
//! the browser (R2, R8 in the tunnel design); bodies stream through in
//! bounded buffers, framed by `Content-Length` or chunked encoding, so one
//! request is one connection (`Connection: close` in v1) and a pipelined
//! second request is never forwarded. The node (`axe-node` `tunnel.rs`)
//! only splices sockets, with [`pump`].
//!
//! Every read waits at most [`Activity::tick`] and gives up once the whole
//! connection (both directions) moved no byte for its idle time.
use std::io::{self, BufRead, Write};
use std::net::IpAddr;
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::{Duration, Instant};

/// The largest head (request or response line and headers) a tunnel reads.
pub const MAX_HEAD: usize = 64 * 1024;
/// The longest chunk-size or trailer line.
const MAX_LINE: usize = 8 * 1024;
/// Bytes moved per read.
const BUF: usize = 16 * 1024;

/// When a tunnelled connection last moved a byte, shared by its directions,
/// and how long it may stay idle.
pub struct Activity {
    start: Instant,
    last_ms: AtomicU64,
    idle_ms: AtomicU64,
}

impl Activity {
    pub fn new(idle: Duration) -> Activity {
        Activity {
            start: Instant::now(),
            last_ms: AtomicU64::new(0),
            idle_ms: AtomicU64::new(idle.as_millis().max(1) as u64),
        }
    }

    fn now_ms(&self) -> u64 {
        self.start.elapsed().as_millis() as u64
    }

    /// Bytes moved now.
    pub fn touch(&self) {
        self.last_ms.store(self.now_ms(), Ordering::Relaxed);
    }

    /// A new idle time from now on (a WebSocket's, after `101`).
    pub fn set_idle(&self, idle: Duration) {
        self.idle_ms
            .store(idle.as_millis().max(1) as u64, Ordering::Relaxed);
        self.touch();
    }

    /// No byte moved either way for the idle time.
    pub fn expired(&self) -> bool {
        self.now_ms()
            .saturating_sub(self.last_ms.load(Ordering::Relaxed))
            >= self.idle_ms.load(Ordering::Relaxed)
    }

    /// How long one socket read waits before checking [`Activity::expired`]:
    /// a quarter of the idle time, from 50 ms to 5 s.
    pub fn tick(&self) -> Duration {
        Duration::from_millis((self.idle_ms.load(Ordering::Relaxed) / 4).clamp(50, 5000))
    }

    fn timed_out() -> io::Error {
        io::Error::new(io::ErrorKind::TimedOut, "tunnel idle timeout")
    }
}

fn waiting(e: &io::Error) -> bool {
    matches!(
        e.kind(),
        io::ErrorKind::WouldBlock | io::ErrorKind::TimedOut | io::ErrorKind::Interrupted
    )
}

/// Waits for bytes in `r`; `false` at the end of the stream.
fn ready<R: BufRead>(r: &mut R, act: &Activity) -> io::Result<bool> {
    loop {
        match r.fill_buf() {
            Ok(b) => return Ok(!b.is_empty()),
            Err(e) if waiting(&e) => {
                if act.expired() {
                    return Err(Activity::timed_out());
                }
            }
            Err(e) => return Err(e),
        }
    }
}

/// One line with its `\n` (at most `max` bytes); empty at the end of the
/// stream before any byte.
pub fn read_line<R: BufRead>(r: &mut R, act: &Activity, max: usize) -> io::Result<Vec<u8>> {
    let mut out = Vec::new();
    loop {
        if !ready(r, act)? {
            if out.is_empty() {
                return Ok(out);
            }
            return Err(io::ErrorKind::UnexpectedEof.into());
        }
        let buf = r.fill_buf()?;
        let (n, done) = match buf.iter().position(|b| *b == b'\n') {
            Some(i) => (i + 1, true),
            None => (buf.len(), false),
        };
        out.extend_from_slice(&buf[..n]);
        r.consume(n);
        act.touch();
        if out.len() > max {
            return Err(io::Error::new(io::ErrorKind::InvalidData, "line too long"));
        }
        if done {
            return Ok(out);
        }
    }
}

/// Copies `r` to `w` until the end of `r`, or exactly `limit` bytes
/// (`UnexpectedEof` if `r` ends first). Returns the bytes copied, also
/// added to `count` as they go.
pub fn pump<R: BufRead, W: Write>(
    r: &mut R,
    w: &mut W,
    act: &Activity,
    limit: Option<u64>,
    count: &AtomicU64,
) -> io::Result<u64> {
    let mut done = 0u64;
    loop {
        if limit.is_some_and(|l| done >= l) {
            return Ok(done);
        }
        if !ready(r, act)? {
            if limit.is_some() {
                return Err(io::ErrorKind::UnexpectedEof.into());
            }
            w.flush()?;
            return Ok(done);
        }
        let buf = r.fill_buf()?;
        let n = match limit {
            Some(l) => buf
                .len()
                .min(usize::try_from(l - done).unwrap_or(usize::MAX)),
            None => buf.len(),
        }
        .min(BUF);
        w.write_all(&buf[..n])?;
        r.consume(n);
        done += n as u64;
        count.fetch_add(n as u64, Ordering::Relaxed);
        act.touch();
    }
}

fn write_counted<W: Write>(w: &mut W, b: &[u8], count: &AtomicU64) -> io::Result<()> {
    w.write_all(b)?;
    count.fetch_add(b.len() as u64, Ordering::Relaxed);
    Ok(())
}

fn invalid(msg: &'static str) -> io::Error {
    io::Error::new(io::ErrorKind::InvalidData, msg)
}

/// The error a body over its cap ends with.
pub const TOO_LARGE: &str = "body over the tunnel's cap";

/// Copies one chunked body (its chunks, the last chunk and any trailers)
/// as it is, refusing more than `cap` data bytes. Returns the bytes copied.
pub fn copy_chunked<R: BufRead, W: Write>(
    r: &mut R,
    w: &mut W,
    act: &Activity,
    cap: Option<u64>,
    count: &AtomicU64,
) -> io::Result<u64> {
    let start = count.load(Ordering::Relaxed);
    let mut data = 0u64;
    loop {
        let line = read_line(r, act, MAX_LINE)?;
        if line.is_empty() {
            return Err(io::ErrorKind::UnexpectedEof.into());
        }
        let text = std::str::from_utf8(&line).map_err(|_| invalid("bad chunk size"))?;
        let size = text.split(';').next().unwrap_or("").trim();
        if size.is_empty() || size.len() > 15 || !size.bytes().all(|b| b.is_ascii_hexdigit()) {
            return Err(invalid("bad chunk size"));
        }
        let size = u64::from_str_radix(size, 16).map_err(|_| invalid("bad chunk size"))?;
        data += size;
        if cap.is_some_and(|c| data > c) {
            return Err(invalid(TOO_LARGE));
        }
        write_counted(w, &line, count)?;
        if size == 0 {
            // Trailers, then the empty line.
            loop {
                let line = read_line(r, act, MAX_LINE)?;
                if line.is_empty() {
                    return Err(io::ErrorKind::UnexpectedEof.into());
                }
                write_counted(w, &line, count)?;
                if line == b"\r\n" || line == b"\n" {
                    w.flush()?;
                    return Ok(count.load(Ordering::Relaxed) - start);
                }
            }
        }
        pump(r, w, act, Some(size), count)?;
        let end = read_line(r, act, 2)?;
        if end != b"\r\n" && end != b"\n" {
            return Err(invalid("bad chunk end"));
        }
        write_counted(w, &end, count)?;
        // Each chunk reaches the other side as it comes (SSE).
        w.flush()?;
    }
}

/// A head as read: its first line and its headers in order, names as sent.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Head {
    pub line: String,
    pub headers: Vec<(String, String)>,
}

impl Head {
    /// The first value of header `name` (any case).
    pub fn get(&self, name: &str) -> Option<&str> {
        get(&self.headers, name)
    }

    /// A response's status code.
    pub fn status(&self) -> Option<u16> {
        let mut parts = self.line.split(' ');
        let version = parts.next()?;
        if !version.starts_with("HTTP/1.") {
            return None;
        }
        parts
            .next()
            .filter(|s| s.len() == 3)
            .and_then(|s| s.parse().ok())
    }
}

/// The first value of header `name` (any case) in `headers`.
pub fn get<'a>(headers: &'a [(String, String)], name: &str) -> Option<&'a str> {
    all(headers, name).next()
}

fn all<'a, 'n>(
    headers: &'a [(String, String)],
    name: &'n str,
) -> impl Iterator<Item = &'a str> + use<'a, 'n> {
    headers
        .iter()
        .filter(move |(k, _)| k.eq_ignore_ascii_case(name))
        .map(|(_, v)| v.as_str())
}

/// The comma-separated tokens of every `name` header, lowercased.
fn tokens(headers: &[(String, String)], name: &str) -> Vec<String> {
    all(headers, name)
        .flat_map(|v| v.split(','))
        .map(|t| t.trim().to_ascii_lowercase())
        .filter(|t| !t.is_empty())
        .collect()
}

/// An HTTP token (a method or a header name).
pub fn token_ok(name: &str) -> bool {
    !name.is_empty()
        && name
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b"!#$%&'*+-.^_`|~".contains(&b))
}

/// A header a tunnel passes on: a token name and a value with no control
/// character but tab (a bare CR would split it for some apps).
pub fn header_ok(name: &str, value: &str) -> bool {
    token_ok(name) && value.bytes().all(|b| b == b'\t' || !b.is_ascii_control())
}

/// Reads one head (up to [`MAX_HEAD`] bytes); `None` when the stream ends
/// before a byte of it.
pub fn read_head<R: BufRead>(r: &mut R, act: &Activity) -> io::Result<Option<Head>> {
    let mut total = 0usize;
    let mut first: Option<String> = None;
    let mut headers = Vec::new();
    loop {
        let line = read_line(r, act, MAX_HEAD - total)?;
        if line.is_empty() {
            if first.is_none() {
                return Ok(None);
            }
            return Err(io::ErrorKind::UnexpectedEof.into());
        }
        total += line.len();
        let line = String::from_utf8(line).map_err(|_| invalid("head is not UTF-8"))?;
        let line = line.trim_end_matches(['\r', '\n']);
        if first.is_none() {
            first = Some(line.to_string());
            continue;
        }
        if line.is_empty() {
            break;
        }
        // Folded lines are obsolete and a smuggling trick: refused.
        if line.starts_with([' ', '\t']) {
            return Err(invalid("folded header"));
        }
        let (k, v) = line.split_once(':').ok_or_else(|| invalid("bad header"))?;
        let v = v.trim();
        if !header_ok(k, v) {
            return Err(invalid("bad header"));
        }
        headers.push((k.to_string(), v.to_string()));
    }
    Ok(Some(Head {
        line: first.unwrap_or_default(),
        headers,
    }))
}

/// How a body is framed.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Body {
    None,
    Length(u64),
    Chunked,
    /// Until the sender closes (a response without length or chunks).
    UntilClose,
}

/// A request body's framing, or the status and reason to refuse it with:
/// both `Transfer-Encoding` and `Content-Length`, differing lengths, or a
/// coding other than `chunked` are refused, as request smuggling hides in
/// exactly those.
pub fn request_body(headers: &[(String, String)]) -> Result<Body, (u16, &'static str)> {
    let te = tokens(headers, "transfer-encoding");
    let lengths: Vec<&str> = all(headers, "content-length").collect();
    if !te.is_empty() || get(headers, "transfer-encoding").is_some() {
        if !lengths.is_empty() {
            return Err((400, "both Transfer-Encoding and Content-Length"));
        }
        if te != ["chunked"] {
            return Err((501, "unsupported Transfer-Encoding: only chunked"));
        }
        return Ok(Body::Chunked);
    }
    let Some(first) = lengths.first() else {
        return Ok(Body::None);
    };
    if lengths.iter().any(|l| l != first) {
        return Err((400, "differing Content-Length headers"));
    }
    if first.is_empty() || !first.bytes().all(|b| b.is_ascii_digit()) {
        return Err((400, "invalid Content-Length"));
    }
    match first.parse::<u64>() {
        Ok(0) => Ok(Body::None),
        Ok(n) => Ok(Body::Length(n)),
        Err(_) => Err((400, "invalid Content-Length")),
    }
}

/// A response body's framing, for a request with `method`.
pub fn response_body(method: &str, head: &Head) -> Body {
    let status = head.status().unwrap_or(0);
    if method.eq_ignore_ascii_case("HEAD") || status < 200 || status == 204 || status == 304 {
        return Body::None;
    }
    let te = tokens(&head.headers, "transfer-encoding");
    if !te.is_empty() {
        return if te.last().is_some_and(|t| t == "chunked") {
            Body::Chunked
        } else {
            Body::UntilClose
        };
    }
    let lengths: Vec<&str> = all(&head.headers, "content-length").collect();
    match lengths.first() {
        Some(first) if lengths.iter().all(|l| l == first) => match first.parse::<u64>() {
            Ok(0) => Body::None,
            Ok(n) => Body::Length(n),
            Err(_) => Body::UntilClose,
        },
        _ => Body::UntilClose,
    }
}

/// The `Upgrade` a request asks for (`Connection: Upgrade` with an
/// `Upgrade` header), such as `websocket`.
pub fn upgrade(headers: &[(String, String)]) -> Option<&str> {
    tokens(headers, "connection")
        .iter()
        .any(|t| t == "upgrade")
        .then(|| get(headers, "upgrade"))
        .flatten()
        .filter(|u| !u.is_empty())
}

/// Headers for one hop only: never forwarded as they came.
const HOP: &[&str] = &[
    "connection",
    "keep-alive",
    "proxy-connection",
    "proxy-authorization",
    "proxy-authenticate",
    "te",
    "upgrade",
];

/// What `Connection` may name as hop-by-hop: anything but the framing and
/// the host, which a client must not get a proxy to drop.
fn hop_by_hop(headers: &[(String, String)]) -> Vec<String> {
    let mut out: Vec<String> = HOP.iter().map(|h| h.to_string()).collect();
    out.extend(
        tokens(headers, "connection")
            .into_iter()
            .filter(|t| !matches!(t.as_str(), "content-length" | "transfer-encoding" | "host")),
    );
    out
}

/// An axe cookie name: `axe*`, also behind a `__Host-` or `__Secure-`
/// prefix (`axe_read`, `__Host-axe_tunnel`).
pub fn is_axe_cookie(name: &str) -> bool {
    let n = name.trim().to_ascii_lowercase();
    let n = n
        .strip_prefix("__host-")
        .or_else(|| n.strip_prefix("__secure-"))
        .unwrap_or(&n);
    n.starts_with("axe")
}

/// A `Cookie` header without axe's cookies; `None` when none is left.
pub fn strip_cookies(value: &str) -> Option<String> {
    let kept: Vec<&str> = value
        .split(';')
        .map(str::trim)
        .filter(|c| !c.is_empty())
        .filter(|c| !is_axe_cookie(c.split('=').next().unwrap_or("")))
        .collect();
    (!kept.is_empty()).then(|| kept.join("; "))
}

/// An app's `Set-Cookie` as the browser gets it: no `Domain` (so it stays
/// host-only on the tunnel's host), and `None` for an axe cookie name.
pub fn rewrite_set_cookie(value: &str) -> Option<String> {
    let mut parts = value.split(';');
    let pair = parts.next().unwrap_or("").trim();
    if is_axe_cookie(pair.split('=').next().unwrap_or("")) {
        return None;
    }
    let mut out = pair.to_string();
    for attr in parts.map(str::trim).filter(|a| !a.is_empty()) {
        let key = attr.split('=').next().unwrap_or("").trim();
        if key.eq_ignore_ascii_case("domain") {
            continue;
        }
        out.push_str("; ");
        out.push_str(attr);
    }
    Some(out)
}

/// Where a request came from and goes to, for its rewritten head.
pub struct Forward<'a> {
    pub method: &'a str,
    /// Path and query, as sent.
    pub target: &'a str,
    pub headers: &'a [(String, String)],
    /// The target's `host:port`, the `Host` the app sees by default.
    pub to_host: &'a str,
    /// `host_header = "preserve"`: the app sees the tunnel's own host.
    pub preserve_host: bool,
    /// `http` or `https`, as the browser reached the tunnel.
    pub proto: &'a str,
    pub client: IpAddr,
    /// The server's ops token: an `Authorization: Bearer` with it, or with
    /// any axe credential (`iam::looks_like_token`), is dropped.
    pub token: Option<&'a str>,
}

fn bearer_is(value: &str, token: Option<&str>) -> bool {
    let v = value.trim();
    if v.len() <= 7 || !v[..7].eq_ignore_ascii_case("bearer ") {
        return false;
    }
    let given = v[7..].trim();
    crate::iam::looks_like_token(given) || token.is_some_and(|t| !t.is_empty() && given == t)
}

/// The request head the app gets (R8): `Host` per `host_header`, no axe
/// cookies or axe-credential `Authorization`, no hop-by-hop headers or
/// client-sent `X-Forwarded-*`/`Forwarded`, ours instead, and `Connection:
/// close`, or `Connection: Upgrade` with the `Upgrade` kept.
pub fn request_head(f: &Forward) -> String {
    let original = get(f.headers, "host").unwrap_or("");
    let hop = hop_by_hop(f.headers);
    let host = if f.preserve_host && !original.is_empty() {
        original
    } else {
        f.to_host
    };
    let mut out = format!("{} {} HTTP/1.1\r\nHost: {host}\r\n", f.method, f.target);
    for (k, v) in f.headers {
        let lower = k.to_ascii_lowercase();
        if hop.contains(&lower)
            || matches!(
                lower.as_str(),
                "host" | "x-forwarded-for" | "x-forwarded-proto" | "x-forwarded-host" | "forwarded"
            )
        {
            continue;
        }
        let v = match lower.as_str() {
            "cookie" => match strip_cookies(v) {
                Some(c) => c,
                None => continue,
            },
            "authorization" if bearer_is(v, f.token) => continue,
            _ => v.clone(),
        };
        out.push_str(&format!("{k}: {v}\r\n"));
    }
    let ip = f.client.to_string();
    let for_ = match f.client {
        IpAddr::V4(_) => ip.clone(),
        IpAddr::V6(_) => format!("\"[{ip}]\""),
    };
    out.push_str(&format!(
        "X-Forwarded-For: {ip}\r\nX-Forwarded-Proto: {}\r\nX-Forwarded-Host: {original}\r\nForwarded: for={for_};host=\"{original}\";proto={}\r\n",
        f.proto, f.proto
    ));
    match upgrade(f.headers) {
        Some(u) => out.push_str(&format!("Connection: Upgrade\r\nUpgrade: {u}\r\n\r\n")),
        None => out.push_str("Connection: close\r\n\r\n"),
    }
    out
}

/// The response head the browser gets (R2, R8): `Set-Cookie` without
/// `Domain` or axe names, no `Service-Worker-Allowed`, `nosniff`, and
/// `Connection: close` (hop-by-hop headers dropped) unless it is the `101`
/// of an upgrade, which keeps `Connection` and `Upgrade`.
pub fn response_head(head: &Head) -> String {
    let status = head.status().unwrap_or(502);
    let reason = head.line.splitn(3, ' ').nth(2).unwrap_or("");
    let switching = status == 101;
    let hop = hop_by_hop(&head.headers);
    let mut out = format!("HTTP/1.1 {status} {reason}\r\n");
    for (k, v) in &head.headers {
        let lower = k.to_ascii_lowercase();
        if (!switching && hop.contains(&lower))
            || matches!(
                lower.as_str(),
                "service-worker-allowed" | "x-content-type-options"
            )
        {
            continue;
        }
        let v = if lower == "set-cookie" {
            match rewrite_set_cookie(v) {
                Some(c) => c,
                None => continue,
            }
        } else {
            v.clone()
        };
        out.push_str(&format!("{k}: {v}\r\n"));
    }
    out.push_str("X-Content-Type-Options: nosniff\r\n");
    if !switching {
        out.push_str("Connection: close\r\n");
    }
    out.push_str("\r\n");
    out
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::{BufReader, Cursor};

    fn h(pairs: &[(&str, &str)]) -> Vec<(String, String)> {
        pairs
            .iter()
            .map(|(k, v)| (k.to_string(), v.to_string()))
            .collect()
    }

    fn act() -> Activity {
        Activity::new(Duration::from_secs(5))
    }

    fn forward<'a>(headers: &'a [(String, String)], preserve: bool) -> Forward<'a> {
        Forward {
            method: "GET",
            target: "/app?x=1",
            headers,
            to_host: "127.0.0.1:5173",
            preserve_host: preserve,
            proto: "http",
            client: "192.168.0.9".parse().unwrap(),
            token: Some("srv-token"),
        }
    }

    #[test]
    fn request_heads_rewrite_host_and_strip_axe_credentials() {
        let headers = h(&[
            ("Host", "t-abc.axe.lan"),
            (
                "Cookie",
                "axe_tunnel=1.sig; app=1; __Host-axe_read=2; AXE_x=3; b=2",
            ),
            ("Authorization", "Bearer srv-token"),
            ("X-Forwarded-For", "6.6.6.6"),
            ("Forwarded", "for=6.6.6.6"),
            ("Keep-Alive", "timeout=5"),
            ("Connection", "keep-alive, X-Secret, Content-Length"),
            ("X-Secret", "drop me"),
            ("Accept", "text/html"),
        ]);
        let out = request_head(&forward(&headers, false));
        assert!(
            out.starts_with("GET /app?x=1 HTTP/1.1\r\nHost: 127.0.0.1:5173\r\n"),
            "{out}"
        );
        assert!(out.contains("\r\nCookie: app=1; b=2\r\n"), "{out}");
        assert!(!out.contains("axe_"), "{out}");
        assert!(!out.contains("Authorization"), "{out}");
        assert!(!out.contains("6.6.6.6"), "{out}");
        assert!(
            !out.contains("Keep-Alive") && !out.contains("X-Secret"),
            "{out}"
        );
        assert!(out.contains("\r\nAccept: text/html\r\n"), "{out}");
        assert!(
            out.contains("\r\nX-Forwarded-For: 192.168.0.9\r\n"),
            "{out}"
        );
        assert!(out.contains("\r\nX-Forwarded-Proto: http\r\n"), "{out}");
        assert!(
            out.contains("\r\nX-Forwarded-Host: t-abc.axe.lan\r\n"),
            "{out}"
        );
        assert!(
            out.contains("\r\nForwarded: for=192.168.0.9;host=\"t-abc.axe.lan\";proto=http\r\n"),
            "{out}"
        );
        assert!(out.ends_with("\r\nConnection: close\r\n\r\n"), "{out}");
        // Preserve: the app sees the tunnel's own host.
        let out = request_head(&forward(&headers, true));
        assert!(out.contains("\r\nHost: t-abc.axe.lan\r\n"), "{out}");
        assert!(!out.contains("127.0.0.1:5173"), "{out}");
    }

    #[test]
    fn other_bearers_and_cookieless_requests_pass() {
        let headers = h(&[
            ("Host", "t-abc.axe.lan"),
            ("Authorization", "Bearer app-token"),
            ("Cookie", "axe_tunnel=x"),
        ]);
        let mut f = forward(&headers, false);
        f.client = "::1".parse().unwrap();
        let out = request_head(&f);
        assert!(
            out.contains("\r\nAuthorization: Bearer app-token\r\n"),
            "{out}"
        );
        assert!(!out.contains("Cookie"), "{out}");
        assert!(out.contains("Forwarded: for=\"[::1]\";"), "{out}");
        // A lower-case scheme and padded token are still the server token.
        let headers = h(&[("Host", "t"), ("Authorization", "bearer  srv-token ")]);
        assert!(!request_head(&forward(&headers, false)).contains("Authorization"));
        // An axe API key or run token never reaches the app either.
        let key = format!("Bearer axe_k_{}", "A".repeat(43));
        let headers = h(&[("Host", "t"), ("Authorization", key.as_str())]);
        assert!(!request_head(&forward(&headers, false)).contains("Authorization"));
    }

    #[test]
    fn upgrades_keep_connection_and_upgrade() {
        let headers = h(&[
            ("Host", "t-abc.axe.lan"),
            ("Connection", "keep-alive, Upgrade"),
            ("Upgrade", "websocket"),
            ("Sec-WebSocket-Key", "k"),
        ]);
        assert_eq!(upgrade(&headers), Some("websocket"));
        let out = request_head(&forward(&headers, false));
        assert!(
            out.ends_with("Connection: Upgrade\r\nUpgrade: websocket\r\n\r\n"),
            "{out}"
        );
        assert!(out.contains("Sec-WebSocket-Key: k\r\n"), "{out}");
        assert_eq!(out.matches("Upgrade: ").count(), 1, "{out}");
        // `Upgrade` without `Connection: Upgrade` is no upgrade.
        assert_eq!(upgrade(&h(&[("Upgrade", "websocket")])), None);
    }

    #[test]
    fn response_heads_strip_cookie_domains_and_axe_names() {
        let head = Head {
            line: "HTTP/1.0 200 OK fine".into(),
            headers: h(&[
                ("Content-Type", "text/html"),
                ("Set-Cookie", "sid=1; Domain=axe.lan; Path=/; HttpOnly"),
                ("Set-Cookie", "axe_read=evil; Domain=axe.lan"),
                ("Set-Cookie", "__Host-axe_tunnel=evil; Secure; Path=/"),
                ("Set-Cookie", "pref=2;domain=.axe.lan;SameSite=Lax"),
                ("Service-Worker-Allowed", "/"),
                ("X-Content-Type-Options", "off"),
                ("Connection", "keep-alive"),
                ("Keep-Alive", "timeout=5"),
            ]),
        };
        let out = response_head(&head);
        assert!(out.starts_with("HTTP/1.1 200 OK fine\r\n"), "{out}");
        assert!(
            out.contains("Set-Cookie: sid=1; Path=/; HttpOnly\r\n"),
            "{out}"
        );
        assert!(
            out.contains("Set-Cookie: pref=2; SameSite=Lax\r\n"),
            "{out}"
        );
        assert_eq!(out.matches("Set-Cookie").count(), 2, "{out}");
        assert!(!out.to_ascii_lowercase().contains("domain"), "{out}");
        assert!(!out.contains("Service-Worker-Allowed"), "{out}");
        assert!(
            !out.contains("Keep-Alive") && !out.contains("keep-alive"),
            "{out}"
        );
        assert!(out.contains("X-Content-Type-Options: nosniff\r\n"), "{out}");
        assert!(!out.contains(": off"), "{out}");
        assert!(out.ends_with("Connection: close\r\n\r\n"), "{out}");
        // A 101 keeps its upgrade headers.
        let head = Head {
            line: "HTTP/1.1 101 Switching Protocols".into(),
            headers: h(&[("Upgrade", "websocket"), ("Connection", "Upgrade")]),
        };
        let out = response_head(&head);
        assert!(
            out.contains("Upgrade: websocket\r\nConnection: Upgrade\r\n"),
            "{out}"
        );
        assert!(!out.contains("close"), "{out}");
    }

    #[test]
    fn request_framing_refuses_smuggling_shapes() {
        use Body::*;
        assert_eq!(request_body(&h(&[])), Ok(None));
        assert_eq!(request_body(&h(&[("Content-Length", "0")])), Ok(None));
        assert_eq!(
            request_body(&h(&[("content-length", "12")])),
            Ok(Length(12))
        );
        assert_eq!(
            request_body(&h(&[("Content-Length", "3"), ("Content-Length", "3")])),
            Ok(Length(3))
        );
        assert_eq!(
            request_body(&h(&[("Transfer-Encoding", "Chunked")])),
            Ok(Chunked)
        );
        for bad in [
            h(&[("Content-Length", "3"), ("Content-Length", "4")]),
            h(&[("Content-Length", "+3")]),
            h(&[("Content-Length", "3, 3")]),
            h(&[("Transfer-Encoding", "chunked"), ("Content-Length", "3")]),
        ] {
            assert_eq!(request_body(&bad).unwrap_err().0, 400, "{bad:?}");
        }
        for bad in [
            h(&[("Transfer-Encoding", "gzip, chunked")]),
            h(&[("Transfer-Encoding", "chunked, chunked")]),
            h(&[("Transfer-Encoding", "")]),
        ] {
            assert_eq!(request_body(&bad).unwrap_err().0, 501, "{bad:?}");
        }
    }

    #[test]
    fn response_framing() {
        let head = |line: &str, hs: &[(&str, &str)]| Head {
            line: line.into(),
            headers: h(hs),
        };
        use Body::*;
        let ok = "HTTP/1.1 200 OK";
        assert_eq!(
            response_body("GET", &head(ok, &[("Content-Length", "5")])),
            Length(5)
        );
        assert_eq!(
            response_body("HEAD", &head(ok, &[("Content-Length", "5")])),
            None
        );
        assert_eq!(
            response_body("GET", &head(ok, &[("Transfer-Encoding", "gzip, chunked")])),
            Chunked
        );
        assert_eq!(response_body("GET", &head(ok, &[])), UntilClose);
        assert_eq!(
            response_body("GET", &head("HTTP/1.1 204 No Content", &[])),
            None
        );
        assert_eq!(
            response_body("GET", &head("HTTP/1.1 304 Not Modified", &[])),
            None
        );
        assert_eq!(
            response_body("GET", &head("HTTP/1.1 101 Switching", &[])),
            None
        );
    }

    #[test]
    fn chunked_bodies_copy_as_sent_and_stop_at_their_end() {
        let wire = b"5;ext=1\r\nhello\r\n6\r\n world\r\n0\r\nX-T: 1\r\n\r\nGET /next HTTP/1.1\r\n";
        let mut r = BufReader::new(Cursor::new(&wire[..]));
        let mut out = Vec::new();
        let count = AtomicU64::new(0);
        let n = copy_chunked(&mut r, &mut out, &act(), None, &count).unwrap();
        let body_end = wire.len() - b"GET /next HTTP/1.1\r\n".len();
        assert_eq!(out, &wire[..body_end]);
        assert_eq!(n as usize, body_end);
        // The pipelined request after it stays unread.
        let mut rest = String::new();
        std::io::Read::read_to_string(&mut r, &mut rest).unwrap();
        assert_eq!(rest, "GET /next HTTP/1.1\r\n");
        // Over the cap.
        let mut r = BufReader::new(Cursor::new(&wire[..]));
        let e = copy_chunked(&mut r, &mut Vec::new(), &act(), Some(8), &count).unwrap_err();
        assert_eq!(e.to_string(), TOO_LARGE);
        // Bad sizes and a truncated body.
        for bad in [&b"zz\r\n"[..], b"5\r\nhel", b"5\r\nhelloXX0\r\n\r\n"] {
            let mut r = BufReader::new(Cursor::new(bad));
            assert!(copy_chunked(&mut r, &mut Vec::new(), &act(), None, &count).is_err());
        }
    }

    #[test]
    fn heads_read_in_order_and_refuse_folding() {
        let wire = b"HTTP/1.1 200 OK\r\nSet-Cookie: a=1\r\nset-cookie: b=2\r\n\r\nbody";
        let mut r = BufReader::new(Cursor::new(&wire[..]));
        let head = read_head(&mut r, &act()).unwrap().unwrap();
        assert_eq!(head.status(), Some(200));
        assert_eq!(head.headers.len(), 2);
        assert_eq!(head.get("SET-COOKIE"), Some("a=1"));
        let mut rest = String::new();
        std::io::Read::read_to_string(&mut r, &mut rest).unwrap();
        assert_eq!(rest, "body");
        let mut r = BufReader::new(Cursor::new(&b""[..]));
        assert_eq!(read_head(&mut r, &act()).unwrap(), None);
        for bad in [
            &b"HTTP/1.1 200 OK\r\nA: 1\r\n folded\r\n\r\n"[..],
            b"HTTP/1.1 200 OK\r\nBad Name: 1\r\n\r\n",
            b"HTTP/1.1 200 OK\r\nA: 1\r2\r\n\r\n",
            b"HTTP/1.1 200 OK\r\nA: 1\r\n",
        ] {
            let mut r = BufReader::new(Cursor::new(bad));
            assert!(read_head(&mut r, &act()).is_err(), "{bad:?}");
        }
    }

    #[test]
    fn pump_copies_exact_lengths_and_counts() {
        let mut r = BufReader::new(Cursor::new(&b"0123456789"[..]));
        let mut out = Vec::new();
        let count = AtomicU64::new(0);
        assert_eq!(pump(&mut r, &mut out, &act(), Some(4), &count).unwrap(), 4);
        assert_eq!(out, b"0123");
        assert_eq!(pump(&mut r, &mut out, &act(), None, &count).unwrap(), 6);
        assert_eq!(count.load(Ordering::Relaxed), 10);
        let mut r = BufReader::new(Cursor::new(&b"01"[..]));
        assert!(pump(&mut r, &mut Vec::new(), &act(), Some(4), &count).is_err());
    }

    #[test]
    fn idle_reads_give_up_after_the_idle_time() {
        let (a, _b) = {
            let l = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
            let a = std::net::TcpStream::connect(l.local_addr().unwrap()).unwrap();
            (a, l.accept().unwrap().0)
        };
        let act = Activity::new(Duration::from_millis(200));
        a.set_read_timeout(Some(act.tick())).unwrap();
        let mut r = BufReader::new(&a);
        let t = Instant::now();
        let e = read_line(&mut r, &act, 100).unwrap_err();
        assert_eq!(e.kind(), io::ErrorKind::TimedOut);
        assert!(
            t.elapsed() >= Duration::from_millis(200),
            "{:?}",
            t.elapsed()
        );
        assert!(t.elapsed() < Duration::from_secs(2), "{:?}", t.elapsed());
    }
}
