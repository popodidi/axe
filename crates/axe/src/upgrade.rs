//! Releases: the once-a-day check for a newer GitHub release ([`Check`]) and
//! `axe upgrade`, which replaces this binary with a release's and then
//! refreshes the skill (`skill.rs`).
//!
//! Releases come from the GitHub REST API: `GET /repos/{owner}/{repo}/releases/latest`
//! (the newest non-prerelease, non-draft release) and
//! `GET /repos/{owner}/{repo}/releases/tags/{tag}`, unauthenticated, reading
//! `tag_name` and `assets[].{name, browser_download_url}`. `$AXE_RELEASE_API`
//! replaces the `https://api.github.com/repos/popodidi/axe` base (tests, mirrors).
//! A release's binaries are `axe-<tag>-<os>-<arch>.tar.gz` ([`asset_name`]),
//! each with `<asset>.sha256` and a line in `SHA256SUMS`.
//!
//! A per-commit build of `main` (`sha-<commit>`, what a node fetches to match
//! its server) is no GitHub release: it is the image
//! `ghcr.io/popodidi/axe:sha-<commit>` ([`stage`], [`image`]).
//!
//! Channels (`[upgrade] channel` in the config file, `axe upgrade --channel`):
//! `stable` follows `/releases/latest` by version; `edge` follows the one
//! rolling prerelease tagged `edge` (`.github/workflows/image.yml`), the build
//! of `main`'s head at its `target_commitish`, by commit: any other commit
//! than this build's is an upgrade. Its binaries are `axe-edge-<os>-<arch>.tar.gz`.
//!
//! A binary inside a macOS app bundle (`*.app/Contents/Resources/`, the one
//! Axe Desktop ships) is never replaced in place: it moves with the app, so
//! `axe upgrade` says so and exits successfully, and the daily hint stays
//! quiet ([`desktop_managed`]).
use std::cmp::Ordering;
use std::collections::BTreeMap;
use std::io::{IsTerminal, Read};
use std::path::{Path, PathBuf};
use std::sync::mpsc;
use std::time::Duration;

use anyhow::{bail, Context, Result};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};

use crate::config::Channel;
use crate::skill::{agent_session, cache_dir, now_secs};

pub const REPO: &str = "popodidi/axe";
const API: &str = "https://api.github.com/repos/popodidi/axe";
/// The running binary's version.
pub const VERSION: &str = env!("CARGO_PKG_VERSION");
/// Seconds a cached release check stays fresh.
const CHECK_EVERY: u64 = 24 * 3600;
/// Largest download `axe upgrade` accepts.
const MAX_DOWNLOAD: u64 = 512 << 20;
/// The tag of the rolling prerelease the edge channel follows.
pub const EDGE: &str = "edge";

#[derive(Debug, Clone, Deserialize)]
pub struct Release {
    pub tag_name: String,
    /// What the tag was created at; for `edge`, the commit it holds.
    #[serde(default)]
    pub target_commitish: Option<String>,
    #[serde(default)]
    pub assets: Vec<Asset>,
}

#[derive(Debug, Clone, Deserialize)]
pub struct Asset {
    pub name: String,
    pub browser_download_url: String,
}

fn api_base() -> String {
    std::env::var("AXE_RELEASE_API")
        .ok()
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| API.to_string())
        .trim_end_matches('/')
        .to_string()
}

/// An agent for `url` (through the environment's proxy, if any).
fn agent(url: &str, timeout: Duration) -> ureq::Agent {
    axe_core::proxy::agent_builder(url)
        .timeout_connect(timeout)
        .timeout(timeout)
        .user_agent(&format!("axe/{VERSION}"))
        .build()
}

/// The latest release, or the release tagged `tag`.
pub fn fetch_release(tag: Option<&str>, timeout: Duration) -> Result<Release> {
    let url = match tag {
        Some(t) => format!("{}/releases/tags/{t}", api_base()),
        None => format!("{}/releases/latest", api_base()),
    };
    match agent(&url, timeout)
        .get(&url)
        .set("Accept", "application/vnd.github+json")
        .call()
    {
        Ok(r) => Ok(r.into_json().with_context(|| format!("read {url}"))?),
        Err(ureq::Error::Status(404, _)) => match tag {
            Some(t) => bail!("no release {t} in {REPO}"),
            None => bail!("{REPO} has no published release"),
        },
        Err(e) => Err(e).with_context(|| format!("GET {url}")),
    }
}

/// A `[v]X.Y.Z[-pre][+build]` version.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Version {
    core: [u64; 3],
    pre: Vec<String>,
}

impl Version {
    pub fn parse(s: &str) -> Option<Version> {
        let s = s.trim();
        let s = s.strip_prefix('v').unwrap_or(s);
        let s = s.split('+').next()?;
        let (core, pre) = match s.split_once('-') {
            Some((c, p)) => (c, p.split('.').map(str::to_string).collect()),
            None => (s, vec![]),
        };
        let mut parts = core.split('.').map(|p| p.parse::<u64>().ok());
        let v = [parts.next()??, parts.next()??, parts.next()??];
        if parts.next().is_some() {
            return None;
        }
        Some(Version { core: v, pre })
    }
}

