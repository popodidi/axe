//! The build this binary is: the crate version and the commit `build.rs`
//! found, as `axe --version`, `GET /api/version` and node reports show it.
//! And the protocol level node and CLI speak to the server at: one integer,
//! apart from the build, compared against the server's `min_protocol`
//! (`docs/user/guides/development.md`, "Node and CLI protocol").

use serde::{Deserialize, Serialize};

/// What `axe --version` prints: the crate version, plus the short commit
/// when the build knew it (`build.rs`).
pub const VERSION: &str = env!("AXE_VERSION");

/// The protocol level this build's node, CLI and desktop client speak, and
/// the newest the server serves. Bump it in a PR that changes what a client
/// and server say to each other (expand: the server keeps serving every
/// level down to [`MIN_PROTOCOL`]). 0 is every build from before the level
/// existed; 2 is the one user-scoped chat WebSocket and chat threads.
/// 3 adds exact runtime targets and a reported pick to rule explain. 4 is a
/// node that only takes work the server pushes and asks for none.
/// Optional features are named in [`CAPABILITIES`] instead, so a client
/// degrades on what a server lacks rather than refusing it.
/// 5 adds optional model limits to runtime reports.
/// 6 adds per-node runtime display names and the job to edit them.
pub const PROTOCOL: u32 = 6;

/// What this server offers beyond its protocol level, for a client to
/// check before using it (`GET /api/version` `capabilities`, plus
/// `max_blob_bytes:<n>`): the one user-scoped chat WebSocket
/// (`chat_ws_user`), opt-in multiplexed topic change frames on that socket
/// (`chat_ws_topics`, `?topics=1`), threads (`chat_threads`), button presses
/// (`chat_press`), transcribed WebM/Opus voice notes (`chat_voice_webm`),
/// and a `client_version` beside every `client` (`client_version`: a
/// button press may name it), remote control of a client that connects
/// the chat WebSocket with `?rc=1` (`rc`: the `rc_*` frames, envelope level 1),
/// server-side `kind` filtering on `GET /api/chats` (`chat_kind_filter`),
/// node samples on their own topic (`node_samples_topic`,
/// `?topics=1&node_samples=1`; without it they arrive as `node`), find in
/// one chat's messages (`chat_find`, `GET /api/chats/{id}/find`), the
/// owner's Inbox with its `inbox` topic (`inbox`, `GET /api/inbox`), and
/// incremental socket catch-up (`chat_ws_sync`: `boot_id`, per-topic `topic_seqs`,
/// and `?max_missed=` cap on `/api/chat/ws`).
pub const CAPABILITIES: [&str; 12] = [
    "chat_ws_user",
    "chat_ws_topics",
    "chat_threads",
    "chat_press",
    "chat_voice_webm",
    "rc",
    "client_version",
    "chat_kind_filter",
    "node_samples_topic",
    "chat_find",
    "inbox",
    "chat_ws_sync",
];

/// The oldest protocol level the server still serves a client (the CLI, Axe
/// Desktop's chat) at; below it, requests get HTTP 426 `upgrade_required`.
/// Raised only by a contract PR, once the installs that matter run a build
/// at that level. Nodes have their own, [`MIN_NODE_PROTOCOL`].
pub const MIN_PROTOCOL: u32 = 0;

/// The oldest level of a node the server gives work to. One below it that
/// asks for work gets HTTP 426 `upgrade_required`: it finishes what it runs
/// (`remote::liveness`), takes nothing new, and resumes once it runs a
/// newer build (the server's `node_gate.rs`).
pub const MIN_NODE_PROTOCOL: u32 = 4;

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
    /// What this build is published as: `v<tag>` for a release build (its
    /// GitHub release), else `sha-<commit>` (the image
    /// `ghcr.io/popodidi/axe:sha-<commit>`; `build.rs`).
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
    /// The oldest level of a node it gives work to ([`MIN_NODE_PROTOCOL`]);
    /// 0 from a server that has no separate one.
    #[serde(default)]
    #[cfg_attr(feature = "ts", ts(optional, as = "Option<u32>"))]
    pub min_node_protocol: u32,
    /// Optional features ([`CAPABILITIES`]) and `max_blob_bytes:<n>`;
    /// empty from a server before protocol 2.
    #[serde(default)]
    pub capabilities: Vec<String>,
    /// The largest blob the server takes (`POST /api/blobs`), when known.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "ts", ts(optional))]
    pub max_blob_bytes: Option<u64>,
    /// The Axe Desktop releases this server works with ([`desktop_compat`]);
    /// absent from a `sha-<commit>` build and from servers before it, which
    /// a client reads as unbounded.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "ts", ts(optional))]
    pub desktop_compat: Option<DesktopCompat>,
    /// The Axe Mobile releases this server works with ([`mobile_compat`]);
    /// absent from a `sha-<commit>` build and from servers before it, which
    /// a client reads as unbounded.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "ts", ts(optional))]
    pub mobile_compat: Option<DesktopCompat>,
}

