//! The build this binary is: the crate version and the commit `build.rs`
//! found, as `axe --version`, `GET /api/version` and node reports show it.
//! And the protocol level node and CLI speak to the server at: one integer,
//! apart from the build, compared against the server's `min_protocol`
//! (`docs/user/guides/development.md`, "Node and CLI protocol").

use serde::{Deserialize, Serialize};

/// What `axe --version` prints: the crate version, plus the short commit
/// when the build knew it (`build.rs`).
pub const VERSION: &str = env!("AXE_VERSION");

/// The protocol level this build's node and CLI speak, and the newest the
/// server serves. Bump it in a PR that changes what node or CLI and server
/// say to each other (expand: the server keeps serving every level down to
/// [`MIN_PROTOCOL`]). 0 is every build from before the level existed.
pub const PROTOCOL: u32 = 1;

/// The oldest node or CLI protocol level the server still serves; below it,
/// work requests get HTTP 426 `upgrade_required`. Raised only by a contract
/// PR, once the installs that matter run a build at that level.
pub const MIN_PROTOCOL: u32 = 0;

/// The request header carrying the client's protocol level; a request
/// without it is level 0.
pub const PROTOCOL_HEADER: &str = "x-axe-protocol";

/// A build: what it prints, its commit and the release a node fetches it as.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "ts", derive(ts_rs::TS), ts(rename = "ServerBuild"))]
pub struct Build {
    /// What `axe --version` prints.
    pub version: String,
    /// The whole commit the binary was built from, when known.
    pub commit: Option<String>,
    /// The GitHub release this build is published as: `v<tag>` for a release
    /// build, else `sha-<commit>` (`build.rs`).
    pub artifact: String,
}

/// The running server's build and protocol levels (`GET /api/version`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "ts", derive(ts_rs::TS), ts(rename = "ServerVersion"))]
pub struct Version {
    /// What `axe --version` prints: the crate version, plus the short commit
    /// when the build knew it (`build.rs`). Same as `build.version`.
    pub version: String,
    /// The whole commit the binary was built from, when known. Same as
    /// `build.commit`.
    pub commit: Option<String>,
    /// The build, with the release a node fetches it as.
    #[serde(default)]
    #[cfg_attr(feature = "ts", ts(optional))]
    pub build: Option<Build>,
    /// The newest protocol level the server serves ([`PROTOCOL`]).
    #[serde(default)]
    pub protocol: u32,
    /// The oldest level it serves ([`MIN_PROTOCOL`]).
    #[serde(default)]
    pub min_protocol: u32,
}

pub fn build() -> Build {
    let commit = env!("AXE_COMMIT");
    Build {
        version: VERSION.to_string(),
        commit: (!commit.is_empty()).then(|| commit.to_string()),
        artifact: env!("AXE_ARTIFACT").to_string(),
    }
}

/// This build's version facts, with `min_protocol` the level it serves down to.
pub fn version_at(min_protocol: u32) -> Version {
    let build = build();
    Version {
        version: build.version.clone(),
        commit: build.commit.clone(),
        build: Some(build),
        protocol: PROTOCOL,
        min_protocol,
    }
}

pub fn version() -> Version {
    version_at(MIN_PROTOCOL)
}

/// A client's level from its [`PROTOCOL_HEADER`] value: missing is 0.
pub fn client_protocol(header: Option<&str>) -> Option<u32> {
    match header.map(str::trim) {
        None | Some("") => Some(0),
        Some(v) => v.parse().ok(),
    }
}

/// HTTP 426 for a client below the server's `min_protocol`: the client must
/// upgrade before it is served work. The server answers it with
/// [`UpgradeRequired::body`].
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct UpgradeRequired {
    /// The client's level.
    pub client: u32,
    /// The level it needs.
    pub min_protocol: u32,
}

impl std::fmt::Display for UpgradeRequired {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(
            f,
            "server needs protocol >= {}, this client is {}: run axe upgrade",
            self.min_protocol, self.client
        )
    }
}

impl std::error::Error for UpgradeRequired {}

impl UpgradeRequired {
    /// The 426 body: `code`, the levels, the server's build, and `error`
    /// (what every client prints for an error).
    pub fn body(&self) -> serde_json::Value {
        serde_json::json!({
            "code": "upgrade_required",
            "error": self.to_string(),
            "min_protocol": self.min_protocol,
            "protocol": PROTOCOL,
            "client_protocol": self.client,
            "build": build(),
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn missing_header_is_level_zero() {
        assert_eq!(client_protocol(None), Some(0));
        assert_eq!(client_protocol(Some("")), Some(0));
        assert_eq!(client_protocol(Some(" 3 ")), Some(3));
        assert_eq!(client_protocol(Some("x")), None);
        assert_eq!(client_protocol(Some("-1")), None);
    }

    #[test]
    fn version_publishes_build_and_levels() {
        let v = version();
        assert_eq!(v.protocol, PROTOCOL);
        assert_eq!(v.min_protocol, MIN_PROTOCOL);
        let b = v.build.unwrap();
        assert_eq!(b.version, v.version);
        assert_eq!(b.commit, v.commit);
        match &b.commit {
            Some(c) if !b.artifact.starts_with('v') => {
                assert_eq!(b.artifact, format!("sha-{c}"))
            }
            Some(_) => {}
            None => assert_eq!(b.artifact, format!("v{}", env!("CARGO_PKG_VERSION"))),
        }
    }

    #[test]
    fn upgrade_required_body_is_typed() {
        let b = UpgradeRequired {
            client: 0,
            min_protocol: 2,
        }
        .body();
        assert_eq!(b["code"], "upgrade_required");
        assert_eq!(b["min_protocol"], 2);
        assert_eq!(b["protocol"], PROTOCOL);
        assert_eq!(b["client_protocol"], 0);
        assert!(b["build"]["artifact"].is_string());
        assert!(b["error"].as_str().unwrap().contains("run axe upgrade"));
    }
}