impl Ord for Version {
    /// Semver precedence: a pre-release sorts before its release; numeric
    /// identifiers compare as numbers and before alphanumeric ones.
    fn cmp(&self, other: &Self) -> Ordering {
        self.core
            .cmp(&other.core)
            .then_with(|| match (self.pre.is_empty(), other.pre.is_empty()) {
                (true, true) => Ordering::Equal,
                (true, false) => Ordering::Greater,
                (false, true) => Ordering::Less,
                (false, false) => {
                    for (a, b) in self.pre.iter().zip(&other.pre) {
                        let o = match (a.parse::<u64>(), b.parse::<u64>()) {
                            (Ok(x), Ok(y)) => x.cmp(&y),
                            (Ok(_), Err(_)) => Ordering::Less,
                            (Err(_), Ok(_)) => Ordering::Greater,
                            (Err(_), Err(_)) => a.cmp(b),
                        };
                        if o != Ordering::Equal {
                            return o;
                        }
                    }
                    self.pre.len().cmp(&other.pre.len())
                }
            })
    }
}

impl PartialOrd for Version {
    fn partial_cmp(&self, other: &Self) -> Option<Ordering> {
        Some(self.cmp(other))
    }
}

/// Whether release `tag` is newer than version `running`; false when either
/// does not parse.
pub fn is_newer(tag: &str, running: &str) -> bool {
    match (Version::parse(tag), Version::parse(running)) {
        (Some(t), Some(r)) => t > r,
        _ => false,
    }
}

impl Release {
    /// The whole commit `target_commitish` names, when it is one (not a branch).
    pub fn commit(&self) -> Option<&str> {
        self.target_commitish
            .as_deref()
            .filter(|c| c.len() == 40 && c.chars().all(|c| c.is_ascii_hexdigit()))
    }
}

/// `[upgrade] channel` of the config file (`$AXE_CONFIG`), read on its own,
/// so a config this binary cannot load otherwise (a newer release's keys)
/// still upgrades; stable when the file or the key is missing or the file
/// is not TOML. A value other than `stable` or `edge` is an error.
pub fn configured_channel() -> Result<Channel> {
    let Ok(path) = crate::config::default_path() else {
        return Ok(Channel::Stable);
    };
    let Ok(text) = std::fs::read_to_string(&path) else {
        return Ok(Channel::Stable);
    };
    let Ok(table) = text.parse::<toml::Table>() else {
        return Ok(Channel::Stable);
    };
    match table.get("upgrade").and_then(|u| u.get("channel")) {
        None => Ok(Channel::Stable),
        Some(toml::Value::String(c)) => c
            .parse()
            .with_context(|| format!("[upgrade] channel in {}", path.display())),
        Some(v) => bail!(
            "[upgrade] channel in {} is {v}: stable or edge",
            path.display()
        ),
    }
}

/// The first 12 characters of `commit`, as `axe --version` shows it.
fn short(commit: &str) -> &str {
    &commit[..commit.len().min(12)]
}

/// `<os>-<arch>` of this build, as release assets name it.
pub fn platform() -> String {
    // `std::env::consts` names match the asset names: linux, macos;
    // x86_64, aarch64.
    format!("{}-{}", std::env::consts::OS, std::env::consts::ARCH)
}

/// The binary tarball of release `tag` for `platform` (`edge` for the edge
/// prerelease's).
pub fn asset_name(tag: &str, platform: &str) -> String {
    format!("axe-{tag}-{platform}.tar.gz")
}

/// The from-source install of `tag`, for a platform without a binary.
pub fn cargo_command(tag: &str) -> String {
    format!("cargo install --locked --git https://github.com/{REPO} --tag {tag} axe-os")
}

/// The from-source install of `commit` (an edge build).
fn cargo_rev_command(commit: &str) -> String {
    format!("cargo install --locked --git https://github.com/{REPO} --rev {commit} axe-os")
}

#[derive(Debug, Default, Serialize, Deserialize)]
struct Cached {
    checked_at: u64,
    /// The latest release's tag; on the edge channel, edge's commit.
    latest: Option<String>,
    /// The channel `latest` is of; missing (an older cache) is stable.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    channel: Option<Channel>,
}

fn cache_file() -> Option<PathBuf> {
    cache_dir().map(|d| d.join("release-check.json"))
}

/// The cached check of `channel`; one of another channel is none.
fn read_cache(channel: Channel) -> Option<Cached> {
    let c: Cached = serde_json::from_slice(&std::fs::read(cache_file()?).ok()?).ok()?;
    (c.channel.unwrap_or_default() == channel).then_some(c)
}

