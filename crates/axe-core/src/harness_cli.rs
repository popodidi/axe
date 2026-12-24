//! The harness CLIs the node installs itself (task 2735): each harness row
//! pins its CLI's source and a compatible version line ([`Cli`]); the node
//! installs that line's verified version when a runtime's CLI is missing or
//! outside the line, into its own folder (`cli_dir`, first on every run's
//! `PATH`), and moves to the line's latest release only when someone runs
//! `axe runtimes upgrade`. A CLI already on the `PATH` within the line (a
//! hand install) is used as it is.
//!
//! Layout under the folder: `<harness>/<version>/` per installed version
//! (an npm prefix, or the release binary under `bin/`), and `bin/<bin>`, a
//! link to the current version's binary, swapped by rename. An install is
//! built in a `.partial` folder and renamed into place, as
//! [`crate::transcribe::install`] does, so a failed or cut-short install
//! leaves the previous state as it was.
use crate::telemetry::child::{Child, Start as _};
use crate::telemetry::names::Program;
use std::collections::{BTreeMap, HashMap};
use std::ffi::{OsStr, OsString};
use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant, SystemTime};

use anyhow::{bail, Context, Result};
use serde_json::{json, Value};

use crate::harness::Harness;

/// A harness CLI's pin: where it comes from, and the version axe was
/// verified with. Its line is that version's `MAJOR.MINOR`: a release of the
/// same line at or above it is compatible ([`Cli::accepts`]); a breaking
/// line is another harness row.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Cli {
    pub source: Source,
    pub min: &'static str,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Source {
    /// An npm package, installed with `npm install -g --prefix`.
    Npm(&'static str),
    /// A release manifest (`{platform}` in its URL: [`platform`]) naming
    /// the latest release's archive (`version`, `url`, `sha512`), and the
    /// archives of [`Cli::min`] (the manifest names only the latest). The
    /// archive is a tar.gz with the binary as `member`.
    Manifest {
        manifest: &'static str,
        member: &'static str,
        archives: &'static [Archive],
    },
}

/// A pinned release archive for one platform ([`platform`]).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Archive {
    pub platform: &'static str,
    pub url: &'static str,
    pub sha512: &'static str,
}

/// A stable release version, `MAJOR.MINOR.PATCH`.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash)]
pub struct Version(pub u64, pub u64, pub u64);

impl Version {
    /// `2.1.332` exactly (no `v`, no pre-release): an npm version or a
    /// manifest's.
    pub fn parse(s: &str) -> Option<Version> {
        let mut it = s.trim().split('.');
        let v = Version(num(it.next()?)?, num(it.next()?)?, num(it.next()?)?);
        it.next().is_none().then_some(v)
    }

    /// The first `x.y.z` word in a CLI's `--version` output
    /// (`2.1.332 (Claude Code)`, `codex-cli 0.173.0`, `v1.5.22`).
    pub fn find_in(text: &str) -> Option<Version> {
        text.split(|c: char| c.is_whitespace() || c == ',' || c == '(' || c == ')')
            .map(|w| w.trim_start_matches('v'))
            .find_map(Version::parse)
    }
}

fn num(s: &str) -> Option<u64> {
    (!s.is_empty() && s.bytes().all(|b| b.is_ascii_digit()))
        .then(|| s.parse().ok())
        .flatten()
}

impl std::fmt::Display for Version {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "{}.{}.{}", self.0, self.1, self.2)
    }
}

impl Cli {
    pub fn min(&self) -> Version {
        Version::parse(self.min).expect("a pinned version is x.y.z")
    }

    /// `2.1`.
    pub fn line(&self) -> String {
        let m = self.min();
        format!("{}.{}", m.0, m.1)
    }

    /// Whether `v` is in the line and at least the verified version.
    pub fn accepts(&self, v: Version) -> bool {
        let m = self.min();
        v.0 == m.0 && v.1 == m.1 && v >= m
    }

    /// `2.1.x (2.1.332 or later)`, for people.
    pub fn describe(&self) -> String {
        format!("{}.x ({} or later)", self.line(), self.min)
    }
}

/// This host's platform in release manifests: `linux_amd64`,
/// `linux_arm64`, `darwin_amd64`, `darwin_arm64`.
pub fn platform() -> Option<&'static str> {
    Some(match (std::env::consts::OS, std::env::consts::ARCH) {
        ("linux", "x86_64") => "linux_amd64",
        ("linux", "aarch64") => "linux_arm64",
        ("macos", "x86_64") => "darwin_amd64",
        ("macos", "aarch64") => "darwin_arm64",
        _ => return None,
    })
}

/// How one version is installed.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Plan {
    Npm {
        package: String,
        version: Version,
    },
    Archive {
        version: Version,
        url: String,
        sha512: String,
        member: String,
    },
}

impl Plan {
    pub fn version(&self) -> Version {
        match self {
            Plan::Npm { version, .. } | Plan::Archive { version, .. } => *version,
        }
    }
}

/// Fetches a URL into a file, at most `max` bytes.
pub type Get = Arc<dyn Fn(&str, &Path, u64) -> Result<()> + Send + Sync>;

/// The largest download accepted (a release archive is about 100 MB).
const MAX_ARCHIVE_BYTES: u64 = 1 << 30;
/// The largest manifest read.
const MAX_MANIFEST_BYTES: u64 = 1 << 20;
/// How long one npm command may take.
const NPM_TIMEOUT: Duration = Duration::from_secs(900);
/// How long a CLI's `--version` may take.
const VERSION_TIMEOUT: Duration = Duration::from_secs(20);