/// The Axe Desktop versions a server works with: the half-open interval
/// `[min, max)` (`>= min` and `< max`), and the release to offer.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "ts", derive(ts_rs::TS))]
pub struct DesktopCompat {
    /// The oldest compatible Desktop version.
    pub min: String,
    /// The first Desktop version past the range.
    pub max: String,
    /// The Desktop version to offer: the server's own.
    pub recommended: String,
}

/// How many minors back a release still works with. Two minors ship a week, so
/// this is two weeks of them (`docs/user/guides/development.md`, "What a
/// release keeps working"). The release gate reads it here
/// (`scripts/compat_minors.py`).
pub const COMPAT_MINORS: u64 = 4;

/// The Desktop range of a release build (`v<M>.<N>.<z>`):
/// [`COMPAT_MINORS`] back up to, not including, the next minor
/// (`[M.(N-4).0, M.(N+1).0)`, never below `M.0.0`), and its own version
/// recommended. `None` for any other build (`sha-<commit>`,
/// a pre-release tag).
pub fn desktop_compat(build: &Build) -> Option<DesktopCompat> {
    let v = build.artifact.strip_prefix('v')?;
    let mut parts = v.split('.').map(|p| {
        (!p.is_empty() && p.bytes().all(|b| b.is_ascii_digit()))
            .then(|| p.parse::<u64>().ok())
            .flatten()
    });
    let (Some(Some(major)), Some(Some(minor)), Some(Some(patch)), None) =
        (parts.next(), parts.next(), parts.next(), parts.next())
    else {
        return None;
    };
    Some(DesktopCompat {
        min: format!("{major}.{}.0", minor.saturating_sub(COMPAT_MINORS)),
        max: format!("{major}.{}.0", minor + 1),
        recommended: format!("{major}.{minor}.{patch}"),
    })
}

/// The Mobile range of a release build (`v<M>.<N>.<z>`): same window as
/// [`desktop_compat`], so a phone can tell "update the app" from "update the
/// server". `None` for any other build (`sha-<commit>`, a pre-release tag).
pub fn mobile_compat(build: &Build) -> Option<DesktopCompat> {
    desktop_compat(build)
}

/// This binary's build. `$AXE_BUILD_ARTIFACT` (for tests and rehearsals
/// only, like `$AXE_MIN_PROTOCOL`) makes the process say it is that
/// release instead: `sha-<commit>` also sets the commit, and `v<tag>` the
/// version.
pub fn build() -> Build {
    let commit = env!("AXE_COMMIT");
    let own = Build {
        version: VERSION.to_string(),
        commit: (!commit.is_empty()).then(|| commit.to_string()),
        artifact: env!("AXE_ARTIFACT").to_string(),
    };
    match std::env::var("AXE_BUILD_ARTIFACT") {
        Ok(a) if !a.trim().is_empty() => as_artifact(own, a.trim()),
        _ => own,
    }
}

/// Where a user reads what may be sent, on GitHub: the `telemetry` folder as
/// it was in this build, so it never lists more or less than this build has.
pub fn telemetry_url() -> String {
    format!(
        "https://github.com/popodidi/axe/tree/{}/telemetry",
        source_ref(&build())
    )
}