/// Records a check of `channel`; a failed one (`latest` None) keeps the
/// last known result of that channel.
fn write_cache(channel: Channel, latest: Option<String>) {
    let Some(file) = cache_file() else {
        return;
    };
    let latest = latest.or_else(|| read_cache(channel).and_then(|c| c.latest));
    let c = Cached {
        checked_at: now_secs(),
        latest,
        channel: (channel != Channel::Stable).then_some(channel),
    };
    if let Some(dir) = file.parent() {
        let _ = std::fs::create_dir_all(dir);
    }
    if let Ok(b) = serde_json::to_vec(&c) {
        let _ = std::fs::write(file, b);
    }
}

/// Whether the release check runs: stderr is a terminal (`AXE_ASSUME_TTY=1`
/// stands in for one), not an agent session, and not switched off with
/// `AXE_UPDATE_CHECK` (`0`, `false`, `off` or `no`; for air-gapped shells).
pub fn check_enabled() -> bool {
    let tty =
        std::io::stderr().is_terminal() || std::env::var("AXE_ASSUME_TTY").is_ok_and(|v| v == "1");
    tty && !agent_session() && !update_check_off()
}

/// `AXE_UPDATE_CHECK` set to `0`, `false`, `off` or `no`.
fn update_check_off() -> bool {
    std::env::var("AXE_UPDATE_CHECK").is_ok_and(|v| {
        matches!(
            v.trim().to_ascii_lowercase().as_str(),
            "0" | "false" | "off" | "no"
        )
    })
}

/// The once-a-day release check around a command: [`Check::start`] before it
/// (a background fetch when the cache is stale), [`Check::finish`] after it
/// (the hint, waiting at most a second more for the fetch). A network error
/// only skips the hint. It follows `[upgrade] channel`: stable hints at a
/// newer release version, edge at an edge commit other than this build's.
pub enum Check {
    Off,
    Cached(Channel, Option<String>),
    Fetching(Channel, mpsc::Receiver<Option<String>>),
}

impl Check {
    pub fn start() -> Check {
        if !check_enabled() || current_exe().is_ok_and(|e| desktop_managed(&e)) {
            return Check::Off;
        }
        let channel = configured_channel().unwrap_or_default();
        if let Some(c) = read_cache(channel) {
            if now_secs().saturating_sub(c.checked_at) < CHECK_EVERY {
                return Check::Cached(channel, c.latest);
            }
        }
        let (tx, rx) = mpsc::channel();
        std::thread::spawn(move || {
            let tag = (channel == Channel::Edge).then_some(EDGE);
            let latest =
                fetch_release(tag, Duration::from_secs(3))
                    .ok()
                    .and_then(|r| match channel {
                        Channel::Stable => Some(r.tag_name),
                        Channel::Edge => r.commit().map(str::to_string),
                    });
            write_cache(channel, latest.clone());
            let _ = tx.send(latest);
        });
        Check::Fetching(channel, rx)
    }

    pub fn finish(self) {
        let (channel, latest) = match self {
            Check::Off => return,
            Check::Cached(c, l) => (c, l),
            Check::Fetching(c, rx) => (c, rx.recv_timeout(Duration::from_secs(1)).ok().flatten()),
        };
        let Some(latest) = latest else {
            return;
        };
        match channel {
            Channel::Stable if is_newer(&latest, VERSION) => {
                eprintln!("axe: {latest} is available (running {VERSION}); run `axe upgrade`")
            }
            Channel::Edge => {
                let running = crate::version::build();
                // A build that does not know its commit cannot tell.
                if running.commit.is_some_and(|c| c != latest) {
                    eprintln!(
                        "axe: edge build {} is available (running {}); run `axe upgrade`",
                        short(&latest),
                        running.version
                    );
                }
            }
            Channel::Stable => {}
        }
    }
}

/// `axe upgrade`.
pub struct Options {
    /// A release tag (`vX.Y.Z`); default the latest release.
    pub version: Option<String>,
    /// `--channel`: this run's channel instead of `[upgrade] channel`.
    pub channel: Option<Channel>,
    /// Only report whether an upgrade is available.
    pub check: bool,
    /// On a platform without a release binary, run the `cargo install`.
    pub cargo: bool,
}

/// What `axe upgrade` prints for a binary Axe Desktop ships.
pub const DESKTOP_MANAGED: &str =
    "axe is managed by Axe Desktop; update via Axe Desktop → Check for Updates";

/// Whether `exe` (canonical: a symlink such as `/usr/local/bin/axe` already
/// resolved) lies inside an app bundle's `Contents/Resources/`, where Axe
/// Desktop puts its `axe` (`Axe Desktop.app/Contents/Resources/bin/axe`).
/// Overwriting it would break the bundle's signature and its version
/// coupling with the app.
pub fn desktop_managed(exe: &Path) -> bool {
    let parts: Vec<_> = exe.components().map(|c| c.as_os_str()).collect();
    parts.windows(3).any(|w| {
        w[0].to_str()
            .is_some_and(|s| s.len() > 4 && s.ends_with(".app"))
            && w[1] == "Contents"
            && w[2] == "Resources"
    })
}