/// Streams `url` into `to` over HTTPS ([`Get`]).
pub fn http_get(url: &str, to: &Path, max: u64) -> Result<()> {
    let resp = crate::proxy::agent_builder(url)
        .timeout_connect(Duration::from_secs(30))
        .timeout_read(Duration::from_secs(60))
        .build()
        .get(url)
        .call()
        .with_context(|| format!("download {url}"))?;
    let mut reader = resp.into_reader().take(max + 1);
    let mut out = std::fs::File::create(to).with_context(|| format!("create {}", to.display()))?;
    let n = std::io::copy(&mut reader, &mut out).with_context(|| format!("download {url}"))?;
    if n > max {
        bail!("{url} is larger than {max} bytes");
    }
    out.sync_all()?;
    Ok(())
}

fn sha512_of(path: &Path) -> Result<String> {
    use sha2::{Digest, Sha512};
    let mut f = std::fs::File::open(path)?;
    let mut h = Sha512::new();
    let mut buf = vec![0u8; 1 << 16];
    loop {
        let n = f.read(&mut buf)?;
        if n == 0 {
            break;
        }
        h.update(&buf[..n]);
    }
    Ok(h.finalize().iter().map(|b| format!("{b:02x}")).collect())
}

/// The node's CLI folder ([`crate::config::Config::cli_dir`]) and how it
/// reaches npm and the network.
#[derive(Clone)]
pub struct Store {
    pub dir: PathBuf,
    /// The npm program (`npm`, found on the node's `PATH`).
    pub npm: OsString,
    pub get: Get,
}

impl Store {
    pub fn new(dir: PathBuf) -> Store {
        Store {
            dir,
            npm: "npm".into(),
            get: Arc::new(http_get),
        }
    }

    /// The folder that goes first on every run's `PATH`.
    pub fn bin_dir(&self) -> PathBuf {
        self.dir.join("bin")
    }

    fn link(&self, h: &Harness) -> PathBuf {
        self.bin_dir().join(h.bin)
    }

    fn version_dir(&self, h: &Harness, v: Version) -> PathBuf {
        self.dir.join(h.name).join(v.to_string())
    }

    /// The installed version `bin/<bin>` points at, if its binary exists.
    pub fn current(&self, h: &Harness) -> Option<Version> {
        let link = self.link(h);
        let target = std::fs::read_link(&link).ok()?;
        // `../<harness>/<version>/bin/<bin>`.
        let v = target
            .components()
            .nth(2)
            .and_then(|c| Version::parse(&c.as_os_str().to_string_lossy()))?;
        link.exists().then_some(v)
    }

    /// The install of the line's verified version.
    pub fn pinned(&self, h: &Harness) -> Result<Plan> {
        let cli = &h.cli;
        Ok(match cli.source {
            Source::Npm(p) => Plan::Npm {
                package: p.into(),
                version: cli.min(),
            },
            Source::Manifest {
                member, archives, ..
            } => {
                let p = platform().context("no release of it for this platform")?;
                let a = archives
                    .iter()
                    .find(|a| a.platform == p)
                    .with_context(|| format!("no pinned release of it for {p}"))?;
                Plan::Archive {
                    version: cli.min(),
                    url: a.url.into(),
                    sha512: a.sha512.into(),
                    member: member.into(),
                }
            }
        })
    }

    /// The line's latest release: npm's newest version in the line, or the
    /// manifest's release when it is in the line (else the pinned one).
    pub fn latest(&self, h: &Harness) -> Result<Plan> {
        let cli = &h.cli;
        match cli.source {
            Source::Npm(p) => {
                let out = self.npm(
                    &format!("list {p} versions"),
                    &["view", p, "versions", "--json"],
                )?;
                let list: Vec<String> = match serde_json::from_str::<Value>(&out)
                    .with_context(|| format!("npm view {p}: not JSON"))?
                {
                    Value::Array(a) => a
                        .into_iter()
                        .filter_map(|v| v.as_str().map(String::from))
                        .collect(),
                    Value::String(s) => vec![s],
                    _ => bail!("npm view {p}: no version list"),
                };
                let best = list
                    .iter()
                    .filter_map(|v| Version::parse(v))
                    .filter(|v| cli.accepts(*v))
                    .max()
                    .with_context(|| format!("npm lists no {p} release in {}", cli.describe()))?;
                Ok(Plan::Npm {
                    package: p.into(),
                    version: best,
                })
            }
            Source::Manifest {
                manifest, member, ..
            } => {
                let p = platform().context("no release of it for this platform")?;
                let url = manifest.replace("{platform}", p);
                std::fs::create_dir_all(&self.dir)?;
                let tmp = self.dir.join(format!(".{}.manifest", h.name));
                let r = (self.get)(&url, &tmp, MAX_MANIFEST_BYTES)
                    .and_then(|()| Ok(std::fs::read_to_string(&tmp)?));
                let _ = std::fs::remove_file(&tmp);
                let v: Value = serde_json::from_str(&r?)
                    .with_context(|| format!("{url}: not a release manifest"))?;
                let (Some(version), Some(u), Some(sha)) = (
                    v["version"].as_str().and_then(Version::parse),
                    v["url"].as_str(),
                    v["sha512"].as_str(),
                ) else {
                    bail!("{url}: no version, url and sha512");
                };
                match cli.accepts(version) {
                    true => Ok(Plan::Archive {
                        version,
                        url: u.into(),
                        sha512: sha.to_lowercase(),
                        member: member.into(),
                    }),
                    false => self.pinned(h),
                }
            }
        }
    }

