//! The server's host model (`[server] domain`, `host_sep`, `scheme`): the
//! portal answers on the domain `D`, signed blob links on `b{sep}D`,
//! tunnels on `t-<id>{sep}D` (`tunnel.rs`), and any other `Host` is
//! unknown. `host_sep` `"."` gives `b.axe.example`;
//! `"-"` gives `b-<name>.example.com`, one label under the parent, so one
//! wildcard certificate covers every host.
//!
//! `D` may carry a port (`localhost:8790`, what `axe mono` sets). The model
//! keeps the two apart: the bare `host` (no port) is what a request's
//! `Host` header is classified against and what cookies are scoped to; the
//! `authority` (`host` plus `:port`) is only ever written into URLs.
//!
//! [`Links`] is the one place every external link (portal, doc page, login,
//! signed blob) is made from: links exist exactly when `domain` is set
//! (control plane on), never from a request's `Host` or a client's address.

use anyhow::{bail, Result};

/// What a request's `Host` header names.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum HostKind {
    /// The domain itself, or a loopback address (the node or CLI on the
    /// same machine or pod).
    Portal,
    /// `b{sep}D`: signed blob links only.
    Blob,
    /// `t-<id>{sep}D`: the tunnel `id` (`[a-z0-9]`, no `-`, so
    /// `t-<id>-<uid>` splits one way). The server answers it only when
    /// tunnels are enabled.
    Tunnel(String),
    /// Anything else, including no `Host`.
    Unknown,
}

/// The host model of a server with `[server] domain` set.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Hosts {
    /// The bare host name of `D`, lowercase, no port: `Host` classification.
    host: String,
    /// `D`'s port, when it names one: URLs only.
    port: Option<u16>,
    sep: char,
    https: bool,
}

impl Hosts {
    /// Checks and builds the model from the `[server]` keys.
    pub fn new(domain: &str, host_sep: Option<&str>, scheme: Option<&str>) -> Result<Hosts> {
        let sep = match host_sep.unwrap_or(".") {
            "." => '.',
            "-" => '-',
            other => bail!("server.host_sep {other:?}: want \".\" or \"-\""),
        };
        let https = match scheme.unwrap_or("http") {
            "http" => false,
            "https" => true,
            other => bail!("server.scheme {other:?}: want \"http\" or \"https\""),
        };
        let label_ok = |l: &str| {
            !l.is_empty()
                && l.len() <= 63
                && !l.starts_with('-')
                && !l.ends_with('-')
                && l.bytes()
                    .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-')
        };
        let bad = || {
            let hint = ip_domain_suggestion(domain)
                .map(|s| format!("; for an IP address use a wildcard DNS name such as {s:?}"))
                .unwrap_or_default();
            anyhow::anyhow!(
                "server.domain {domain:?}: want a lowercase host name such as \"axe.example\" \
                 or \"localhost:8790\" (an optional port; no scheme or path){hint}"
            )
        };
        let (host, port) = match domain.split_once(':') {
            Some((host, port)) => {
                let digits = !port.is_empty() && port.bytes().all(|b| b.is_ascii_digit());
                match port.parse::<u16>() {
                    Ok(p) if digits && p != 0 => (host, Some(p)),
                    _ => return Err(bad()),
                }
            }
            None => (domain, None),
        };
        if host.len() > 253 || !host.split('.').all(label_ok) {
            return Err(bad());
        }
        let hosts = Hosts {
            host: host.to_string(),
            port,
            sep,
            https,
        };
        if sep == '-' && !label_ok(hosts.blob_host().split('.').next().unwrap_or("")) {
            bail!("server.domain {domain:?}: b-{host} is not a valid host name");
        }
        Ok(hosts)
    }

    /// Whether the portal is served over HTTPS (its cookie is then
    /// `__Host-` and `Secure`).
    pub fn https(&self) -> bool {
        self.https
    }