pub fn upgrade(opts: &Options) -> Result<()> {
    // Before any network: an app-bundled binary is the app's to replace.
    let exe = current_exe()?;
    if desktop_managed(&exe) {
        println!("{DESKTOP_MANAGED}");
        println!("({} ships inside the app)", exe.display());
        return Ok(());
    }
    let channel = match opts.channel {
        Some(c) => c,
        None if opts.version.is_some() => Channel::Stable,
        None => configured_channel()?,
    };
    if channel == Channel::Edge && opts.version.is_some() {
        bail!("--version names a release; the edge channel has one build (drop --version)");
    }
    match channel {
        Channel::Stable => upgrade_stable(opts),
        Channel::Edge => upgrade_edge(opts),
    }
}

fn upgrade_stable(opts: &Options) -> Result<()> {
    let tag = opts.version.as_deref().map(|v| {
        if v.starts_with('v') {
            v.to_string()
        } else {
            format!("v{v}")
        }
    });
    let release = fetch_release(tag.as_deref(), Duration::from_secs(30))?;
    let tag = release.tag_name.clone();
    if opts.version.is_none() {
        write_cache(Channel::Stable, Some(tag.clone()));
    }
    let name = asset_name(&tag, &platform());
    let asset = release.assets.iter().find(|a| a.name == name);
    let running = crate::version::build();
    // `--channel stable` switches to the release: a build that is not that
    // release (an edge or source build) is replaced even when it is newer.
    let switch =
        opts.channel == Some(Channel::Stable) && opts.version.is_none() && running.artifact != tag;
    let newer = is_newer(&tag, VERSION) || switch;
    let same = Version::parse(&tag) == Version::parse(VERSION) && !switch;
    // A main build (edge or source) says so: `--version` alone does not.
    let this = if running.artifact.starts_with('v') {
        VERSION.to_string()
    } else {
        format!("{}, a build of main", running.version)
    };
    if opts.check {
        let what = if opts.version.is_some() {
            "release"
        } else {
            "latest"
        };
        println!("running {this}, {what} {tag}");
        if newer || (opts.version.is_some() && !same) {
            match asset {
                Some(_) => println!("upgrade available: axe upgrade{}", flag(opts)),
                None => println!(
                    "no {} binary in {tag}; install from source: {}",
                    platform(),
                    cargo_command(&tag)
                ),
            }
        } else {
            println!("up to date");
            if !running.artifact.starts_with('v') {
                println!("`axe upgrade --channel stable` replaces this build with {tag}");
            }
        }
        return Ok(());
    }
    if same || (!newer && opts.version.is_none()) {
        println!("axe {VERSION} is up to date (release {tag})");
        if !running.artifact.starts_with('v') {
            println!(
                "this is {}, a build of main; `axe upgrade --channel stable` replaces it with {tag}",
                running.version
            );
        }
        return Ok(());
    }
    let Some(asset) = asset else {
        return from_source(opts, &tag, &cargo_command(&tag));
    };
    let exe = current_exe()?;
    replace(&exe, &release, asset)?;
    println!(
        "upgraded {} from {} to {tag}",
        exe.display(),
        running.version
    );
    refresh_skill(&exe);
    Ok(())
}

/// The edge channel: the `edge` prerelease's binary for this platform,
/// when its commit is not this build's.
fn upgrade_edge(opts: &Options) -> Result<()> {
    let release = fetch_release(Some(EDGE), Duration::from_secs(30))
        .with_context(|| format!("the edge channel follows the `{EDGE}` prerelease of {REPO}"))?;
    let commit = release.commit().map(str::to_string);
    write_cache(Channel::Edge, commit.clone());
    let name = asset_name(EDGE, &platform());
    let asset = release.assets.iter().find(|a| a.name == name);
    let running = crate::version::build();
    let current = commit.is_some() && running.commit == commit;
    let edge = match &commit {
        Some(c) => format!("edge {} (main's head, commit {c})", short(c)),
        None => "edge (commit unknown)".to_string(),
    };
    let source = cargo_rev_command(commit.as_deref().unwrap_or("main"));
    if opts.check {
        println!("running {}, {edge}", running.version);
        if current {
            println!("up to date");
        } else if asset.is_some() {
            println!("upgrade available: axe upgrade{}", flag(opts));
        } else {
            println!(
                "no {} binary in {EDGE}; install from source: {source}",
                platform()
            );
        }
        return Ok(());
    }
    if current {
        println!("axe {} is up to date ({edge})", running.version);
        return Ok(());
    }
    let Some(asset) = asset else {
        return from_source(opts, EDGE, &source);
    };
    let exe = current_exe()?;
    replace(&exe, &release, asset)?;
    println!(
        "upgraded {} from {} to {edge}",
        exe.display(),
        running.version
    );
    refresh_skill(&exe);
    Ok(())
}

fn current_exe() -> Result<PathBuf> {
    std::env::current_exe()
        .and_then(|p| p.canonicalize())
        .context("locate the running axe binary")
}

/// The new binary embeds the new skill, so it does the refresh.
fn refresh_skill(exe: &Path) {
    match std::process::Command::new(exe)
        .args(["skill", "install"])
        .status()
    {
        Ok(s) if s.success() => {}
        _ => eprintln!("axe: the skill was not refreshed (see above); `axe skill install` retries"),
    }
}