    /// Runs npm with `args`; `what` names it in a failure (`install
    /// @openai/codex@0.173.0`).
    fn npm(&self, what: &str, args: &[&str]) -> Result<String> {
        let mut cmd = Command::new(&self.npm);
        cmd.args(args)
            .stdin(Stdio::null())
            .env("npm_config_update_notifier", "false")
            .env("npm_config_fund", "false")
            .env("npm_config_audit", "false");
        let (status, out, err) = run(cmd, NPM_TIMEOUT).map_err(|e| match e.kind() {
            std::io::ErrorKind::NotFound => anyhow::anyhow!(
                "npm is not on the node's PATH: install Node.js (with npm) on the node"
            ),
            _ => anyhow::Error::new(e).context("start npm"),
        })?;
        if !status {
            bail!("npm could not {what}: {}", npm_reason(&err, &out));
        }
        Ok(out)
    }

    /// Installs `plan` (unless that version is already here) and points
    /// `bin/<bin>` at it; then drops versions other than it and the one it
    /// replaces. One install at a time, across processes.
    pub fn install(&self, h: &Harness, plan: &Plan) -> Result<()> {
        let v = plan.version();
        std::fs::create_dir_all(self.bin_dir())
            .with_context(|| format!("create {}", self.bin_dir().display()))?;
        let lock = std::fs::File::create(self.dir.join(".lock"))?;
        fs2::FileExt::lock_exclusive(&lock)?;
        let dir = self.version_dir(h, v);
        let bin = dir.join("bin").join(h.bin);
        if !bin.exists() {
            let parent = dir.parent().expect("a version folder has a parent");
            std::fs::create_dir_all(parent)?;
            let tmp = parent.join(format!(".{v}.partial"));
            let _ = std::fs::remove_dir_all(&tmp);
            let _ = std::fs::remove_dir_all(&dir);
            let r = self.build(h, plan, &tmp).and_then(|()| {
                std::fs::rename(&tmp, &dir).with_context(|| format!("install {}", dir.display()))
            });
            if r.is_err() {
                let _ = std::fs::remove_dir_all(&tmp);
            }
            r?;
        }
        // It runs and says it is the version it should be.
        match version_of(&bin, h) {
            Some(got) if got == v => {}
            got => {
                let _ = std::fs::remove_dir_all(&dir);
                bail!(
                    "the installed {} reports {} instead of {v}",
                    h.bin,
                    got.map_or("no version".into(), |g| g.to_string())
                );
            }
        }
        let before = self.current(h);
        let link = self.link(h);
        let tmp = self.bin_dir().join(format!(".{}.link", h.bin));
        let _ = std::fs::remove_file(&tmp);
        let target = Path::new("..")
            .join(h.name)
            .join(v.to_string())
            .join("bin")
            .join(h.bin);
        std::os::unix::fs::symlink(&target, &tmp)?;
        std::fs::rename(&tmp, &link).with_context(|| format!("link {}", link.display()))?;
        // Keep the replaced version: a run may still be using it.
        if let Ok(entries) = std::fs::read_dir(self.dir.join(h.name)) {
            for e in entries.flatten() {
                let name = e.file_name().to_string_lossy().to_string();
                let keep = Version::parse(&name).is_none_or(|x| x == v || Some(x) == before);
                if !keep {
                    let _ = std::fs::remove_dir_all(e.path());
                }
            }
        }
        Ok(())
    }

    fn build(&self, h: &Harness, plan: &Plan, tmp: &Path) -> Result<()> {
        std::fs::create_dir_all(tmp)?;
        match plan {
            Plan::Npm { package, version } => {
                let prefix = tmp.to_string_lossy().to_string();
                self.npm(
                    &format!("install {package}@{version}"),
                    &[
                        "install",
                        "--global",
                        "--prefix",
                        &prefix,
                        "--no-fund",
                        "--no-audit",
                        "--loglevel=error",
                        &format!("{package}@{version}"),
                    ],
                )?;
                if !tmp.join("bin").join(h.bin).exists() {
                    bail!(
                        "npm installed {package}@{version} without a {} binary",
                        h.bin
                    );
                }
                Ok(())
            }
            Plan::Archive {
                url,
                sha512,
                member,
                ..
            } => {
                let archive = tmp.join(".archive");
                (self.get)(url, &archive, MAX_ARCHIVE_BYTES)?;
                let got = sha512_of(&archive)?;
                if got != *sha512 {
                    bail!("{url}: sha512 {got} does not match the pinned {sha512}");
                }
                let bin = tmp.join("bin");
                std::fs::create_dir_all(&bin)?;
                let f = std::fs::File::open(&archive)?;
                let mut tar =
                    tar::Archive::new(flate2::read::GzDecoder::new(std::io::BufReader::new(f)));
                let mut found = false;
                for entry in tar.entries().with_context(|| format!("unpack {url}"))? {
                    let mut entry = entry?;
                    let path = entry.path()?.into_owned();
                    if path
                        .components()
                        .map(|c| c.as_os_str())
                        .collect::<PathBuf>()
                        != Path::new(member)
                    {
                        continue;
                    }
                    let to = bin.join(h.bin);
                    let mut out = std::fs::File::create(&to)?;
                    std::io::copy(&mut entry, &mut out)?;
                    use std::os::unix::fs::PermissionsExt as _;
                    std::fs::set_permissions(&to, std::fs::Permissions::from_mode(0o755))?;
                    found = true;
                }
                let _ = std::fs::remove_file(&archive);
                if !found {
                    bail!("{url} has no {member}");
                }
                Ok(())
            }
        }
    }
}