    pub fn scheme(&self) -> &'static str {
        if self.https {
            "https"
        } else {
            "http"
        }
    }

    /// Whether `D` is a loopback host (`localhost`, `127.0.0.1`, `::1`):
    /// a browser treats it as a secure context even over `http`.
    pub fn loopback(&self) -> bool {
        is_loopback(&self.host)
    }

    /// The bare host of `D` (no port).
    pub fn host(&self) -> &str {
        &self.host
    }

    /// `D` as URLs carry it: its host plus `:port` when it names one.
    pub fn authority(&self) -> String {
        self.with_port(&self.host)
    }

    fn with_port(&self, host: &str) -> String {
        match self.port {
            Some(p) => format!("{host}:{p}"),
            None => host.to_string(),
        }
    }

    /// The blob host, `b{sep}D` (bare, no port).
    pub fn blob_host(&self) -> String {
        format!("b{}{}", self.sep, self.host)
    }

    /// The portal's base URL, `{scheme}://D` (with `D`'s port).
    pub fn portal_url(&self) -> String {
        format!("{}://{}", self.scheme(), self.authority())
    }

    /// The blob site's base URL, `{scheme}://b{sep}D` (with `D`'s port).
    pub fn blob_url(&self) -> String {
        format!("{}://{}", self.scheme(), self.with_port(&self.blob_host()))
    }

    /// A tunnel's host, `t-<id>{sep}D` (bare, no port).
    pub fn tunnel_host(&self, id: &str) -> String {
        format!("t-{id}{}{}", self.sep, self.host)
    }

    /// A tunnel's base URL, `{scheme}://t-<id>{sep}D` (with `D`'s port).
    pub fn tunnel_url(&self, id: &str) -> String {
        format!(
            "{}://{}",
            self.scheme(),
            self.with_port(&self.tunnel_host(id))
        )
    }

    /// Classifies a request's `Host` header (any case, any port: only the
    /// bare host is compared).
    pub fn classify(&self, host: Option<&str>) -> HostKind {
        let Some(name) = host.map(host_name) else {
            return HostKind::Unknown;
        };
        if name == self.host || is_loopback(&name) {
            HostKind::Portal
        } else if name == self.blob_host() {
            HostKind::Blob
        } else if let Some(id) = name
            .strip_suffix(self.host.as_str())
            .and_then(|n| n.strip_suffix(self.sep))
            .and_then(|n| n.strip_prefix("t-"))
            .filter(|id| crate::tunnel::valid_id(id))
        {
            HostKind::Tunnel(id.to_string())
        } else {
            HostKind::Unknown
        }
    }
}

/// Every external link the server and its clients hand out: the portal,
/// a doc's page, a login link, a signed blob link. All of them exist only
/// when `[server] domain` is set (control plane on) and are built from
/// [`Hosts`] alone; with no domain there are none, and nothing falls back to
/// a request's `Host` or a client's server address.
#[derive(Debug, Clone, Copy, Default)]
pub struct Links<'a> {
    hosts: Option<&'a Hosts>,
}