/// `what` has no binary for this platform: the `cargo install` `cmd`, run
/// with `--cargo`.
fn from_source(opts: &Options, what: &str, cmd: &str) -> Result<()> {
    if !opts.cargo {
        bail!(
            "{what} has no {} binary; install it from source:\n  {cmd}\n\
             (or run `axe upgrade{} --cargo`)",
            platform(),
            flag(opts)
        );
    }
    println!("{what} has no {} binary; running: {cmd}", platform());
    let status = std::process::Command::new("cargo")
        .args(cmd.split(' ').skip(1))
        .status()
        .context("run cargo")?;
    if !status.success() {
        bail!("cargo install failed ({status})");
    }
    println!("installed {what} with cargo; `axe skill install` refreshes the skill");
    Ok(())
}

fn flag(opts: &Options) -> String {
    let mut f = String::new();
    if let Some(c) = opts.channel {
        f.push_str(&format!(" --channel {}", c.as_str()));
    }
    if let Some(v) = &opts.version {
        f.push_str(&format!(" --version {v}"));
    }
    f
}

fn download(url: &str) -> Result<Vec<u8>> {
    let r = agent(url, Duration::from_secs(300))
        .get(url)
        .call()
        .with_context(|| format!("GET {url}"))?;
    let mut buf = Vec::new();
    r.into_reader()
        .take(MAX_DOWNLOAD + 1)
        .read_to_end(&mut buf)
        .with_context(|| format!("read {url}"))?;
    if buf.len() as u64 > MAX_DOWNLOAD {
        bail!("{url} is larger than {MAX_DOWNLOAD} bytes");
    }
    Ok(buf)
}

/// The expected sha256 of `name`: its `.sha256` asset, else its `SHA256SUMS`
/// line (`<hex>  <name>`).
fn expected_sha256(release: &Release, name: &str) -> Result<String> {
    for (sums, single) in [
        (format!("{name}.sha256"), true),
        ("SHA256SUMS".into(), false),
    ] {
        let Some(a) = release.assets.iter().find(|a| a.name == sums) else {
            continue;
        };
        let text = String::from_utf8(download(&a.browser_download_url)?)
            .with_context(|| format!("{sums} is not text"))?;
        for line in text.lines() {
            let mut parts = line.split_whitespace();
            let (Some(hex), file) = (parts.next(), parts.next()) else {
                continue;
            };
            let file = file.map(|f| f.trim_start_matches('*'));
            if file == Some(name) || (single && file.is_none()) {
                let hex = hex.to_ascii_lowercase();
                if hex.len() == 64 && hex.chars().all(|c| c.is_ascii_hexdigit()) {
                    return Ok(hex);
                }
            }
        }
    }
    bail!("{} has no checksum for {name}", release.tag_name)
}

/// Downloads and verifies `asset`, then renames its `axe` over `exe`.
fn replace(exe: &Path, release: &Release, asset: &Asset) -> Result<()> {
    let dir = exe.parent().context("the axe binary has no directory")?;
    let work = dir.join(format!(".axe-upgrade-{}", std::process::id()));
    let result = unpack(&work, exe, release, asset).and_then(|new| {
        std::fs::rename(&new, exe).with_context(|| format!("replace {}", exe.display()))
    });
    let _ = std::fs::remove_dir_all(&work);
    result
}

/// The node's self-upgrade fetch (`axe-node` `self_upgrade.rs`): the
/// binary of `tag` (the server's `build.artifact`) for this platform,
/// unpacked into `.axe-upgrade-<tag>/axe` beside `exe` (so the swap is one
/// rename) and returned. `v<tag>` is a GitHub release, verified against its
/// sha256 like `axe upgrade`'s; `sha-<commit>` is the image of that `main`
/// commit ([`image`]). Nothing is replaced.
pub fn stage(tag: &str, exe: &Path) -> Result<PathBuf> {
    let dir = exe.parent().context("the axe binary has no directory")?;
    let work = dir.join(format!(".axe-upgrade-{tag}"));
    let _ = std::fs::remove_dir_all(&work);
    let unpacked = match tag.strip_prefix("sha-") {
        Some(commit) => image::unpack(&work, exe, commit),
        None => fetch_release(Some(tag), Duration::from_secs(30)).and_then(|release| {
            let name = asset_name(&release.tag_name, &platform());
            let asset = release
                .assets
                .iter()
                .find(|a| a.name == name)
                .with_context(|| format!("release {tag} has no {name}"))?;
            unpack(&work, exe, &release, asset)
        }),
    };
    // Only `.axe-upgrade-<tag>/axe` stays: the node deletes that folder.
    let staged = unpacked.and_then(|p| {
        let to = work.join("axe");
        std::fs::rename(&p, &to)?;
        for e in std::fs::read_dir(&work)?.flatten() {
            if e.file_name() != "axe" {
                let _ = std::fs::remove_dir_all(e.path());
                let _ = std::fs::remove_file(e.path());
            }
        }
        Ok(to)
    });
    match staged {
        Ok(p) => Ok(p),
        Err(e) => {
            let _ = std::fs::remove_dir_all(&work);
            Err(e)
        }
    }
}