/// Runs `cmd` to its end or `timeout`: (success, stdout, stderr).
/// Spawns `cmd`, retrying for up to a second while its program is still
/// open for writing somewhere (ETXTBSY): an install finishing the file, or
/// a process forked while it was written and not yet exec'd.
pub fn spawn(cmd: &mut Command, program: Program) -> std::io::Result<Child> {
    const ETXTBSY: i32 = 26;
    let mut tries = 0;
    loop {
        match cmd.spawn_as(program) {
            Err(e) if e.raw_os_error() == Some(ETXTBSY) && tries < 40 => {
                tries += 1;
                std::thread::sleep(Duration::from_millis(25));
            }
            r => return r,
        }
    }
}

fn run(mut cmd: Command, timeout: Duration) -> std::io::Result<(bool, String, String)> {
    let mut child = spawn(
        cmd.stdout(Stdio::piped()).stderr(Stdio::piped()),
        Program::Harness,
    )?;
    let mut readers = vec![];
    for pipe in [
        child
            .stdout
            .take()
            .map(|p| Box::new(p) as Box<dyn Read + Send>),
        child
            .stderr
            .take()
            .map(|p| Box::new(p) as Box<dyn Read + Send>),
    ] {
        readers.push(std::thread::spawn(move || {
            let mut s = String::new();
            if let Some(mut p) = pipe {
                let mut b = vec![];
                let _ = p.read_to_end(&mut b);
                s = String::from_utf8_lossy(&b).into_owned();
            }
            s
        }));
    }
    let started = Instant::now();
    let status = loop {
        if let Some(s) = child.try_wait()? {
            break s.success();
        }
        if started.elapsed() > timeout {
            let _ = child.kill();
            let _ = child.wait();
            break false;
        }
        std::thread::sleep(Duration::from_millis(50));
    };
    let mut out = readers.into_iter().map(|r| r.join().unwrap_or_default());
    Ok((
        status,
        out.next().unwrap_or_default(),
        out.next().unwrap_or_default(),
    ))
}

/// Why npm failed, on one line: its error code and the first message
/// (`code ECONNREFUSED | FetchError: request to ... failed, reason: ...`),
/// without stack frames, fields and log pointers.
fn npm_reason(err: &str, out: &str) -> String {
    let text = if err.trim().is_empty() { out } else { err };
    let noise = [
        "at ",
        "syscall ",
        "errno ",
        "path ",
        "dest ",
        "A complete log",
        "If you are behind",
        "{",
        "}",
        "Log files were not written",
    ];
    let lines: Vec<&str> = text
        .lines()
        .map(|l| {
            l.trim_start_matches("npm error")
                .trim_start_matches("npm ERR!")
                .trim()
        })
        .filter(|l| !l.is_empty() && !l.ends_with(',') && !noise.iter().any(|n| l.starts_with(n)))
        .take(2)
        .collect();
    let s = match lines.is_empty() {
        true => "no output".to_string(),
        false => lines.join(" | "),
    };
    s.chars().take(400).collect()
}

/// What the CLI at `path` says its version is (`--version`, with the
/// harness's [`Harness::cli_env`]).
pub fn version_of(path: &Path, h: &Harness) -> Option<Version> {
    let mut cmd = Command::new(path);
    cmd.arg("--version").stdin(Stdio::null());
    for (k, v) in h.cli_env {
        cmd.env(k, v);
    }
    let (_, out, err) = run(cmd, VERSION_TIMEOUT).ok()?;
    Version::find_in(&out).or_else(|| Version::find_in(&err))
}

/// Every executable `program` in `path`'s folders, in order.
fn on_path_all(program: &str, path: &OsStr) -> Vec<PathBuf> {
    use std::os::unix::fs::PermissionsExt as _;
    std::env::split_paths(path)
        .map(|d| d.join(program))
        .filter(|p| {
            std::fs::metadata(p).is_ok_and(|m| m.is_file() && m.permissions().mode() & 0o111 != 0)
        })
        .collect()
}

/// A harness CLI's state on the node.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Status {
    /// Runs use the CLI at `path`: the node's own install, or a hand
    /// install in the line (`version` `None`: it printed no version, as a
    /// test stub or a wrapper may; it is used as it is).
    Ready {
        path: PathBuf,
        version: Option<Version>,
        managed: bool,
    },
    Installing {
        version: Option<Version>,
    },
    /// Not usable: missing, outside the line, or its install failed.
    Missing {
        reason: String,
    },
}

/// The last install or upgrade of a harness's CLI, for its report.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Outcome {
    /// `install` or `upgrade`.
    pub op: &'static str,
    pub from: Option<Version>,
    pub to: Option<Version>,
    pub error: Option<String>,
    /// Unix seconds.
    pub at: i64,
    /// The runtime it was for (its card), when one asked.
    pub by: Option<String>,
}

#[derive(Debug, Clone)]
enum Job {
    Running {
        op: &'static str,
        version: Option<Version>,
    },
    Done(Outcome),
}

/// A `--version` answer and the file it came from (modified, size).
type Seen = (SystemTime, u64, Option<Version>);

/// The node's CLI installs: their state, shared with the install threads.
pub struct Clis {
    pub store: Store,
    /// The `PATH` CLIs are looked up in; `None`: the process's.
    path: Option<OsString>,
    jobs: Mutex<BTreeMap<&'static str, Job>>,
    /// Outcomes not yet turned into cards.
    finished: Mutex<Vec<(&'static str, Outcome)>>,
    /// `--version` answers by path, keyed by its modification time and size.
    versions: Mutex<HashMap<PathBuf, Seen>>,
}

fn now() -> i64 {
    SystemTime::now()
        .duration_since(SystemTime::UNIX_EPOCH)
        .map_or(0, |d| d.as_secs() as i64)
}

impl Clis {
    pub fn new(store: Store) -> Arc<Clis> {
        Arc::new(Clis {
            store,
            path: None,
            jobs: Mutex::new(BTreeMap::new()),
            finished: Mutex::new(Vec::new()),
            versions: Mutex::new(HashMap::new()),
        })
    }