impl<'a> Links<'a> {
    pub fn new(hosts: Option<&'a Hosts>) -> Links<'a> {
        Links { hosts }
    }

    /// Control plane on: `[server] domain` is set.
    pub fn on(&self) -> bool {
        self.hosts.is_some()
    }

    /// The portal's base URL, `{scheme}://D`, no trailing slash.
    pub fn portal(&self) -> Option<String> {
        self.hosts.map(Hosts::portal_url)
    }

    /// A page of the portal: `path` (with its query) under [`Links::portal`].
    pub fn page(&self, path: &str) -> Option<String> {
        self.portal().map(|base| format!("{base}{path}"))
    }

    /// A doc's share link, its full page `<portal>/d/<path>`.
    pub fn doc(&self, path: &str) -> Option<String> {
        self.portal().map(|base| crate::doc::page_url(&base, path))
    }

    /// A signed blob link: `path` (`/b/...`) on the blob site `b{sep}D`.
    pub fn blob(&self, path: &str) -> Option<String> {
        self.hosts.map(|h| format!("{}{path}", h.blob_url()))
    }

    /// A tunnel's address, `t-<id>{sep}D` ([`Hosts::tunnel_url`]).
    pub fn tunnel(&self, id: &str) -> Option<String> {
        self.hosts.map(|h| h.tunnel_url(id))
    }
}

/// When `[server] domain` names an IP address (v4 or v6, any port), the
/// wildcard DNS name that resolves to it: `10.0.0.7:8790` gives
/// `10-0-0-7.sslip.io:8790`. An IP has no subdomains, so its blob and
/// tunnel hosts (`b.10.0.0.7`) cannot resolve; a name under `sslip.io`
/// resolves, with every subdomain, to the IP it spells.
pub fn ip_domain_suggestion(domain: &str) -> Option<String> {
    use std::net::{IpAddr, Ipv4Addr, Ipv6Addr};
    let d = domain.trim().to_ascii_lowercase();
    let (ip, port): (IpAddr, Option<&str>) = if let Ok(ip) = d.parse::<IpAddr>() {
        (ip, None)
    } else if let Some(rest) = d.strip_prefix('[') {
        let (h, tail) = rest.split_once(']')?;
        (
            IpAddr::V6(h.parse::<Ipv6Addr>().ok()?),
            tail.strip_prefix(':'),
        )
    } else {
        let (h, p) = d.rsplit_once(':')?;
        (IpAddr::V4(h.parse::<Ipv4Addr>().ok()?), Some(p))
    };
    let mut name = match ip {
        IpAddr::V4(v4) => v4.to_string().replace('.', "-"),
        IpAddr::V6(v6) => v6.to_string().replace(':', "-"),
    };
    // A DNS label cannot start or end with `-` (`::1` -> `0--1`).
    if name.starts_with('-') {
        name.insert(0, '0');
    }
    if name.ends_with('-') {
        name.push('0');
    }
    Some(match port.filter(|p| !p.is_empty()) {
        Some(p) => format!("{name}.sslip.io:{p}"),
        None => format!("{name}.sslip.io"),
    })
}

/// The startup warning for a `[server] domain` that is an IP address
/// ([`ip_domain_suggestion`]); `None` for a host name.
pub fn ip_domain_warning(domain: &str) -> Option<String> {
    let suggest = ip_domain_suggestion(domain)?;
    Some(format!(
        "server.domain {domain:?} is an IP address: blob links (b.<domain>) and tunnels \
         (t-<id>.<domain>) need names under the domain, which an IP cannot have, so they \
         will not resolve; use a DNS name with a wildcard record (*.<domain>), or a wildcard \
         DNS service: domain = {suggest:?}"
    ))
}

/// The lowercased name of a `Host` header without its port; an IPv6
/// literal keeps no brackets.
pub fn host_name(host: &str) -> String {
    let host = host.trim().to_ascii_lowercase();
    if let Some(rest) = host.strip_prefix('[') {
        return rest.split(']').next().unwrap_or("").to_string();
    }
    match host.rsplit_once(':') {
        Some((name, port)) if port.bytes().all(|b| b.is_ascii_digit()) => name.to_string(),
        _ => host,
    }
}

fn is_loopback(name: &str) -> bool {
    matches!(name, "127.0.0.1" | "::1" | "localhost")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn ip_domains_warn_with_a_wildcard_dns_suggestion() {
        for (domain, want) in [
            ("10.100.0.154", "10-100-0-154.sslip.io"),
            ("10.100.0.154:8790", "10-100-0-154.sslip.io:8790"),
            ("[fd00::7]:8790", "fd00--7.sslip.io:8790"),
            ("[::1]:8790", "0--1.sslip.io:8790"),
            ("fd00::7", "fd00--7.sslip.io"),
        ] {
            assert_eq!(
                ip_domain_suggestion(domain).as_deref(),
                Some(want),
                "{domain}"
            );
            let w = ip_domain_warning(domain).unwrap();
            assert!(w.contains("is an IP address"), "{w}");
            assert!(w.ends_with(&format!("domain = \"{want}\"")), "{w}");
        }
        for domain in [
            "axe.hlab",
            "x.sslip.io:8790",
            "localhost:8790",
            "10-100-0-154.sslip.io:8790",
        ] {
            assert_eq!(ip_domain_warning(domain), None, "{domain}");
        }
        // The suggestion is itself a valid domain; v4 still loads, v6 is
        // refused with the hint.
        Hosts::new("10-100-0-154.sslip.io:8790", None, None).unwrap();
        Hosts::new("0--1.sslip.io:8790", Some("-"), None).unwrap();
        Hosts::new("10.100.0.154:8790", None, None).unwrap();
        let e = Hosts::new("[fd00::7]:8790", None, None)
            .unwrap_err()
            .to_string();
        assert!(e.contains("\"fd00--7.sslip.io:8790\""), "{e}");
    }

    #[test]
    fn dot_separator_classifies_lan_hosts() {
        let h = Hosts::new("axe.hlab", None, None).unwrap();
        assert_eq!(h.portal_url(), "http://axe.hlab");
        assert_eq!(h.blob_url(), "http://b.axe.hlab");
        assert_eq!(h.tunnel_url("k3x9q2"), "http://t-k3x9q2.axe.hlab");
        for (host, kind) in [
            ("axe.hlab", HostKind::Portal),
            ("AXE.hlab:80", HostKind::Portal),
            ("axe.hlab:8790", HostKind::Portal),
            ("b.axe.hlab", HostKind::Blob),
            ("B.Axe.Hlab:80", HostKind::Blob),
            ("nope.axe.hlab", HostKind::Unknown),
            ("t-k3x9q2.axe.hlab", HostKind::Tunnel("k3x9q2".into())),
            ("T-K3X9Q2.axe.hlab:80", HostKind::Tunnel("k3x9q2".into())),
            ("t-.axe.hlab", HostKind::Unknown),
            ("t-a-b.axe.hlab", HostKind::Unknown),
            ("t-a_b.axe.hlab", HostKind::Unknown),
            ("t-ab.c.axe.hlab", HostKind::Unknown),
            ("t-ab-axe.hlab", HostKind::Unknown),
            ("t-ab.xaxe.hlab", HostKind::Unknown),
            ("b-axe.hlab", HostKind::Unknown),
            ("xaxe.hlab", HostKind::Unknown),
            ("10.42.0.7:8790", HostKind::Unknown),
            ("127.0.0.1:8790", HostKind::Portal),
            ("localhost", HostKind::Portal),
            ("[::1]:8790", HostKind::Portal),
            ("[::1]", HostKind::Portal),
        ] {
            assert_eq!(h.classify(Some(host)), kind, "{host}");
        }
        assert_eq!(h.classify(None), HostKind::Unknown);
    }

    #[test]
    fn dash_separator_flattens_to_one_label() {
        let h = Hosts::new("u1.axe.example", Some("-"), Some("https")).unwrap();
        assert!(h.https());
        assert_eq!(h.portal_url(), "https://u1.axe.example");
        assert_eq!(h.blob_url(), "https://b-u1.axe.example");
        assert_eq!(h.tunnel_url("k3x9q2"), "https://t-k3x9q2-u1.axe.example");
        for (host, kind) in [
            ("u1.axe.example", HostKind::Portal),
            ("u1.axe.example:443", HostKind::Portal),
            ("b-u1.axe.example", HostKind::Blob),
            ("b.u1.axe.example", HostKind::Unknown),
            ("u2.axe.example", HostKind::Unknown),
            ("b-u2.axe.example", HostKind::Unknown),
            ("t-x-u1.axe.example", HostKind::Tunnel("x".into())),
            (
                "t-k3x9q2-u1.axe.example:443",
                HostKind::Tunnel("k3x9q2".into()),
            ),
            ("t-k3x9q2.u1.axe.example", HostKind::Unknown),
            ("t-k3x9q2-u2.axe.example", HostKind::Unknown),
            ("t-a-b-u1.axe.example", HostKind::Unknown),
            ("t--u1.axe.example", HostKind::Unknown),
            ("127.0.0.1", HostKind::Portal),
        ] {
            assert_eq!(h.classify(Some(host)), kind, "{host}");
        }
    }

    #[test]
    fn domain_port_stays_in_urls_and_out_of_host_matching() {
        // `axe mono`'s default: RFC 6761 `*.localhost` resolves to loopback.
        let h = Hosts::new("localhost:8790", None, None).unwrap();
        assert_eq!(h.host(), "localhost");
        assert_eq!(h.authority(), "localhost:8790");
        assert_eq!(h.blob_host(), "b.localhost");
        assert_eq!(h.tunnel_host("k3x9q2"), "t-k3x9q2.localhost");
        assert_eq!(h.portal_url(), "http://localhost:8790");
        assert_eq!(h.blob_url(), "http://b.localhost:8790");
        assert_eq!(h.tunnel_url("k3x9q2"), "http://t-k3x9q2.localhost:8790");
        for (host, kind) in [
            ("localhost:8790", HostKind::Portal),
            ("localhost", HostKind::Portal),
            ("LOCALHOST:9999", HostKind::Portal),
            ("127.0.0.1:8790", HostKind::Portal),
            ("b.localhost:8790", HostKind::Blob),
            ("b.localhost", HostKind::Blob),
            ("t-k3x9q2.localhost:8790", HostKind::Tunnel("k3x9q2".into())),
            ("t-k3x9q2.localhost", HostKind::Tunnel("k3x9q2".into())),
            ("x.localhost:8790", HostKind::Unknown),
            ("localhost:8790.evil", HostKind::Unknown),
        ] {
            assert_eq!(h.classify(Some(host)), kind, "{host}");
        }
        let h = Hosts::new("axe.hlab:8443", Some("-"), Some("https")).unwrap();
        assert_eq!(h.portal_url(), "https://axe.hlab:8443");
        assert_eq!(h.blob_url(), "https://b-axe.hlab:8443");
        assert_eq!(h.tunnel_url("x"), "https://t-x-axe.hlab:8443");
        assert_eq!(h.classify(Some("b-axe.hlab:8443")), HostKind::Blob);
        assert_eq!(h.classify(Some("b-axe.hlab")), HostKind::Blob);
    }

    #[test]
    fn links_exist_only_with_a_domain() {
        let off = Links::new(None);
        assert!(!off.on());
        assert_eq!(off.portal(), None);
        assert_eq!(off.page("/login?code=x"), None);
        assert_eq!(off.doc("a/b.md"), None);
        assert_eq!(off.blob("/b/x"), None);
        let h = Hosts::new("localhost:8790", None, None).unwrap();
        let on = Links::new(Some(&h));
        assert!(on.on());
        assert_eq!(on.portal().as_deref(), Some("http://localhost:8790"));
        assert_eq!(
            on.page("/login?code=x").as_deref(),
            Some("http://localhost:8790/login?code=x")
        );
        assert_eq!(
            on.doc("a/b c.md").as_deref(),
            Some("http://localhost:8790/d/a/b%20c.md")
        );
        assert_eq!(
            on.blob("/b/x?e=1").as_deref(),
            Some("http://b.localhost:8790/b/x?e=1")
        );
    }

    #[test]
    fn rejects_bad_settings() {
        for (domain, sep, scheme) in [
            ("", None, None),
            ("http://axe.hlab", None, None),
            ("axe.hlab:", None, None),
            ("axe.hlab:0", None, None),
            ("axe.hlab:65536", None, None),
            ("axe.hlab:+80", None, None),
            ("axe.hlab:80:80", None, None),
            ("Localhost:8790", None, None),
            ("axe.hlab/x", None, None),
            ("Axe.hlab", None, None),
            ("axe..hlab", None, None),
            ("-axe.hlab", None, None),
            ("axe.hlab", Some("_"), None),
            ("axe.hlab", Some(""), None),
            ("axe.hlab", None, Some("ftp")),
            ("axe.hlab", None, Some("HTTPS")),
        ] {
            assert!(
                Hosts::new(domain, sep, scheme).is_err(),
                "{domain} {sep:?} {scheme:?}"
            );
        }
        let long = "a".repeat(62);
        assert!(Hosts::new(&format!("{long}.x"), Some("."), None).is_ok());
        // b-<62 chars> is 64 octets, over one DNS label.
        assert!(Hosts::new(&format!("{long}.x"), Some("-"), None).is_err());
    }
}