/// Creates `work` for a staged binary; `exe` names the binary it is for, in
/// the error when its folder is not writable.
fn create_work(work: &Path, exe: &Path) -> Result<()> {
    if let Err(e) = std::fs::create_dir(work) {
        if e.kind() == std::io::ErrorKind::PermissionDenied {
            bail!(
                "cannot replace {}: {} is not writable; rerun with access to it, or reinstall",
                exe.display(),
                work.parent().unwrap_or(work).display()
            );
        }
        return Err(e).with_context(|| format!("create {}", work.display()));
    }
    Ok(())
}

fn sha256_hex(bytes: &[u8]) -> String {
    Sha256::digest(bytes)
        .iter()
        .map(|b| format!("{b:02x}"))
        .collect()
}

/// Creates `work`, downloads `asset` into it, checks its sha256 and that its
/// `axe` runs here; returns that `axe` (`work/x/axe`).
fn unpack(work: &Path, exe: &Path, release: &Release, asset: &Asset) -> Result<PathBuf> {
    create_work(work, exe)?;
    let want = expected_sha256(release, &asset.name)?;
    let bytes = download(&asset.browser_download_url)?;
    let have = sha256_hex(&bytes);
    if have != want {
        bail!(
            "checksum mismatch for {}: expected {want}, got {have}; the binary was not replaced",
            asset.name
        );
    }
    extract(work, &asset.name, &bytes, "axe")?
        .with_context(|| format!("{} has no axe binary", asset.name))
}

/// Writes the gzipped tarball `bytes` to `work/name` and extracts its file
/// `member` into `work/x`; None when it has no such file. The extracted
/// binary is made executable and must run here (`--version`); returns it.
fn extract(work: &Path, name: &str, bytes: &[u8], member: &str) -> Result<Option<PathBuf>> {
    let tarball = work.join(name);
    std::fs::write(&tarball, bytes)?;
    let out = work.join("x");
    let _ = std::fs::remove_dir_all(&out);
    std::fs::create_dir(&out)?;
    let status = std::process::Command::new("tar")
        .arg("-xzf")
        .arg(&tarball)
        .arg("-C")
        .arg(&out)
        .arg(member)
        .stderr(std::process::Stdio::null())
        .status()
        .context("run tar")?;
    let _ = std::fs::remove_file(&tarball);
    let new = out.join(member);
    if !status.success() || !new.is_file() {
        return Ok(None);
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(&new, std::fs::Permissions::from_mode(0o755))?;
    }
    let ran = std::process::Command::new(&new)
        .arg("--version")
        .output()
        .context("run the downloaded axe")?;
    if !ran.status.success() {
        bail!("the downloaded axe does not run on this machine");
    }
    Ok(Some(new))
}

/// Per-commit builds from the container registry: `image.yml` pushes
/// `ghcr.io/popodidi/axe:sha-<commit>` for every `main` commit (newest 30
/// kept), a public package pulled anonymously with the OCI distribution API
/// (<https://github.com/opencontainers/distribution-spec/blob/main/spec.md>):
/// `GET /v2/<name>/manifests/<tag>` answers 401 with a `WWW-Authenticate:
/// Bearer realm=..,service=..` challenge, `GET <realm>?service=..&scope=
/// repository:<name>:pull` gives a `token`
/// (<https://distribution.github.io/distribution/spec/auth/token/>), and with
/// it the manifest and `GET /v2/<name>/blobs/<digest>` (a redirect to storage,
/// followed without the token). Every blob is checked against its digest;
/// the config must name the commit (`org.opencontainers.image.revision`) and
/// linux/amd64; the binary is `usr/local/bin/axe` of a layer, searched from
/// the top. `$AXE_IMAGE_REGISTRY` replaces `https://ghcr.io` (tests).
pub mod image {
    use super::*;

    pub const REGISTRY: &str = "https://ghcr.io";
    pub const NAME: &str = "popodidi/axe";
    /// Manifest media types accepted (single-platform images).
    const ACCEPT: &str = "application/vnd.oci.image.manifest.v1+json, \
                          application/vnd.docker.distribution.manifest.v2+json";
    const BINARY: &str = "usr/local/bin/axe";
    const REVISION: &str = "org.opencontainers.image.revision";

    #[derive(Debug, Deserialize)]
    struct Descriptor {
        digest: String,
        #[serde(default)]
        size: u64,
    }

    #[derive(Debug, Deserialize)]
    struct Manifest {
        config: Descriptor,
        #[serde(default)]
        layers: Vec<Descriptor>,
    }

    #[derive(Debug, Default, Deserialize)]
    struct Config {
        #[serde(default)]
        architecture: String,
        #[serde(default)]
        os: String,
        #[serde(default)]
        config: Inner,
    }

    #[derive(Debug, Default, Deserialize)]
    struct Inner {
        #[serde(rename = "Labels", default)]
        labels: Option<BTreeMap<String, String>>,
    }