    /// Looks CLIs up in `path` instead of the process's `PATH` (tests).
    pub fn with_path(store: Store, path: impl Into<OsString>) -> Arc<Clis> {
        let mut c = Arc::into_inner(Clis::new(store)).expect("new");
        c.path = Some(path.into());
        Arc::new(c)
    }

    fn cached_version(&self, path: &Path, h: &Harness) -> Option<Version> {
        let meta = std::fs::metadata(path).ok()?;
        let key = (meta.modified().ok()?, meta.len());
        if let Some((m, l, v)) = self.versions.lock().unwrap().get(path) {
            if (*m, *l) == key {
                return *v;
            }
        }
        let v = version_of(path, h);
        self.versions
            .lock()
            .unwrap()
            .insert(path.to_path_buf(), (key.0, key.1, v));
        v
    }

    /// The CLI runs of `h` start: the first `h.bin` on the `PATH` (the
    /// node's own folder is first on it), used when it is in the line.
    pub fn status(&self, h: &'static Harness) -> Status {
        if let Some(Job::Running { version, .. }) = self.jobs.lock().unwrap().get(h.name) {
            return Status::Installing { version: *version };
        }
        let failed = match self.jobs.lock().unwrap().get(h.name) {
            Some(Job::Done(o)) => o.error.clone().filter(|_| o.op == "install"),
            _ => None,
        };
        let missing = |reason: String| Status::Missing {
            reason: failed.clone().unwrap_or(reason),
        };
        let cli = &h.cli;
        let link = self.store.link(h);
        if link.exists() {
            return match self.store.current(h) {
                Some(v) if cli.accepts(v) => Status::Ready {
                    path: link,
                    version: Some(v),
                    managed: true,
                },
                v => missing(format!(
                    "the node's {} {} is outside axe's line {}",
                    h.bin,
                    v.map_or("?".into(), |v| v.to_string()),
                    cli.describe()
                )),
            };
        }
        let env = std::env::var_os("PATH").unwrap_or_default();
        let path = self.path.as_deref().unwrap_or(&env);
        let Some(first) = on_path_all(h.bin, path).into_iter().next() else {
            return missing(format!("{} is not installed on the node", h.bin));
        };
        match self.cached_version(&first, h) {
            Some(v) if !cli.accepts(v) => missing(format!(
                "{} {v} at {} is outside axe's line {}",
                h.bin,
                first.display(),
                cli.describe()
            )),
            version => Status::Ready {
                path: first,
                version,
                managed: false,
            },
        }
    }

    /// Whether `h` has an install that failed (and no later success):
    /// the node does not retry it by itself.
    fn failed(&self, h: &Harness) -> bool {
        matches!(self.jobs.lock().unwrap().get(h.name),
            Some(Job::Done(o)) if o.error.is_some() && o.op == "install")
    }

    /// Installs the pinned version of every harness in `need` whose CLI is
    /// missing or outside its line, unless an install of it is running or
    /// already failed (an Install or the next node start tries again).
    pub fn ensure(self: &Arc<Self>, need: impl IntoIterator<Item = &'static Harness>) {
        for h in need {
            if matches!(self.status(h), Status::Missing { .. }) && !self.failed(h) {
                let _ = self.start(h, "install", None);
            }
        }
    }

    /// Starts installing `h`'s pinned version (`op` `install`) or its line's
    /// latest release (`upgrade`) in the background; `by`: the runtime whose
    /// card reports it. Refused while one runs.
    pub fn start(
        self: &Arc<Self>,
        h: &'static Harness,
        op: &'static str,
        by: Option<String>,
    ) -> Result<Status> {
        let before = self.status(h);
        let from = match &before {
            Status::Ready { version, .. } => *version,
            Status::Installing { .. } => bail!("{} is being installed already", h.display),
            Status::Missing { .. } => None,
        };
        let pinned = (op == "install")
            .then(|| self.store.pinned(h).ok())
            .flatten();
        self.jobs.lock().unwrap().insert(
            h.name,
            Job::Running {
                op,
                version: pinned.as_ref().map(Plan::version),
            },
        );
        let me = Arc::clone(self);
        std::thread::spawn(move || {
            let r = (|| -> Result<Option<Version>> {
                let plan = match op {
                    "upgrade" => me.store.latest(h)?,
                    _ => me.store.pinned(h)?,
                };
                let v = plan.version();
                // An upgrade to what runs already, or an install of what is
                // there already: nothing to do.
                let managed = me.store.current(h);
                if op == "upgrade" && from.is_some_and(|f| f >= v) {
                    return Ok(from);
                }
                if op == "install" && managed == Some(v) {
                    return Ok(Some(v));
                }
                me.store.install(h, &plan)?;
                Ok(Some(v))
            })();
            let outcome = Outcome {
                op,
                from,
                to: r.as_ref().ok().copied().flatten(),
                error: r.err().map(|e| format!("{e:#}")),
                at: now(),
                by,
            };
            match &outcome.error {
                Some(e) => crate::warn!("axe node: {} {op} failed: {e}", h.name),
                None => crate::info!(
                    "axe node: {} {op}: {} -> {}",
                    h.name,
                    outcome.from.map_or("none".into(), |v| v.to_string()),
                    outcome.to.map_or("none".into(), |v| v.to_string())
                ),
            }
            // Its version may have changed under the same path.
            me.versions.lock().unwrap().clear();
            me.jobs
                .lock()
                .unwrap()
                .insert(h.name, Job::Done(outcome.clone()));
            me.finished.lock().unwrap().push((h.name, outcome));
        });
        Ok(self.status(h))
    }