/// The tag of a release, else the whole commit. Never a branch: that one
/// moves on.
fn source_ref(b: &Build) -> String {
    match &b.commit {
        Some(c) if !b.artifact.starts_with('v') => c.clone(),
        _ if b.artifact.starts_with('v') => b.artifact.clone(),
        _ => format!("v{}", env!("CARGO_PKG_VERSION")),
    }
}

fn as_artifact(own: Build, artifact: &str) -> Build {
    match (artifact.strip_prefix("sha-"), artifact.strip_prefix('v')) {
        (Some(c), _) => Build {
            version: format!(
                "{} ({})",
                own.version.split(' ').next().unwrap_or_default(),
                &c[..c.len().min(12)]
            ),
            commit: Some(c.to_string()),
            artifact: artifact.to_string(),
        },
        (_, Some(v)) => Build {
            version: v.to_string(),
            commit: None,
            artifact: artifact.to_string(),
        },
        _ => Build {
            artifact: artifact.to_string(),
            ..own
        },
    }
}

/// Whether `a` and `b` are the same build: the same commit when both know
/// theirs, else the same release.
pub fn same_build(a: &Build, b: &Build) -> bool {
    match (&a.commit, &b.commit) {
        (Some(x), Some(y)) => x == y,
        _ => a.artifact == b.artifact,
    }
}

/// This build's version facts, with `min_protocol` the level it serves down to.
pub fn version_at(min_protocol: u32) -> Version {
    let build = build();
    let desktop_compat = desktop_compat(&build);
    let mobile_compat = mobile_compat(&build);
    Version {
        version: build.version.clone(),
        commit: build.commit.clone(),
        build: Some(build),
        protocol: PROTOCOL,
        min_protocol,
        min_node_protocol: min_protocol.max(MIN_NODE_PROTOCOL),
        capabilities: CAPABILITIES.iter().map(|c| c.to_string()).collect(),
        max_blob_bytes: None,
        desktop_compat,
        mobile_compat,
    }
}