    fn base() -> String {
        std::env::var("AXE_IMAGE_REGISTRY")
            .ok()
            .filter(|s| !s.is_empty())
            .unwrap_or_else(|| REGISTRY.to_string())
            .trim_end_matches('/')
            .to_string()
    }

    /// The image reference of `commit`'s build.
    pub fn reference(commit: &str) -> String {
        let host = REGISTRY.trim_start_matches("https://");
        format!("{host}/{NAME}:sha-{commit}")
    }

    /// `key="value"` from a `WWW-Authenticate` challenge.
    fn param(challenge: &str, key: &str) -> Option<String> {
        let at = challenge.find(&format!("{key}=\""))? + key.len() + 2;
        let rest = &challenge[at..];
        Some(rest[..rest.find('"')?].to_string())
    }

    struct Client {
        base: String,
        token: Option<String>,
    }

    impl Client {
        // ureq's own error, matched on its status by the callers.
        #[allow(clippy::result_large_err)]
        fn get(&self, url: &str, accept: Option<&str>) -> Result<ureq::Response, ureq::Error> {
            let mut r = agent(url, Duration::from_secs(300)).get(url);
            if let Some(a) = accept {
                r = r.set("Accept", a);
            }
            if let Some(t) = &self.token {
                r = r.set("Authorization", &format!("Bearer {t}"));
            }
            r.call()
        }

        /// The manifest of `tag`, signing in anonymously on a challenge.
        fn manifest(&mut self, tag: &str) -> Result<Manifest> {
            let url = format!("{}/v2/{NAME}/manifests/{tag}", self.base);
            let r = match self.get(&url, Some(ACCEPT)) {
                Err(ureq::Error::Status(401, r)) if self.token.is_none() => {
                    let challenge = r.header("www-authenticate").unwrap_or("").to_string();
                    self.token = Some(token(&challenge)?);
                    self.get(&url, Some(ACCEPT))
                }
                other => other,
            };
            match r {
                Ok(r) => r.into_json().with_context(|| format!("read {url}")),
                Err(ureq::Error::Status(404, _)) => bail!(
                    "no build {tag} in {}/{NAME} (only the newest 30 main commits are kept)",
                    REGISTRY.trim_start_matches("https://")
                ),
                Err(e) => Err(e).with_context(|| format!("GET {url}")),
            }
        }

        /// Blob `d`, checked against its digest.
        fn blob(&self, d: &Descriptor) -> Result<Vec<u8>> {
            let url = format!("{}/v2/{NAME}/blobs/{}", self.base, d.digest);
            let r = self.get(&url, None).with_context(|| format!("GET {url}"))?;
            let mut buf = Vec::new();
            r.into_reader()
                .take(MAX_DOWNLOAD + 1)
                .read_to_end(&mut buf)
                .with_context(|| format!("read {url}"))?;
            if buf.len() as u64 > MAX_DOWNLOAD {
                bail!("{} is larger than {MAX_DOWNLOAD} bytes", d.digest);
            }
            let have = format!("sha256:{}", sha256_hex(&buf));
            if have != d.digest {
                bail!(
                    "checksum mismatch for blob {}: got {have}; the binary was not replaced",
                    d.digest
                );
            }
            Ok(buf)
        }
    }

    /// An anonymous pull token for the `WWW-Authenticate` `challenge`.
    fn token(challenge: &str) -> Result<String> {
        let realm = param(challenge, "realm")
            .with_context(|| format!("registry challenge without a realm: {challenge:?}"))?;
        let mut url = format!("{realm}?scope=repository:{NAME}:pull");
        if let Some(s) = param(challenge, "service") {
            url.push_str(&format!("&service={s}"));
        }
        #[derive(Deserialize)]
        struct Token {
            token: Option<String>,
            access_token: Option<String>,
        }
        let t: Token = agent(&url, Duration::from_secs(30))
            .get(&url)
            .call()
            .with_context(|| format!("GET {realm}"))?
            .into_json()
            .with_context(|| format!("read {realm}"))?;
        t.token
            .or(t.access_token)
            .with_context(|| format!("{realm} gave no token"))
    }