    /// Installs and upgrades finished since the last call.
    pub fn take_finished(&self) -> Vec<(&'static str, Outcome)> {
        std::mem::take(&mut *self.finished.lock().unwrap())
    }

    /// The harnesses with an install or upgrade that is running or done
    /// since the node started.
    pub fn with_jobs(&self) -> Vec<&'static Harness> {
        self.jobs
            .lock()
            .unwrap()
            .keys()
            .filter_map(|h| crate::harness::get(h))
            .collect()
    }

    /// `h`'s CLI for the node report: state, version, the line, and the
    /// last install or upgrade.
    pub fn report(&self, h: &'static Harness) -> Value {
        let mut v = match self.status(h) {
            Status::Ready {
                path,
                version,
                managed,
            } => json!({"state": "ready", "version": version.map(|v| v.to_string()),
                        "managed": managed, "path": path.display().to_string()}),
            Status::Installing { version } => {
                let op = match self.jobs.lock().unwrap().get(h.name) {
                    Some(Job::Running { op, .. }) => *op,
                    _ => "install",
                };
                json!({"state": "installing", "op": op, "version": version.map(|v| v.to_string())})
            }
            Status::Missing { reason } => json!({"state": "missing", "reason": reason}),
        };
        v["line"] = json!(h.cli.describe());
        v["pinned"] = json!(h.cli.min);
        if let Some(Job::Done(o)) = self.jobs.lock().unwrap().get(h.name) {
            v["last"] = json!({"op": o.op, "from": o.from.map(|v| v.to_string()),
                "to": o.to.map(|v| v.to_string()), "error": o.error, "at": o.at});
        }
        v
    }
}

/// The text of a finished install or upgrade, for people:
/// `claude-code: 2.1.332 -> 2.1.337`.
pub fn outcome_line(harness: &str, o: &Value) -> String {
    let s = |k: &str| o[k].as_str().map(String::from);
    match (s("error"), s("from"), s("to")) {
        (Some(e), _, _) => format!(
            "{harness}: {} failed: {e}",
            o["op"].as_str().unwrap_or("install")
        ),
        (None, Some(f), Some(t)) if f == t => {
            format!("{harness}: {t}, already the latest in its line")
        }
        (None, f, t) => format!(
            "{harness}: {} -> {}",
            f.unwrap_or_else(|| "not installed".into()),
            t.unwrap_or_else(|| "?".into())
        ),
    }
}

/// Puts `dir` first on this process's `PATH` (the node, at start, before
/// any thread): every run, login and probe it starts finds the node's own
/// CLIs first.
pub fn put_first_on_path(dir: &Path) {
    let old = std::env::var_os("PATH").unwrap_or_default();
    let mut parts = vec![dir.to_path_buf()];
    parts.extend(std::env::split_paths(&old).filter(|p| p != dir));
    if let Ok(p) = std::env::join_paths(parts) {
        std::env::set_var("PATH", p);
    }
}

/// Writes an executable script (tests).
#[doc(hidden)]
pub fn write_script(path: &Path, body: &str) {
    use std::os::unix::fs::PermissionsExt as _;
    std::fs::create_dir_all(path.parent().unwrap()).unwrap();
    let mut f = std::fs::File::create(path).unwrap();
    f.write_all(body.as_bytes()).unwrap();
    std::fs::set_permissions(path, std::fs::Permissions::from_mode(0o755)).unwrap();
}

#[cfg(test)]
mod tests {
    use super::*;

    /// A CLI still open for writing (ETXTBSY: an install finishing it, or a
    /// process forked while it was written) is probed once it is closed,
    /// not reported as printing no version.
    #[test]
    fn probes_a_cli_that_is_briefly_busy() {
        let tmp = tempfile::tempdir().unwrap();
        let h = crate::harness::get("claude-code").unwrap();
        let bin = tmp.path().join("claude");
        write_script(&bin, "#!/bin/sh\necho '2.1.335 (Claude Code)'\n");
        let writer = std::fs::OpenOptions::new().append(true).open(&bin).unwrap();
        let probe = std::thread::spawn({
            let bin = bin.clone();
            move || version_of(&bin, h)
        });
        std::thread::sleep(Duration::from_millis(100));
        drop(writer);
        assert_eq!(probe.join().unwrap(), Some(Version(2, 1, 335)));
    }

    #[test]
    fn versions_parse_and_lines_accept_patches_at_or_above_the_pin() {
        assert_eq!(Version::parse("2.1.332"), Some(Version(2, 1, 332)));
        assert_eq!(Version::parse("0.176.0-alpha.15"), None);
        assert_eq!(Version::parse("2.1"), None);
        assert_eq!(
            Version::find_in("2.1.332 (Claude Code)"),
            Some(Version(2, 1, 332))
        );
        assert_eq!(
            Version::find_in("codex-cli 0.173.0"),
            Some(Version(0, 173, 0))
        );
        assert_eq!(Version::find_in("v1.5.22\n"), Some(Version(1, 5, 22)));
        assert_eq!(Version::find_in("usage: stub"), None);
        let cli = Cli {
            source: Source::Npm("x"),
            min: "2.1.332",
        };
        assert_eq!(cli.line(), "2.1");
        assert_eq!(cli.describe(), "2.1.x (2.1.332 or later)");
        assert!(cli.accepts(Version(2, 1, 332)));
        assert!(cli.accepts(Version(2, 1, 400)));
        assert!(!cli.accepts(Version(2, 1, 331)));
        assert!(!cli.accepts(Version(2, 2, 0)));
        assert!(!cli.accepts(Version(3, 1, 400)));
    }

