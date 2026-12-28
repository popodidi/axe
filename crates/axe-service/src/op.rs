//! An operation and its routes.
use axe_core::db::Actor;
use serde::Deserialize;
use serde_json::Value;

use crate::{Caller, Class, Host, ServiceError, Work};

/// What an operation does to state. It fixes the HTTP methods its canonical
/// route may use and the default class of its change: a read changes
/// nothing (no class); a write or a destructive change has one.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum OpKind {
    /// Changes nothing: `GET`.
    Read,
    /// Creates, edits or acts: `POST` (create or action), `PATCH` (edit) or
    /// `PUT` (keyed upsert).
    Write,
    /// Removes something: `DELETE`.
    Destructive,
}

impl OpKind {
    /// The HTTP methods a canonical route of this kind may use.
    pub fn methods(self) -> &'static [&'static str] {
        match self {
            OpKind::Read => &["GET"],
            OpKind::Write => &["POST", "PATCH", "PUT"],
            OpKind::Destructive => &["DELETE"],
        }
    }
}

/// One HTTP route: a method and a path whose `{name}` segments bind
/// parameters (`/api/rules/{id}`).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Route {
    pub method: &'static str,
    pub path: &'static str,
}

impl Route {
    /// The path's segments, without the leading `/`.
    pub fn segments(&self) -> impl Iterator<Item = &'static str> {
        self.path.trim_start_matches('/').split('/')
    }

    /// The parameters this route binds from `method` and `path`, if it
    /// matches.
    pub fn bind<'p>(&self, method: &str, path: &[&'p str]) -> Option<Vec<(&'static str, &'p str)>> {
        if method != self.method || self.segments().count() != path.len() {
            return None;
        }
        let mut params = Vec::new();
        for (pat, got) in self.segments().zip(path) {
            match pat.strip_prefix('{').and_then(|p| p.strip_suffix('}')) {
                Some(name) if !got.is_empty() => params.push((name, *got)),
                Some(_) => return None,
                None if pat == *got => {}
                None => return None,
            }
        }
        Some(params)
    }

    /// The path with `args` in its `{name}` segments, in order. Each arg is
    /// percent-encoded as one path segment.
    pub fn url(&self, args: &[&str]) -> String {
        let mut args = args.iter();
        let mut out = String::new();
        for seg in self.segments() {
            out.push('/');
            if seg.starts_with('{') {
                let a = args
                    .next()
                    .unwrap_or_else(|| panic!("{}: too few arguments", self.path));
                out.push_str(&encode_segment(a));
            } else {
                out.push_str(seg);
            }
        }
        assert!(args.next().is_none(), "{}: too many arguments", self.path);
        out
    }
}

/// Percent-encodes one HTTP path segment (`RFC 3986` unreserved chars pass through).
pub fn encode_segment(s: &str) -> String {
    let mut out = String::new();
    for b in s.bytes() {
        if b.is_ascii_alphanumeric() || b"-._~".contains(&b) {
            out.push(b as char);
        } else {
            out.push_str(&format!("%{b:02X}"));
        }
    }
    out
}

/// A call to an operation, as the adapter decoded it.
#[derive(Debug, Clone, Default)]
pub struct Request {
    /// The HTTP method and path it came on (for the audit record).
    pub method: String,
    pub path: Vec<String>,
    /// The path parameters its route bound (`id`, `name`).
    pub params: Vec<(String, String)>,
    /// The query string's pairs.
    pub query: Vec<(String, String)>,
    /// The JSON body; an empty body is `{}`.
    pub body: Value,
}

impl Request {
    /// A path parameter the route binds.
    pub fn param(&self, name: &str) -> &str {
        self.params
            .iter()
            .find(|(k, _)| k == name)
            .map(|(_, v)| v.as_str())
            .unwrap_or_default()
    }

    /// A query parameter, if given.
    pub fn query(&self, name: &str) -> Option<&str> {
        self.query
            .iter()
            .find(|(k, _)| k == name)
            .map(|(_, v)| v.as_str())
    }

    /// Whether a query flag is on (`1`, `true` or `yes`).
    pub fn flag(&self, name: &str) -> bool {
        matches!(self.query(name), Some("1" | "true" | "yes"))
    }

    /// Refuses (400) a query parameter that is not in `known`.
    pub fn only_query(&self, known: &[&str]) -> Result<(), ServiceError> {
        match self
            .query
            .iter()
            .find(|(k, _)| !known.contains(&k.as_str()))
        {
            Some((k, _)) => Err(ServiceError::bad_request(format!(
                "unknown query parameter {k:?} (expected {})",
                known.join(", ")
            ))),
            None => Ok(()),
        }
    }

    /// The body as `T` (400 when it does not parse).
    pub fn json<T: serde::de::DeserializeOwned>(&self) -> Result<T, ServiceError> {
        serde_json::from_value(self.body.clone())
            .map_err(|e| ServiceError::bad_request(format!("invalid JSON body: {e}")))
    }
}

/// What an operation's handler gets: the host's state, who calls and what
/// they sent. The access checks have passed.
pub struct Call<'a> {
    pub host: &'a dyn Host,
    pub caller: &'a Caller,
    pub req: &'a Request,
}