    /// Creates `work` and unpacks the `axe` of `commit`'s image into it
    /// (`work/x/usr/local/bin/axe`), verified (module docs) and runnable
    /// here.
    pub(super) fn unpack(work: &Path, exe: &Path, commit: &str) -> Result<PathBuf> {
        if commit.is_empty() || !commit.chars().all(|c| c.is_ascii_hexdigit()) {
            bail!("sha-{commit} does not name a commit");
        }
        if platform() != "linux-x86_64" {
            bail!(
                "per-commit builds are linux-x86_64 only; this is {}",
                platform()
            );
        }
        create_work(work, exe)?;
        let tag = format!("sha-{commit}");
        let mut client = Client {
            base: base(),
            token: None,
        };
        let manifest = client.manifest(&tag)?;
        let config: Config = serde_json::from_slice(&client.blob(&manifest.config)?)
            .context("read the image config")?;
        let labels = config.config.labels.unwrap_or_default();
        let revision = labels.get(REVISION).map(String::as_str).unwrap_or("");
        if revision != commit {
            bail!(
                "{} is labelled revision {revision:?}, not {commit}",
                reference(commit)
            );
        }
        if (config.os.as_str(), config.architecture.as_str()) != ("linux", "amd64") {
            bail!(
                "{} is {}/{}, not linux/amd64",
                reference(commit),
                config.os,
                config.architecture
            );
        }
        for layer in manifest.layers.iter().rev() {
            if layer.size > MAX_DOWNLOAD {
                continue;
            }
            let bytes = client.blob(layer)?;
            if let Some(p) = extract(work, "layer.tar.gz", &bytes, BINARY)? {
                return Ok(p);
            }
        }
        bail!("{} has no {BINARY}", reference(commit))
    }

    #[cfg(test)]
    mod tests {
        use super::*;

        #[test]
        fn challenge_params() {
            let c = r#"Bearer realm="https://ghcr.io/token",service="ghcr.io",scope="repository:popodidi/axe:pull""#;
            assert_eq!(param(c, "realm").as_deref(), Some("https://ghcr.io/token"));
            assert_eq!(param(c, "service").as_deref(), Some("ghcr.io"));
            assert_eq!(param(c, "nope"), None);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn versions_compare_by_semver_precedence() {
        assert!(is_newer("v0.6.0", "0.5.0"));
        assert!(is_newer("v1.0.0", "0.99.99"));
        assert!(!is_newer("v0.5.0", "0.5.0"));
        assert!(!is_newer("v0.4.9", "0.5.0"));
        // Pre-releases sort before their release.
        assert!(is_newer("v0.6.0", "0.6.0-rc.1"));
        assert!(!is_newer("v0.6.0-rc.1", "0.6.0"));
        assert!(is_newer("v0.6.0-rc.1", "0.5.0"));
        assert!(is_newer("v0.6.0-rc.2", "0.6.0-rc.1"));
        assert!(is_newer("v0.6.0-rc.10", "0.6.0-rc.9"));
        assert!(is_newer("v0.6.0-rc.1", "0.6.0-beta.3"));
        assert!(is_newer("v0.6.0-rc.1.1", "0.6.0-rc.1"));
        assert!(is_newer("v0.6.0-alpha", "0.6.0-1"));
        // Build metadata is ignored; garbage never compares newer.
        assert!(!is_newer("v0.5.0+abc", "0.5.0"));
        assert!(!is_newer("nightly", "0.5.0"));
        assert!(!is_newer("v1.2", "0.5.0"));
        assert!(!is_newer("v1.0.0", "dev"));
    }

    #[test]
    fn app_bundled_binaries_are_desktop_managed() {
        for p in [
            "/Applications/Axe Desktop.app/Contents/Resources/bin/axe",
            "/Users/me/Applications/Axe Desktop.app/Contents/Resources/bin/axe",
            "/Volumes/Axe Desktop/Axe Desktop.app/Contents/Resources/axe",
            "/private/var/folders/x/AppTranslocation/1/d/Other.app/Contents/Resources/bin/axe",
        ] {
            assert!(desktop_managed(Path::new(p)), "{p}");
        }
        for p in [
            "/usr/local/bin/axe",
            "/home/me/.local/bin/axe",
            "/Users/me/.cargo/bin/axe",
            // Not a bundle's Resources: elsewhere in a bundle, or a lookalike.
            "/Applications/Axe Desktop.app/Contents/MacOS/axe",
            "/opt/my.app.d/Contents/Resources/bin/axe",
            "/opt/.app/Contents/Resources/axe",
            "/opt/Contents/Resources/bin/axe",
        ] {
            assert!(!desktop_managed(Path::new(p)), "{p}");
        }
    }

    #[test]
    fn assets_are_named_by_tag_and_platform() {
        assert_eq!(
            asset_name("v0.6.0", "macos-aarch64"),
            "axe-v0.6.0-macos-aarch64.tar.gz"
        );
        assert_eq!(
            asset_name("v0.6.0", "linux-x86_64"),
            "axe-v0.6.0-linux-x86_64.tar.gz"
        );
    }

    #[test]
    fn edge_assets_and_commit() {
        for (platform, name) in [
            ("linux-x86_64", "axe-edge-linux-x86_64.tar.gz"),
            ("macos-aarch64", "axe-edge-macos-aarch64.tar.gz"),
        ] {
            assert_eq!(asset_name(EDGE, platform), name);
        }
        let r = |c: Option<&str>| Release {
            tag_name: EDGE.into(),
            target_commitish: c.map(String::from),
            assets: vec![],
        };
        let sha = "9f7d44577c6bb7e47f01c098294fc2340d4512ea";
        assert_eq!(r(Some(sha)).commit(), Some(sha));
        // A branch name or nothing is no commit.
        assert_eq!(r(Some("main")).commit(), None);
        assert_eq!(r(None).commit(), None);
    }
}