    /// npm's failure reasons, without its noise (npm 11 output).
    #[test]
    fn npm_failures_read_as_their_code_and_message() {
        let refused = "npm error code ECONNREFUSED\nnpm error syscall connect\nnpm error errno ECONNREFUSED\nnpm error FetchError: request to http://127.0.0.1:9/@anthropic-ai%2fclaude-code failed, reason: connect ECONNREFUSED 127.0.0.1:9\nnpm error     at ClientRequest.<anonymous> (x.js:1:1)\nnpm error  {\nnpm error   code: 'ECONNREFUSED',\nnpm error }\nnpm error\nnpm error If you are behind a proxy, please make sure\nnpm error A complete log of this run can be found in: /x.log\n";
        assert_eq!(
            npm_reason(refused, ""),
            "code ECONNREFUSED | FetchError: request to http://127.0.0.1:9/@anthropic-ai%2fclaude-code failed, reason: connect ECONNREFUSED 127.0.0.1:9"
        );
        let missing = "npm error code ETARGET\nnpm error notarget No matching version found for @openai/codex@9.9.9.\nnpm error A complete log of this run can be found in: /x.log\n";
        assert_eq!(
            npm_reason(missing, ""),
            "code ETARGET | notarget No matching version found for @openai/codex@9.9.9."
        );
    }