impl Call<'_> {
    /// The writer the body's `actor` and `session` name, under the caller.
    pub fn actor(&self) -> Result<Actor, ServiceError> {
        let w: Who = self.req.json()?;
        Ok(self.caller.actor(w.actor, w.session))
    }

    /// The writer for a portal-writable op: `owner` from a browser session,
    /// else [`Call::actor`].
    pub fn writer(&self) -> Result<Actor, ServiceError> {
        let w: Who = self.req.json()?;
        Ok(self.caller.writer(w.actor, w.session))
    }
}

/// A write's `actor` and `session` (the client fills them in).
#[derive(Deserialize, Default)]
pub(crate) struct Who {
    pub actor: Option<String>,
    pub session: Option<String>,
}

/// What an operation answers: its HTTP status (200 unless it made
/// something, 201, or only started it, 202) and its JSON body.
#[derive(Debug, Clone, PartialEq)]
pub struct Reply {
    pub status: u16,
    pub body: Body,
}

/// A reply's JSON body: a value, or one already encoded (a long list
/// written straight from the database).
#[derive(Debug, Clone, PartialEq)]
pub enum Body {
    Value(Value),
    Encoded(Vec<u8>),
}

impl Reply {
    /// `v` with status 200.
    pub fn ok(v: impl serde::Serialize) -> Result<Reply, ServiceError> {
        Reply::with(200, v)
    }

    /// `v` with `status`.
    pub fn with(status: u16, v: impl serde::Serialize) -> Result<Reply, ServiceError> {
        let v = serde_json::to_value(v).map_err(|e| ServiceError::new(500, format!("{e:#}")))?;
        Ok(Reply {
            status,
            body: Body::Value(v),
        })
    }

    /// Already encoded JSON, with status 200.
    pub fn encoded(json: Vec<u8>) -> Reply {
        Reply {
            status: 200,
            body: Body::Encoded(json),
        }
    }

    /// The body's bytes.
    pub fn bytes(&self) -> Vec<u8> {
        match &self.body {
            Body::Value(v) => serde_json::to_vec(v).unwrap_or_default(),
            Body::Encoded(b) => b.clone(),
        }
    }

    /// The body as a JSON value.
    pub fn json(&self) -> Value {
        match &self.body {
            Body::Value(v) => v.clone(),
            Body::Encoded(b) => serde_json::from_slice(b).unwrap_or_default(),
        }
    }
}

/// Extra security-config check for bot/task-run callers.
pub type SecurityCheck = fn(
    &axe_core::Connection,
    &axe_core::iam::Ctx,
    &Request,
) -> anyhow::Result<Option<(String, String)>>;

/// One operation of the service layer.
pub struct Op {
    /// `<noun>.<verb>`, unique.
    pub id: &'static str,
    pub kind: OpKind,
    /// One line on what it does (the API reference's).
    pub summary: &'static str,
    /// The canonical route; its method matches [`Op::kind`].
    pub http: Route,
    /// Older routes kept for clients from before the canonical one (served
    /// the same way, listed in `tests/service_ops.rs` until they go).
    pub legacy: &'static [Route],
    /// The CLI command it backs (`["rule", "add"]`), if any.
    pub cli: Option<[&'static str; 2]>,
    /// The permission it needs (`iam::PERMS`), checked on [`Op::resource_of`]
    /// (default `*`).
    pub perm: &'static str,
    /// The resource [`Op::perm`] is checked on (`bot:<name>`, `wake:<id>`);
    /// `None` checks `*`.
    pub resource_of: Option<fn(&Request) -> String>,
    /// The class of a write; `None` for a read.
    pub class: Option<Class>,
    /// The owned item a [`Class::Work`] call changes.
    pub work_of: Option<fn(&Request) -> Work>,
    /// Extra security-config check for bot/task-run callers (e.g. executable
    /// bot fields, bot channels, sealed form target/sender). Returns
    /// `Some((why, target))` to refuse with 403 (`missing_perm: "iam.admin"`).
    pub security_check: Option<SecurityCheck>,
    pub handler: fn(&Call) -> Result<Reply, ServiceError>,
}

impl Op {
    /// The canonical route, then the legacy ones.
    pub fn routes(&self) -> impl Iterator<Item = &Route> {
        std::iter::once(&self.http).chain(self.legacy)
    }

    /// The canonical path with `args` in its parameters.
    pub fn url(&self, args: &[&str]) -> String {
        self.http.url(args)
    }

    /// The canonical method.
    pub fn method(&self) -> &'static str {
        self.http.method
    }
}

impl std::fmt::Debug for Op {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "{} ({} {})", self.id, self.http.method, self.http.path)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_route_binds_its_parameters_and_builds_its_url() {
        let r = Route {
            method: "DELETE",
            path: "/api/rules/{id}",
        };
        assert_eq!(
            r.bind("DELETE", &["api", "rules", "7"]),
            Some(vec![("id", "7")])
        );
        assert_eq!(r.bind("POST", &["api", "rules", "7"]), None);
        assert_eq!(r.bind("DELETE", &["api", "rules"]), None);
        assert_eq!(r.bind("DELETE", &["api", "rules", ""]), None);
        assert_eq!(r.url(&["7"]), "/api/rules/7");
        assert_eq!(r.url(&["a b/c"]), "/api/rules/a%20b%2Fc");
    }
}