/// [`version_at`] for a server whose blob store takes at most
/// `max_blob_bytes`: also named in `capabilities`.
pub fn server_version(min_protocol: u32, max_blob_bytes: u64) -> Version {
    let mut v = version_at(min_protocol);
    v.capabilities
        .push(format!("max_blob_bytes:{max_blob_bytes}"));
    v.max_blob_bytes = Some(max_blob_bytes);
    v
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
    /// The error in a 426 body ([`UpgradeRequired::body`]); `None` for any
    /// other body.
    pub fn from_body(v: &serde_json::Value) -> Option<UpgradeRequired> {
        (v["code"] == "upgrade_required").then(|| UpgradeRequired {
            client: v["client_protocol"].as_u64().map_or(PROTOCOL, |n| n as u32),
            min_protocol: v["min_protocol"].as_u64().unwrap_or(0) as u32,
        })
    }

    /// The CLI's one line for it (it then exits 2).
    pub fn hint(&self) -> String {
        format!(
            "server needs protocol >= {}; run: axe upgrade (this axe speaks {})",
            self.min_protocol, self.client
        )
    }

    /// `e` or an error in its chain, when it is a 426.
    pub fn of(e: &anyhow::Error) -> Option<&UpgradeRequired> {
        e.chain().find_map(|c| c.downcast_ref::<UpgradeRequired>())
    }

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
    use proptest::prelude::*;

    #[test]
    fn the_public_list_is_the_one_of_this_build() {
        let own = |artifact: &str, commit: Option<&str>| {
            source_ref(&Build {
                version: "0.18.0".into(),
                commit: commit.map(String::from),
                artifact: artifact.into(),
            })
        };
        let sha = "0123456789abcdef0123456789abcdef01234567";
        assert_eq!(own("v0.18.0", Some(sha)), "v0.18.0");
        assert_eq!(own(&format!("sha-{sha}"), Some(sha)), sha);
        // A build that does not know its commit: the release it comes from.
        let release = format!("v{}", env!("CARGO_PKG_VERSION"));
        assert_eq!(own("dev", None), release);
        let url = telemetry_url();
        assert!(url.starts_with("https://github.com/popodidi/axe/tree/"));
        assert!(
            url.ends_with("/telemetry") && !url.contains("/main/"),
            "{url}"
        );
    }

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
        assert_eq!(v.capabilities, CAPABILITIES);
        let s = server_version(1, 5 << 20);
        assert_eq!((s.min_protocol, s.max_blob_bytes), (1, Some(5 << 20)));
        assert_eq!(s.capabilities.last().unwrap(), "max_blob_bytes:5242880");
        assert!(serde_json::to_value(&v)
            .unwrap()
            .get("max_blob_bytes")
            .is_none());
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
    fn desktop_compat_spans_four_minors_back_and_this_one() {
        let at = |artifact: &str| {
            desktop_compat(&Build {
                version: String::new(),
                commit: None,
                artifact: artifact.to_string(),
            })
        };
        assert_eq!(
            at("v0.18.0"),
            Some(DesktopCompat {
                min: "0.14.0".into(),
                max: "0.19.0".into(),
                recommended: "0.18.0".into(),
            })
        );
        for (low, min, max) in [
            ("v0.0.3", "0.0.0", "0.1.0"),
            ("v0.3.1", "0.0.0", "0.4.0"),
            ("v0.5.0", "0.1.0", "0.6.0"),
        ] {
            let c = at(low).unwrap();
            assert_eq!((c.min.as_str(), c.max.as_str()), (min, max), "{low}");
        }
        for none in [
            "sha-abc123",
            "v0.16.0-rc.1",
            "v0.16",
            "v0.16.x",
            "0.16.0",
            "v0.16.0.1",
        ] {
            assert_eq!(at(none), None, "{none}");
        }
        let v = serde_json::to_value(version_at(0)).unwrap();
        let release = v["build"]["artifact"].as_str().unwrap().starts_with('v');
        assert_eq!(v.get("desktop_compat").is_some(), release);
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

    proptest! {
        /// Protocol 2: a client's header names its level (missing is 0, junk is
        /// no level); a client below `min_protocol` gets the 426 body naming
        /// both; the version a server publishes carries every capability and
        /// its blob limit, which a client reads back from `capabilities[]`.
        #[test]
        fn the_protocol_handshake_keeps_its_invariants(
            header in proptest::option::of(prop_oneof![
                (0u32..6).prop_map(|n| n.to_string()),
                (0u32..6).prop_map(|n| format!(" {n} ")),
                Just(String::new()),
                "[a-z-]{1,4}",
            ]),
            min in 0u32..4,
            max_blob in 1u64..(1 << 34),
        ) {
            let level = client_protocol(header.as_deref());
            match header.as_deref().map(str::trim) {
                None | Some("") => prop_assert_eq!(level, Some(0)),
                Some(h) => prop_assert_eq!(level, h.parse().ok()),
            }
            if let Some(l) = level.filter(|l| *l < min) {
                let body = UpgradeRequired { client: l, min_protocol: min }.body();
                prop_assert_eq!(&body["code"], "upgrade_required");
                prop_assert_eq!(body["client_protocol"].as_u64(), Some(u64::from(l)));
                prop_assert_eq!(body["min_protocol"].as_u64(), Some(u64::from(min)));
                prop_assert_eq!(body["protocol"].as_u64(), Some(u64::from(PROTOCOL)));
            }
            let v = server_version(min, max_blob);
            prop_assert_eq!(v.protocol, PROTOCOL);
            prop_assert_eq!(PROTOCOL, 6);
            prop_assert_eq!(v.min_protocol, min);
            prop_assert_eq!(v.min_node_protocol, min.max(MIN_NODE_PROTOCOL));
            for c in CAPABILITIES {
                prop_assert!(v.capabilities.iter().any(|x| x == c), "{c} missing");
            }
            let blob: Vec<u64> = v
                .capabilities
                .iter()
                .filter_map(|c| c.strip_prefix("max_blob_bytes:")?.parse().ok())
                .collect();
            prop_assert_eq!(blob, vec![max_blob]);
            prop_assert_eq!(v.max_blob_bytes, Some(max_blob));
            // Over the wire and back, as a client reads it.
            let back: Version =
                serde_json::from_value(serde_json::to_value(&v).unwrap()).unwrap();
            prop_assert_eq!(back, v);
        }
    }
}