    /// A fake npm: `view` lists versions; `install` writes a `bin/<bin>`
    /// that prints the requested version, or fails for `fail`.
    fn fake_npm(dir: &Path, versions: &str) -> PathBuf {
        let npm = dir.join("fake-npm");
        write_script(
            &npm,
            &format!(
                r#"#!/bin/sh
echo "$@" >> "{log}"
case "$1" in
view) echo '{versions}' ;;
install)
  prefix="$4"; spec="$8"; ver="${{spec##*@}}"
  [ "$ver" = "9.9.9" ] && {{ echo "npm error 404 not found" >&2; exit 1; }}
  mkdir -p "$prefix/bin"
  printf '#!/bin/sh\necho "%s (Fake)"\n' "$ver" > "$prefix/bin/claude"
  chmod 755 "$prefix/bin/claude" ;;
esac
"#,
                log = dir.join("npm.log").display()
            ),
        );
        npm
    }

    fn wait(c: &Clis, h: &'static Harness) -> Outcome {
        let started = Instant::now();
        loop {
            if let Some((_, o)) = c.take_finished().into_iter().find(|(n, _)| *n == h.name) {
                return o;
            }
            assert!(started.elapsed() < Duration::from_secs(20), "no outcome");
            std::thread::sleep(Duration::from_millis(20));
        }
    }

    /// The pinned version when missing, a hand install in the line used as
    /// it is, one outside it replaced; an upgrade to the line's latest and
    /// no further; a failed install leaves it missing with the reason.
    #[test]
    fn installs_the_pin_adopts_the_line_and_upgrades_within_it() {
        let tmp = tempfile::tempdir().unwrap();
        let h = crate::harness::get("claude-code").unwrap();
        let npm = fake_npm(
            tmp.path(),
            r#"["2.0.9","2.1.331","2.1.332","2.1.340","2.2.0","3.0.0-beta.1"]"#,
        );
        let mut store = Store::new(tmp.path().join("clis"));
        store.npm = npm.into();
        let hand = tmp.path().join("hand");
        std::fs::create_dir_all(&hand).unwrap();
        let path = std::env::join_paths([store.bin_dir(), hand.clone()]).unwrap();
        let c = Clis::with_path(store.clone(), &path);
        assert!(
            matches!(c.status(h), Status::Missing { reason } if reason == "claude is not installed on the node")
        );
        // A hand install in the line: used, nothing installed.
        write_script(
            &hand.join("claude"),
            "#!/bin/sh\necho '2.1.335 (Claude Code)'\n",
        );
        assert!(matches!(
            c.status(h),
            Status::Ready {
                managed: false,
                version: Some(Version(2, 1, 335)),
                ..
            }
        ));
        c.ensure([h]);
        assert!(c.take_finished().is_empty());
        // Outside the line: the pinned version is installed in front of it.
        let c = Clis::with_path(store.clone(), &path);
        write_script(
            &hand.join("claude"),
            "#!/bin/sh\necho '2.0.9 (Claude Code)'\n",
        );
        match c.status(h) {
            Status::Missing { reason } => assert!(
                reason.contains("2.0.9") && reason.contains("outside axe's line 2.1.x"),
                "{reason}"
            ),
            s => panic!("{s:?}"),
        }
        c.ensure([h]);
        let o = wait(&c, h);
        assert_eq!(
            (o.op, o.from, o.to, o.error),
            ("install", None, Some(Version(2, 1, 332)), None)
        );
        assert!(matches!(
            c.status(h),
            Status::Ready {
                managed: true,
                version: Some(Version(2, 1, 332)),
                ..
            }
        ));
        let link = std::fs::read_link(store.bin_dir().join("claude")).unwrap();
        assert_eq!(link, Path::new("../claude-code/2.1.332/bin/claude"));
        // Nothing moves by itself.
        c.ensure([h]);
        assert!(c.take_finished().is_empty());
        // The upgrade: the line's latest, not 2.2.0 or a pre-release.
        c.start(h, "upgrade", Some("claude-1".into())).unwrap();
        let o = wait(&c, h);
        assert_eq!(
            (o.from, o.to),
            (Some(Version(2, 1, 332)), Some(Version(2, 1, 340)))
        );
        assert_eq!(o.by.as_deref(), Some("claude-1"));
        let r = c.report(h);
        assert_eq!(r["version"], "2.1.340");
        assert_eq!(
            outcome_line("claude-code", &r["last"]),
            "claude-code: 2.1.332 -> 2.1.340"
        );
        // Again: already the latest.
        c.start(h, "upgrade", None).unwrap();
        wait(&c, h);
        assert_eq!(
            outcome_line("claude-code", &c.report(h)["last"]),
            "claude-code: 2.1.340, already the latest in its line"
        );
        // The replaced version stays; older ones go.
        let mut kept: Vec<String> = std::fs::read_dir(tmp.path().join("clis/claude-code"))
            .unwrap()
            .map(|e| e.unwrap().file_name().to_string_lossy().into())
            .collect();
        kept.sort();
        assert_eq!(kept, ["2.1.332", "2.1.340"]);
    }

    #[test]
    fn a_failed_install_stays_missing_with_its_reason_and_is_not_retried() {
        let tmp = tempfile::tempdir().unwrap();
        let h = crate::harness::get("claude-code").unwrap();
        let mut store = Store::new(tmp.path().join("clis"));
        store.npm = tmp.path().join("no-npm").into();
        let c = Clis::with_path(store, tmp.path().join("empty"));
        c.ensure([h]);
        let o = wait(&c, h);
        assert_eq!(
            o.error.as_deref(),
            Some("npm is not on the node's PATH: install Node.js (with npm) on the node")
        );
        match c.status(h) {
            Status::Missing { reason } => assert!(reason.starts_with("npm is not on"), "{reason}"),
            s => panic!("{s:?}"),
        }
        assert!(!tmp.path().join("clis/claude-code/2.1.332").exists());
        c.ensure([h]);
        assert!(c.take_finished().is_empty(), "not retried by itself");
    }

    /// A manifest release: the pinned archive for a fresh install (its
    /// sha512 checked), the manifest's release for an upgrade when it is
    /// in the line, else nothing newer.
    #[test]
    fn manifest_releases_install_from_the_pinned_archive_and_upgrade_from_the_manifest() {
        let Some(p) = platform() else { return };
        let tmp = tempfile::tempdir().unwrap();
        let h = crate::harness::get("antigravity").unwrap();
        let archive = |version: &str| -> (Vec<u8>, String) {
            let body = format!("#!/bin/sh\necho {version}\n");
            let mut b = tar::Builder::new(flate2::write::GzEncoder::new(
                Vec::new(),
                flate2::Compression::fast(),
            ));
            let mut hdr = tar::Header::new_gnu();
            hdr.set_size(body.len() as u64);
            hdr.set_mode(0o755);
            hdr.set_cksum();
            b.append_data(&mut hdr, "antigravity", body.as_bytes())
                .unwrap();
            let bytes = b.into_inner().unwrap().finish().unwrap();
            let f = tmp.path().join("a");
            std::fs::write(&f, &bytes).unwrap();
            let sha = sha512_of(&f).unwrap();
            (bytes, sha)
        };
        let Source::Manifest { archives, .. } = h.cli.source else {
            panic!()
        };
        let pinned = archives.iter().find(|a| a.platform == p).unwrap();
        let (old, _) = archive(h.cli.min);
        let (new, new_sha) = archive("1.5.30");
        let files: Arc<Mutex<HashMap<String, Vec<u8>>>> = Arc::new(Mutex::new(HashMap::new()));
        files.lock().unwrap().insert(pinned.url.into(), old);
        files
            .lock()
            .unwrap()
            .insert("https://example.test/agy-1.5.30.tgz".into(), new);
        let f2 = Arc::clone(&files);
        let mut store = Store::new(tmp.path().join("clis"));
        store.get = Arc::new(move |url: &str, to: &Path, _| {
            let b = f2
                .lock()
                .unwrap()
                .get(url)
                .cloned()
                .with_context(|| format!("download {url}: 404"))?;
            std::fs::write(to, b)?;
            Ok(())
        });
        let c = Clis::with_path(store.clone(), tmp.path().join("empty"));
        c.start(h, "install", None).unwrap();
        // The fake archive is not the pinned one: its sha512 differs.
        let o = wait(&c, h);
        assert!(
            o.error
                .as_deref()
                .unwrap()
                .contains("does not match the pinned"),
            "{o:?}"
        );
        assert!(matches!(c.status(h), Status::Missing { .. }));
        // An installed pin (as if the real archive came), then upgrades.
        let plan = Plan::Archive {
            version: h.cli.min(),
            url: pinned.url.into(),
            sha512: {
                let f = tmp.path().join("b");
                std::fs::write(&f, files.lock().unwrap()[pinned.url].clone()).unwrap();
                sha512_of(&f).unwrap()
            },
            member: "antigravity".into(),
        };
        store.install(h, &plan).unwrap();
        let c = Clis::with_path(store, tmp.path().join("empty"));
        assert!(matches!(c.status(h), Status::Ready { managed: true, .. }));
        let manifest = |v: &str, sha: &str| {
            json!({"version": v, "url": "https://example.test/agy-1.5.30.tgz", "sha512": sha})
                .to_string()
                .into_bytes()
        };
        let murl = |p: &str| {
            format!("https://antigravity-cli-auto-updater-974169037036.us-central1.run.app/manifests/{p}.json")
        };
        files
            .lock()
            .unwrap()
            .insert(murl(p), manifest("1.6.0", &new_sha));
        c.start(h, "upgrade", None).unwrap();
        let o = wait(&c, h);
        assert_eq!(
            (o.from, o.to, o.error),
            (Some(h.cli.min()), Some(h.cli.min()), None),
            "1.6 is another line"
        );
        files
            .lock()
            .unwrap()
            .insert(murl(p), manifest("1.5.30", &new_sha));
        c.start(h, "upgrade", None).unwrap();
        let o = wait(&c, h);
        assert_eq!((o.to, o.error), (Some(Version(1, 5, 30)), None));
    }
}
