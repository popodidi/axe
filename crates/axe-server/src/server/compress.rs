//! Gzipped JSON replies. Only the reads listed in
//! [`axe_service::catalog::COMPRESSED`] (which says why it is an
//! allow-list) and the node's run catalog are compressed, for a client whose
//! `Accept-Encoding` takes gzip; every other reply leaves as it always did.
//!
//! The replies are `Cache-Control: no-store` and carry no `ETag`, so there
//! is no validator to keep apart per encoding and never a 304; `Vary` tells
//! a cache in between that ignores that what the reply depends on.
use std::io::Write;

use flate2::{write::GzEncoder, Compression};

use super::{Request, Response};

/// Shorter bodies stay plain: they fit about one packet either way.
const MIN_BYTES: usize = 1024;

const PLAIN: &str = "Vary: Accept-Encoding\r\n";
const GZIPPED: &str = "Vary: Accept-Encoding\r\nContent-Encoding: gzip\r\n";

/// Compresses the body of `resp`, the answer to `req`, when both allow it.
/// Returns the header lines that say so. Runs on the caller's thread (a
/// blocking one) and holds at most the body and its smaller copy.
pub(super) fn reply(req: &Request, resp: &mut Response) -> &'static str {
    if resp.status != 200 || !listed(req) {
        return "";
    }
    if resp.body.len() < MIN_BYTES || !accepts_gzip(req.headers.get("accept-encoding")) {
        return PLAIN;
    }
    match gzip(&resp.body) {
        Some(small) => {
            resp.body = small;
            GZIPPED
        }
        None => PLAIN,
    }
}

/// Chat read operations that may be compressed ONLY for non-cookie Bearer
/// token clients (`Authorization: Bearer ...` with no `Cookie` header).
///
/// Why this leaks no secret: BREACH requires an attacker-controlled web page
/// to trigger authenticated cross-origin requests using ambient browser
/// credentials (`Cookie`) and observe compressed ciphertext sizes. Requests
/// authenticated solely with an explicit `Authorization: Bearer` header carry
/// no ambient browser authority — a cross-origin page cannot trigger them
/// without already possessing the Bearer token — and replies remain
/// `Cache-Control: no-store` with `Vary: Accept-Encoding`. Browser cookie
/// sessions never receive compressed chat bodies.
const COMPRESSED_BEARER_ONLY: &[&str] = &["chat.list", "chat.log", "chat.thread"];

/// Whether `req` is authenticated with an explicit Bearer token and carries
/// no browser `Cookie` header (no ambient browser credential).
fn is_bearer_only(req: &Request) -> bool {
    if req
        .headers
        .get("cookie")
        .is_some_and(|c| !c.trim().is_empty())
    {
        return false;
    }
    req.headers
        .get("authorization")
        .is_some_and(|a| a.len() > 7 && a[..7].eq_ignore_ascii_case("bearer "))
}

/// Whether the reply to `req` is one that may be compressed.
fn listed(req: &Request) -> bool {
    let path: Vec<&str> = req.path.iter().map(String::as_str).collect();
    // Every finished run, read by a node as it connects.
    if req.method == "POST" && path == ["api", "dispatcher", "log-catalog"] {
        return true;
    }
    axe_service::route(&req.method, &path).is_some_and(|(op, _)| {
        axe_service::catalog::COMPRESSED.contains(&op.id)
            || (COMPRESSED_BEARER_ONLY.contains(&op.id) && is_bearer_only(req))
    })
}

/// Whether an `Accept-Encoding` value takes gzip: named, or by `*`, with a
/// weight above zero (RFC 9110, 12.5.3). No header means plain.
fn accepts_gzip(header: Option<&String>) -> bool {
    let (mut named, mut any) = (None, None);
    for item in header.map_or("", String::as_str).split(',') {
        let mut parts = item.split(';').map(str::trim);
        let coding = parts.next().unwrap_or_default();
        let weight = parts
            .filter_map(|p| p.split_once('='))
            .find(|(k, _)| k.trim().eq_ignore_ascii_case("q"))
            .map_or(1.0, |(_, q)| q.trim().parse::<f32>().unwrap_or(0.0));
        if coding.eq_ignore_ascii_case("gzip") || coding.eq_ignore_ascii_case("x-gzip") {
            named = Some(weight > 0.0);
        } else if coding == "*" {
            any = Some(weight > 0.0);
        }
    }
    named.or(any).unwrap_or(false)
}

/// `body` gzipped at the cheapest level, unless that is no smaller.
fn gzip(body: &[u8]) -> Option<Vec<u8>> {
    let mut w = GzEncoder::new(Vec::with_capacity(body.len() / 4), Compression::fast());
    w.write_all(body).ok()?;
    let mut out = w.finish().ok()?;
    if out.len() >= body.len() {
        return None;
    }
    out.shrink_to_fit();
    Some(out)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn accept_encoding_decides() {
        for (header, want) in [
            (None, false),
            (Some(""), false),
            (Some("gzip"), true),
            (Some("GZIP"), true),
            (Some("x-gzip"), true),
            (Some("gzip, deflate, br, zstd"), true),
            (Some("br;q=1.0, gzip;q=0.5"), true),
            (Some("*"), true),
            (Some("identity"), false),
            (Some("br"), false),
            (Some("gzip;q=0"), false),
            (Some("gzip; q=0.000"), false),
            (Some("gzip;q=0, *"), false),
            (Some("*;q=0, gzip"), true),
            (Some("*;q=0"), false),
            (Some("gzip;q=nonsense"), false),
        ] {
            assert_eq!(
                accepts_gzip(header.map(String::from).as_ref()),
                want,
                "{header:?}"
            );
        }
    }

    #[test]
    fn a_body_that_does_not_shrink_stays_plain() {
        assert!(gzip(&[b'a'; 4096]).is_some_and(|z| z.len() < 100));
        let mut noise = vec![0u8; 4096];
        rand_core::RngCore::fill_bytes(&mut rand_core::OsRng, &mut noise);
        assert!(gzip(&noise).is_none());
    }

    #[test]
    fn chat_compression_requires_bearer_without_cookie() {
        let mk = |path: &[&str], auth: Option<&str>, cookie: Option<&str>| {
            let mut headers = std::collections::HashMap::new();
            headers.insert("accept-encoding".into(), "gzip".into());
            if let Some(a) = auth {
                headers.insert("authorization".into(), a.into());
            }
            if let Some(c) = cookie {
                headers.insert("cookie".into(), c.into());
            }
            Request {
                method: "GET".into(),
                target: format!("/{}", path.join("/")),
                path: path.iter().map(|s| (*s).to_string()).collect(),
                query: Default::default(),
                headers,
                raw_headers: Vec::new(),
                body: Vec::new(),
                streamed: None,
                auth: Default::default(),
            }
        };
        let chat_log = &["api", "chats", "1", "messages"];
        let chat_list = &["api", "chats"];
        assert!(listed(&mk(chat_log, Some("Bearer tok123"), None)));
        assert!(listed(&mk(chat_list, Some("Bearer tok123"), None)));
        // Cookie present (even alongside Authorization) -> never compressed (BREACH defense).
        assert!(!listed(&mk(
            chat_log,
            Some("Bearer tok123"),
            Some("axe_session=abc")
        )));
        // Cookie-only browser session -> never compressed.
        assert!(!listed(&mk(chat_log, None, Some("axe_session=abc"))));
        assert!(!listed(&mk(chat_log, None, None)));
        // Never-compressed secret ops stay plain even with Bearer.
        assert!(!listed(&mk(
            &["api", "forms", "abc"],
            Some("Bearer tok123"),
            None
        )));
    }
}
