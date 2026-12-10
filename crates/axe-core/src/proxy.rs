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
//! With none of these set, agents connect directly as before. The CLI and
//! node clients of the axe server (`client.rs`, `node_link.rs`) never use a
//! proxy.

use std::net::IpAddr;

/// A `ureq::AgentBuilder` for requests to `url`, with the proxy the
/// environment chooses for it (module docs). An agent is bound to one
/// proxy, so build one per target origin.
pub fn agent_builder(url: &str) -> ureq::AgentBuilder {
    let b = ureq::AgentBuilder::new();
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
}
