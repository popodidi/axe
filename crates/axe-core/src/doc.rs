//! Doc store: versioned text documents kept by `axe server`, with git as the
//! format. axe reads and writes it itself (`doc_repo.rs`); only packing it
//! runs the `git` program, where there is one ([`Store::maintain`]).
//!
//! A doc is a UTF-8 text file at a slash-separated path (`notes/plan.md`). A
//! folder of docs is addressed by its path too (`skills/review`), so a skill
//! is a folder holding `SKILL.md` plus its files. Every write is one commit in
//! a bare repository (`[docs] dir`, default `docs.git` next to the database);
//! a doc's version is the id of the last commit that changed it, and its
//! history is `git log` of its path.
//!
//! Docs attach to scopes: `global`, `label:<name>`, `owner:<name>` (a bot or a
//! person) or `repo:<name>`. Attachments live in the same repository (one
//! file per scope listing the attached paths), so they are versioned too.
//!
//! Tree layout: `docs/<path>` holds the documents and `attach/global`,
//! `attach/<kind>/<name>` the attachment lists.
//!
//! Concurrent writes: the server applies writes one at a time (a lock), and
//! each commit moves the branch with a compare-and-swap on its previous
//! commit, so no write is ever lost. A write may name the version it edits
//! (`base`); when the doc changed since, the write is rejected with
//! [`Conflict`] (HTTP 409) instead of overwriting the other change. A write
//! without `base` replaces whatever is there.

use crate::telemetry::child::Start as _;
use crate::telemetry::names::Program;
use std::collections::{BTreeMap, BTreeSet, HashMap};
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use anyhow::{bail, Context, Result};
use serde::{Deserialize, Serialize};

use crate::config::{self, Docs};
use crate::doc_repo::{self, Files, Node, Repo};

/// Largest doc, in bytes.
pub const MAX_DOC_BYTES: usize = 1024 * 1024;
/// Most files one folder write may hold.
pub const MAX_FOLDER_FILES: usize = 500;
/// The files that make an attached folder part of a run itself: a skill,
/// written whole into its folder, or a bundle's prompt (`context.rs` in the
/// node crate).
pub const LOADED: [&str; 2] = ["SKILL.md", "prompt.md"];
const BRANCH: &str = "refs/heads/main";

/// A write that names a `base` version the doc no longer has.
#[derive(Debug)]
pub struct Conflict {
    pub path: String,
    pub base: String,
    /// The doc's current version; `None` when it does not exist.
    pub current: Option<String>,
}

impl std::fmt::Display for Conflict {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        let base = if self.base.is_empty() {
            "none (create only)"
        } else {
            &self.base
        };
        match &self.current {
            Some(c) => write!(
                f,
                "conflict: {} is at version {c}, not {base}; get it, merge, and put again",
                self.path
            ),
            None => write!(f, "conflict: {} does not exist (base {base})", self.path),
        }
    }
}

impl std::error::Error for Conflict {}

/// A path, scope or version the store refuses (HTTP 400).
#[derive(Debug)]
pub struct Invalid(pub String);

impl std::fmt::Display for Invalid {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(&self.0)
    }
}

impl std::error::Error for Invalid {}

/// A removal the store refuses because scopes still attach the path, or a
/// doc or folder inside it (HTTP 409). `inside` names attached folders that
/// hold the path: removing it would change them, and `--detach` does not
/// detach a folder it does not remove.
#[derive(Debug)]
pub struct StillAttached {
    pub path: String,
    /// Attachments at or under the path.
    pub attached: Vec<Attachment>,
    /// Attached folders that hold the path.
    pub inside: Vec<Attachment>,
}

impl std::fmt::Display for StillAttached {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        let list = |v: &[Attachment]| {
            v.iter()
                .map(|a| format!("{} ({})", a.path, a.scope))
                .collect::<Vec<_>>()
                .join(", ")
        };
        if !self.inside.is_empty() {
            return write!(
                f,
                "{} is inside attached folder {}; detach that folder first",
                self.path,
                list(&self.inside)
            );
        }
        write!(
            f,
            "{} is still attached: {}; detach it, or remove with --detach",
            self.path,
            list(&self.attached)
        )
    }
}

impl std::error::Error for StillAttached {}

/// A removal: the tombstone version and the attachments it dropped.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct Removed {
    pub path: String,
    /// The removal's version (a commit with the path deleted; `log` lists it).
    pub version: String,
    /// The doc's version before the removal.
    pub previous: String,
    /// Files the removal deleted (paths in the store).
    pub files: Vec<String>,
    /// Attachments the removal dropped (`detach`).
    pub detached: Vec<Attachment>,
}

fn invalid<T>(msg: impl Into<String>) -> Result<T> {
    Err(Invalid(msg.into()).into())
}

/// One file of a folder write or read; `path` is relative to the folder.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct File {
    pub path: String,
    pub content: String,
}

/// What a write puts at a path: one doc, or a folder of docs that replaces
/// the folder's previous files.
#[derive(Debug, Clone)]
pub enum Body {
    Doc(String),
    Folder(Vec<File>),
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct Written {
    pub path: String,
    /// The path's version after the write.
    pub version: String,
    /// False when the write changed nothing (same content).
    pub changed: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub previous: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct Got {
    pub path: String,
    pub version: String,
    /// What it holds, as [`Attachment::object`].
    pub object: String,
    /// `doc` or `folder`.
    pub kind: &'static str,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub content: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub files: Option<Vec<File>>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct Version {
    pub version: String,
    /// RFC 3339 commit time.
    pub at: String,
    pub author: String,
    pub message: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct Entry {
    pub path: String,
    pub size: u64,
    pub version: String,
    pub updated_at: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Attachment {
    pub scope: String,
    pub path: String,
    /// False when the attached doc or folder no longer exists.
    pub exists: bool,
    /// The git object id of what the doc or folder holds: the same id is the
    /// same content, so a node keeps a body by it instead of downloading it
    /// again. Only listings of what is attached carry it.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub object: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct Attached {
    pub scope: String,
    pub path: String,
    pub version: String,
    pub changed: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct Diff {
    pub path: String,
    /// `None`: the doc did not exist before `to`.
    pub from: Option<String>,
    pub to: String,
    pub diff: String,
}

/// An attachment scope.
#[derive(Debug, Clone, PartialEq, Eq, PartialOrd, Ord)]
pub enum Scope {
    Global,
    Label(String),
    Owner(String),
    Repo(String),
}

impl Scope {
    pub fn parse(s: &str) -> Result<Scope> {
        if s == "global" {
            return Ok(Scope::Global);
        }
        let Some((kind, name)) = s.split_once(':') else {
            return invalid(format!(
                "invalid scope {s:?}: want global, label:<name>, owner:<name> or repo:<name>"
            ));
        };
        check_name(name).map_err(|e| Invalid(format!("invalid scope {s:?}: {e}")))?;
        let name = name.to_string();
        match kind {
            "label" => Ok(Scope::Label(name)),
            "owner" => Ok(Scope::Owner(name)),
            "repo" => Ok(Scope::Repo(name)),
            _ => invalid(format!(
                "invalid scope kind {kind:?}: want global, label, owner or repo"
            )),
        }
    }

    /// The scope's attachment file in the tree.
    fn file(&self) -> String {
        match self {
            Scope::Global => "attach/global".into(),
            Scope::Label(n) => format!("attach/label/{n}"),
            Scope::Owner(n) => format!("attach/owner/{n}"),
            Scope::Repo(n) => format!("attach/repo/{n}"),
        }
    }

    fn from_file(f: &str) -> Option<Scope> {
        let rest = f.strip_prefix("attach/")?;
        if rest == "global" {
            return Some(Scope::Global);
        }
        let (kind, name) = rest.split_once('/')?;
        Scope::parse(&format!("{kind}:{name}")).ok()
    }
}

impl std::fmt::Display for Scope {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Scope::Global => f.write_str("global"),
            Scope::Label(n) => write!(f, "label:{n}"),
            Scope::Owner(n) => write!(f, "owner:{n}"),
            Scope::Repo(n) => write!(f, "repo:{n}"),
        }
    }
}

/// A scope name: a label, bot, person or repo name.
fn check_name(name: &str) -> std::result::Result<(), String> {
    if name.is_empty() || name.len() > 128 {
        return Err("name must be 1-128 characters".into());
    }
    if name.starts_with('.') || name.starts_with('-') {
        return Err("name must not start with '.' or '-'".into());
    }
    if !name
        .chars()
        .all(|c| c.is_ascii_alphanumeric() || "._-@+:".contains(c))
    {
        return Err("name may hold only letters, digits and . _ - @ + :".into());
    }
    Ok(())
}

/// A doc's (or folder's) share link: its full page on the web portal at
/// `web` (`hosts::Links::doc`), `<web>/d/<path>`. The one link format for a
/// doc: board `doc:` refs and `axe doc set`/`show` print it.
pub fn page_url(web: &str, path: &str) -> String {
    format!("{}{}", web.trim_end_matches('/'), page_path(path))
}

/// The portal path of a doc's full page: `/d/<path>`, each segment
/// percent-encoded (a valid doc path needs none), or `/d` for no path.
pub fn page_path(path: &str) -> String {
    let mut out = "/d".to_string();
    for seg in path.split('/').filter(|s| !s.is_empty()) {
        out.push('/');
        out.push_str(&crate::channel::pct_encode(seg));
    }
    out
}

/// Checks a doc or folder path: slash-separated segments of letters,
/// digits, `.`, `_` and `-`, none starting with `.`. Returns it without
/// leading or trailing slashes.
pub fn check_path(path: &str) -> Result<String> {
    let p = path.trim_matches('/');
    if p.is_empty() || p.len() > 512 {
        return invalid(format!("invalid doc path {path:?}: want 1-512 characters"));
    }
    for seg in p.split('/') {
        if seg.is_empty()
            || seg.starts_with('.')
            || !seg
                .chars()
                .all(|c| c.is_ascii_alphanumeric() || "._-".contains(c))
        {
            return invalid(format!(
                "invalid doc path {path:?}: segments are letters, digits, . _ -, not starting with '.'"
            ));
        }
    }
    Ok(p.to_string())
}

/// A version: a commit id, full or abbreviated (at least 7 hex digits).
fn check_version(v: &str) -> Result<()> {
    if (7..=40).contains(&v.len()) && v.bytes().all(|b| b.is_ascii_hexdigit()) {
        Ok(())
    } else {
        invalid(format!("invalid version {v:?}: want a commit id"))
    }
}

pub struct Store {
    git_dir: PathBuf,
    /// Serializes writes within this server.
    write: Mutex<()>,
    /// Every doc and folder at the branch head, kept until the branch moves;
    /// a later commit updates it from the commits since ([`Store::current`]).
    current: Mutex<Option<Arc<Current>>>,
    /// Current docs and folders already read ([`Store::get`]).
    reads: Mutex<Reads>,
    /// Held while [`Store::get`] reads the repository: a burst of reads does
    /// one at a time, and reads of one current doc do it once.
    reading: Mutex<()>,
    /// When [`Store::maintain`] last packed the repository.
    last_maintain: Mutex<Option<Instant>>,
}

/// Every doc and folder at commit `head`, by path under `docs/`.
struct Current {
    head: String,
    nodes: BTreeMap<String, Held>,
}

/// What a path holds, and the last commit that changed it.
struct Held {
    folder: bool,
    object: String,
    size: u64,
    version: String,
    at: String,
}

/// Most bytes of docs [`Reads`] keeps.
const READS_BYTES: usize = 16 * 1024 * 1024;

/// What [`Store::get`] read at the branch head, by path: emptied when the
/// branch moves, so a read after a write never sees the old version.
#[derive(Default)]
struct Reads {
    head: String,
    bytes: usize,
    docs: HashMap<String, Arc<Got>>,
}

impl Reads {
    fn get(&self, head: &str, path: &str) -> Option<Arc<Got>> {
        self.docs.get(path).filter(|_| self.head == head).cloned()
    }

    /// Keeps `got`, read at `head`. Past [`READS_BYTES`] it starts over; a
    /// folder over a quarter of that is not kept.
    fn put(&mut self, head: &str, got: &Arc<Got>) {
        // The rest of an entry: its ids, the map's slot, allocations.
        let files = got.files.iter().flatten();
        let size = 512
            + got.path.len()
            + got.content.as_ref().map_or(0, String::len)
            + files
                .map(|f| 64 + f.path.len() + f.content.len())
                .sum::<usize>();
        if self.head != head || self.bytes + size > READS_BYTES {
            *self = Reads {
                head: head.to_string(),
                ..Reads::default()
            };
        }
        if size <= READS_BYTES / 4
            && self
                .docs
                .insert(got.path.clone(), Arc::clone(got))
                .is_none()
        {
            self.bytes += size;
        }
    }
}

/// How often [`Store::maintain`] packs the repository.
pub const MAINTAIN_EVERY: Duration = Duration::from_secs(3600);

impl Store {
    /// Opens (creating as needed) the repository `cfg` describes; `dir`
    /// defaults to `docs.git` next to `db_path`.
    pub fn open(cfg: &Docs, db_path: &Path) -> Result<Store> {
        let git_dir = match &cfg.dir {
            Some(d) => config::expand_tilde(d),
            None => db_path
                .parent()
                .unwrap_or_else(|| Path::new("."))
                .join("docs.git"),
        };
        if !git_dir.join("HEAD").is_file() {
            Repo::init(&git_dir)?;
        }
        let store = Store {
            git_dir,
            write: Mutex::new(()),
            current: Mutex::new(None),
            reads: Mutex::default(),
            reading: Mutex::new(()),
            last_maintain: Mutex::new(None),
        };
        store.repo()?.set_head(BRANCH)?;
        Ok(store)
    }

    fn repo(&self) -> Result<Repo> {
        Repo::open(&self.git_dir)
    }

    /// Runs `f` on the repository, and once more when the repository failed
    /// it: `git` may have replaced a pack `f` was about to open
    /// ([`Store::maintain`]).
    fn read_repo<T>(&self, f: impl Fn(&Repo) -> Result<T>) -> Result<T> {
        match f(&self.repo()?) {
            Err(e) if e.chain().any(|c| c.is::<git2::Error>()) => f(&self.repo()?),
            r => r,
        }
    }

    /// Runs the `git` program on the repository ([`Store::maintain`]).
    fn git(&self, args: &[&str]) -> Result<String> {
        let out = crate::git::command()?
            .arg("--git-dir")
            .arg(&self.git_dir)
            .args(["-c", "safe.directory=*"])
            // Its background run would outlive the write lock.
            .args(["-c", "gc.autoDetach=false"])
            .args(args)
            .env_remove("GIT_DIR")
            .env_remove("GIT_WORK_TREE")
            .env_remove("GIT_INDEX_FILE")
            .env("GIT_CONFIG_NOSYSTEM", "1")
            .stdin(Stdio::null())
            .output_as(Program::Git)
            .context("run git")?;
        if !out.status.success() {
            bail!(
                "git {}: {}",
                args.first().unwrap_or(&""),
                String::from_utf8_lossy(&out.stderr).trim()
            );
        }
        Ok(String::from_utf8_lossy(&out.stdout).into_owned())
    }

    /// The branch head, or `None` before the first write.
    fn head(&self) -> Result<Option<String>> {
        // Git replaces this file whole when the branch moves. After it packed
        // its refs (`gc`) there is none until the next write: look there then.
        if let Ok(id) = std::fs::read_to_string(self.git_dir.join(BRANCH)) {
            let id = id.trim();
            if id.len() == 40 && id.bytes().all(|b| b.is_ascii_hexdigit()) {
                return Ok(Some(id.to_string()));
            }
        }
        self.read_repo(|r| r.head(BRANCH))
    }

    /// Resolves a version to its full commit id (404 when unknown).
    fn resolve(&self, v: &str) -> Result<String> {
        check_version(v)?;
        let head = self.head()?;
        self.read_repo(|r| r.commit_id(v, head.as_deref()))?
            .ok_or_else(|| anyhow::anyhow!("version {v} not found"))
    }

    /// Every doc and folder at `head`: from the last call when the branch has
    /// not moved, else that brought up to date with the commits since. The
    /// first call walks the history until it has seen every path.
    fn current(&self, repo: &Repo, head: &str) -> Result<Arc<Current>> {
        let mut kept = self.current.lock().unwrap_or_else(|e| e.into_inner());
        let since = match kept.as_ref() {
            Some(c) if c.head == head => return Ok(Arc::clone(c)),
            Some(c) if repo.is_ancestor(&c.head, head)? => Some(Arc::clone(c)),
            _ => None,
        };
        let now = Arc::new(Current {
            head: head.to_string(),
            nodes: current_nodes(repo, head, since.as_deref())?,
        });
        *kept = Some(Arc::clone(&now));
        Ok(now)
    }

    /// The current version of a doc or folder; `None` when it does not exist.
    pub fn version(&self, path: &str) -> Result<Option<String>> {
        let path = check_path(path)?;
        let Some(head) = self.head()? else {
            return Ok(None);
        };
        self.version_at_head(&path, &head)
    }

    fn version_at_head(&self, path: &str, head: &str) -> Result<Option<String>> {
        let now = self.read_repo(|r| self.current(r, head))?;
        Ok(now.nodes.get(path).map(|n| n.version.clone()))
    }

    /// Writes a doc or folder at `path` as one commit by `author`. With
    /// `base`, the write applies only while the path is still at that
    /// version (`Some("")`: only while it does not exist); otherwise it fails
    /// with [`Conflict`].
    pub fn put(
        &self,
        path: &str,
        body: &Body,
        base: Option<&str>,
        author: &str,
        message: &str,
    ) -> Result<Written> {
        let path = check_path(path)?;
        let tp = format!("docs/{path}");
        let mut files: Vec<(String, &str)> = match body {
            Body::Doc(c) => vec![(tp.clone(), c.as_str())],
            Body::Folder(fs) => {
                if fs.is_empty() {
                    return invalid("a folder needs at least one file");
                }
                if fs.len() > MAX_FOLDER_FILES {
                    return invalid(format!("a folder holds at most {MAX_FOLDER_FILES} files"));
                }
                let mut v = Vec::new();
                for f in fs {
                    let rel = check_path(&f.path)?;
                    v.push((format!("{tp}/{rel}"), f.content.as_str()));
                }
                v
            }
        };
        files.sort();
        if files.windows(2).any(|w| w[0].0 == w[1].0) {
            return invalid("a folder lists the same file twice");
        }
        for (p, c) in &files {
            if c.len() > MAX_DOC_BYTES {
                return invalid(format!("{p} is over the {MAX_DOC_BYTES} byte limit"));
            }
        }
        let _guard = self.write.lock().unwrap_or_else(|e| e.into_inner());
        let head = self.head()?;
        let previous = match &head {
            Some(h) => self.version_at_head(&path, h)?,
            None => None,
        };
        if let Some(base) = base {
            let ok = match (&previous, base) {
                (None, "") => true,
                (Some(cur), b) if !b.is_empty() => {
                    check_version(b)?;
                    cur.starts_with(&b.to_ascii_lowercase())
                }
                _ => false,
            };
            if !ok {
                return Err(Conflict {
                    path,
                    base: base.to_string(),
                    current: previous,
                }
                .into());
            }
        }
        let repo = self.repo()?;
        if let Some(h) = &head {
            // A doc's ancestor folders must not be docs themselves.
            let mut anc = String::from("docs");
            for seg in path.split('/').take(path.split('/').count() - 1) {
                anc = format!("{anc}/{seg}");
                if is_file(&repo.node(h, &anc)?) {
                    return invalid(format!(
                        "{} is a doc, not a folder",
                        anc.trim_start_matches("docs/")
                    ));
                }
            }
        }
        let old = match &head {
            Some(h) => repo.nodes(h, &tp, false)?,
            None => Vec::new(),
        };
        let commit = commit(&repo, head.as_deref(), author, message, |to| {
            // Replace whatever is at the path: a doc, or a folder's files.
            for f in &old {
                to.remove(&f.path)?;
            }
            for (p, c) in &files {
                to.write(p, c)?;
            }
            Ok(())
        })?;
        Ok(match commit {
            Some(c) => Written {
                path,
                version: c,
                changed: true,
                previous,
            },
            None => Written {
                path,
                version: previous.clone().unwrap_or_default(),
                changed: false,
                previous,
            },
        })
    }

    /// A doc or folder at `version` (default: the current one, which is kept
    /// once read, until the next write).
    pub fn get(&self, path: &str, version: Option<&str>) -> Result<Got> {
        let path = check_path(path)?;
        if let Some(v) = version {
            let _one = self.reading.lock().unwrap_or_else(|e| e.into_inner());
            return self.get_at(path, &self.resolve(v)?);
        }
        let head = || {
            self.head()?
                .ok_or_else(|| anyhow::anyhow!("doc {path} not found"))
        };
        let kept = |at: &str| {
            let reads = self.reads.lock().unwrap_or_else(|e| e.into_inner());
            reads.get(at, &path)
        };
        if let Some(got) = kept(&head()?) {
            return Ok(got.as_ref().clone());
        }
        let _one = self.reading.lock().unwrap_or_else(|e| e.into_inner());
        // Another read may have done it, or a write moved the branch.
        let at = head()?;
        if let Some(got) = kept(&at) {
            return Ok(got.as_ref().clone());
        }
        let got = Arc::new(self.get_at(path.clone(), &at)?);
        let mut reads = self.reads.lock().unwrap_or_else(|e| e.into_inner());
        reads.put(&at, &got);
        drop(reads);
        Ok(Arc::unwrap_or_clone(got))
    }

    /// The doc or folder `path` (checked) at commit `at`, from the repository.
    fn get_at(&self, path: String, at: &str) -> Result<Got> {
        let tp = format!("docs/{path}");
        let head = self.head()?;
        self.read_repo(|repo| {
            let not_found = || anyhow::anyhow!("doc {path} not found");
            let node = repo.node(at, &tp)?.ok_or_else(not_found)?;
            let version = if head.as_deref() == Some(at) {
                let now = self.current(repo, at)?;
                now.nodes.get(&path).map(|n| n.version.clone())
            } else {
                changes(repo, at, &tp, 1)?.pop()
            };
            let mut got = Got {
                path: path.clone(),
                version: version.ok_or_else(not_found)?,
                object: node.object,
                kind: if node.folder { "folder" } else { "doc" },
                content: None,
                files: None,
            };
            if !node.folder {
                got.content = Some(repo.text(&got.object, usize::MAX)?);
                return Ok(got);
            }
            let files = repo.nodes(at, &tp, false)?.into_iter().map(|f| {
                Ok(File {
                    path: f.path[tp.len() + 1..].to_string(),
                    content: repo.text(&f.object, usize::MAX)?,
                })
            });
            got.files = Some(files.collect::<Result<_>>()?);
            Ok(got)
        })
    }

    /// Every version of a doc or folder, newest first.
    pub fn log(&self, path: &str) -> Result<Vec<Version>> {
        let path = check_path(path)?;
        let Some(head) = self.head()? else {
            bail!("doc {path} not found");
        };
        let lossy = |b: &[u8]| String::from_utf8_lossy(b).into_owned();
        let v = self.read_repo(|repo| {
            let mut v = Vec::new();
            repo.history(&head, &format!("docs/{path}"), |c| {
                v.push(Version {
                    version: c.id().to_string(),
                    at: doc_repo::time(c),
                    author: lossy(c.author().name_bytes()),
                    message: lossy(c.summary_bytes().unwrap_or_default()),
                });
                true
            })?;
            Ok(v)
        })?;
        if v.is_empty() {
            bail!("doc {path} not found");
        }
        Ok(v)
    }

    /// A unified diff of a doc or folder between two versions. `to` defaults
    /// to the current version and `from` to the version before `to`.
    pub fn diff(&self, path: &str, from: Option<&str>, to: Option<&str>) -> Result<Diff> {
        let path = check_path(path)?;
        let tp = format!("docs/{path}");
        let to = match to {
            Some(v) => self.resolve(v)?,
            None => self
                .version(&path)?
                .ok_or_else(|| anyhow::anyhow!("doc {path} not found"))?,
        };
        let from = match from {
            Some(v) => Some(self.resolve(v)?),
            None => {
                let last = self.read_repo(|r| changes(r, &to, &tp, 2))?;
                last.into_iter().nth(1)
            }
        };
        let diff = self.read_repo(|r| r.patch("docs", &path, from.as_deref(), &to))?;
        Ok(Diff {
            path,
            from,
            to,
            diff,
        })
    }

    /// The branch head (the store's current commit), or `None` before the
    /// first write. Any write changes it, so it keys caches of store reads.
    pub fn head_commit(&self) -> Result<Option<String>> {
        self.head()
    }

    /// Incremental diff between `from` and `to` under `docs/`. Returns `Ok(None)`
    /// when `from` is not an ancestor of `to` (caller should perform a full resync).
    /// Each entry is `(status_char, path, rename_target_path)` with the `docs/`
    /// prefix stripped.
    #[allow(clippy::type_complexity)]
    pub fn diff_paths(
        &self,
        from: &str,
        to: &str,
    ) -> Result<Option<Vec<(char, String, Option<String>)>>> {
        self.read_repo(|repo| {
            if !repo.is_ancestor(from, to)? {
                return Ok(None);
            }
            Ok(Some(repo.changed("docs", from, to)?))
        })
    }

    /// Reads up to `max_bytes` from each doc in `paths` at commit `head`; one
    /// that is not there is left out.
    pub fn read_prefixes_at(
        &self,
        head: &str,
        paths: &[String],
        max_bytes: usize,
    ) -> Result<BTreeMap<String, String>> {
        self.read_repo(|repo| {
            let mut out = BTreeMap::new();
            for path in paths {
                if let Some(n) = repo.node(head, &format!("docs/{path}"))? {
                    if !n.folder {
                        out.insert(path.clone(), repo.text(&n.object, max_bytes)?);
                    }
                }
            }
            Ok(out)
        })
    }

    /// The content of the doc (a file) at `path` in the current commit;
    /// `None` when there is no such file.
    pub fn read(&self, path: &str) -> Result<Option<String>> {
        let path = check_path(path)?;
        let Some(head) = self.head()? else {
            return Ok(None);
        };
        self.read_repo(|repo| match repo.node(&head, &format!("docs/{path}"))? {
            Some(n) if !n.folder => Ok(Some(repo.text(&n.object, usize::MAX)?)),
            _ => Ok(None),
        })
    }

    /// Current docs (files) under `prefix`, with each one's version and time.
    pub fn list(&self, prefix: Option<&str>) -> Result<Vec<Entry>> {
        let prefix = match prefix
            .map(|p| p.trim_matches('/'))
            .filter(|p| !p.is_empty())
        {
            Some(p) => Some(check_path(p)?),
            None => None,
        };
        let Some(head) = self.head()? else {
            return Ok(Vec::new());
        };
        let now = self.read_repo(|r| self.current(r, &head))?;
        let dir = prefix.as_ref().map(|p| format!("{p}/"));
        let wanted = |path: &String| match (&prefix, &dir) {
            (Some(p), Some(dir)) => path == p || path.starts_with(dir),
            _ => true,
        };
        Ok(now
            .nodes
            .iter()
            .filter(|(path, n)| !n.folder && wanted(path))
            .map(|(path, n)| Entry {
                path: path.clone(),
                size: n.size,
                version: n.version.clone(),
                updated_at: n.at.clone(),
            })
            .collect())
    }

    /// Packs the repository when [`MAINTAIN_EVERY`] has passed since the
    /// last pack (or `force`): loose objects into a pack (`repack -d`),
    /// packs merged when there are many (`gc --auto`), and a commit graph
    /// with changed-path filters, so history walks (`list`, `log`, a doc's
    /// version) read packs instead of thousands of loose objects. Doc writes
    /// never pack on their own. Only this runs the `git` program: without one
    /// the store stays unpacked, which costs disk and nothing else, and is
    /// packed once `git` is there. Holds the write lock. Returns whether it
    /// ran.
    pub fn maintain(&self, force: bool) -> Result<bool> {
        {
            let mut last = self.last_maintain.lock().unwrap_or_else(|e| e.into_inner());
            if !force && last.is_some_and(|t| t.elapsed() < MAINTAIN_EVERY) {
                return Ok(false);
            }
            *last = Some(Instant::now());
        }
        let _guard = self.write.lock().unwrap_or_else(|e| e.into_inner());
        if self.head()?.is_none() || !crate::git::usable() {
            return Ok(false);
        }
        self.git(&["repack", "-d", "-q"])?;
        self.git(&["gc", "--auto", "--quiet"])?;
        self.git(&[
            "commit-graph",
            "write",
            "--reachable",
            "--changed-paths",
            "--no-progress",
        ])?;
        Ok(true)
    }

    /// Attachments of one scope, or of every scope.
    pub fn attachments(&self, scope: Option<&Scope>) -> Result<Vec<Attachment>> {
        let Some(head) = self.head()? else {
            return Ok(Vec::new());
        };
        let where_ = scope.map_or_else(|| "attach".to_string(), Scope::file);
        self.read_repo(|repo| {
            let now = self.current(repo, &head)?;
            let mut out = Vec::new();
            for f in repo.nodes(&head, &where_, false)? {
                let Some(s) = Scope::from_file(&f.path) else {
                    continue;
                };
                if scope.is_some_and(|want| *want != s) {
                    continue;
                }
                for p in lines(repo, &f)? {
                    let object = now.nodes.get(&p).map(|n| n.object.clone());
                    out.push(Attachment {
                        scope: s.to_string(),
                        path: p,
                        exists: object.is_some(),
                        object,
                    });
                }
            }
            Ok(out)
        })
    }

    /// The scopes whose runs load what a change at `path` changes: those
    /// attaching a skill or a bundle with a prompt ([`LOADED`]) that is at,
    /// above or under `path`, also one that only the write `put` makes so.
    /// Another attached doc or folder does not count: runs list it, and its
    /// body loads only when read. With `detach` (a removal), also the scopes
    /// attaching anything at or under `path`, which it detaches.
    pub fn loaded_by(
        &self,
        path: &str,
        put: Option<&Body>,
        detach: bool,
    ) -> Result<BTreeSet<Scope>> {
        let path = check_path(path)?;
        let Some(head) = self.head()? else {
            return Ok(BTreeSet::new());
        };
        let written: BTreeSet<String> = match put {
            None => BTreeSet::new(),
            Some(Body::Doc(_)) => [path.clone()].into(),
            Some(Body::Folder(files)) => files
                .iter()
                .map(|f| Ok(format!("{path}/{}", check_path(&f.path)?)))
                .collect::<Result<_>>()?,
        };
        let now = self.read_repo(|r| self.current(r, &head))?;
        let mut out = BTreeSet::new();
        for a in self.attachments(None)? {
            let covered = below(&a.path, &path).is_some();
            if !covered && below(&path, &a.path).is_none() {
                continue;
            }
            let loaded = LOADED.iter().any(|name| {
                let f = format!("{}/{name}", a.path);
                now.nodes.contains_key(&f) || written.contains(&f)
            });
            if loaded || (covered && detach) {
                out.insert(Scope::parse(&a.scope)?);
            }
        }
        Ok(out)
    }

    /// The scopes [`Store::rename_prefix`] changes: `label:<old>` when it has
    /// attachments, and those attaching a path at or under `old` or `new`.
    pub fn renamed_scopes(&self, old: &str, new: &str) -> Result<BTreeSet<Scope>> {
        let from = Scope::parse(&format!("label:{old}"))?;
        let mut out = BTreeSet::new();
        for a in self.attachments(None)? {
            let scope = Scope::parse(&a.scope)?;
            if scope == from || [old, new].iter().any(|p| below(&a.path, p).is_some()) {
                out.insert(scope);
            }
        }
        Ok(out)
    }

    /// Attaches (`on`) or detaches a doc or folder to a scope. Attaching
    /// needs the path to exist; detaching needs the attachment to exist.
    pub fn attach(&self, path: &str, scope: &Scope, on: bool, author: &str) -> Result<Attached> {
        let path = check_path(path)?;
        let _guard = self.write.lock().unwrap_or_else(|e| e.into_inner());
        let head = self.head()?;
        let file = scope.file();
        let repo = self.repo()?;
        let mut list = match &head {
            Some(h) => list_at(&repo, h, &file)?.unwrap_or_default(),
            None => Vec::new(),
        };
        let had = list.contains(&path);
        if on {
            let exists = match &head {
                Some(h) => repo.node(h, &format!("docs/{path}"))?.is_some(),
                None => false,
            };
            if !exists {
                bail!("doc {path} not found");
            }
            if !had {
                list.push(path.clone());
            }
        } else {
            if !had {
                bail!("attachment of {path} to {scope} not found");
            }
            list.retain(|p| *p != path);
        }
        list.sort();
        let verb = if on { "attach" } else { "detach" };
        let msg = format!("{verb} {path} {} {scope}", if on { "to" } else { "from" });
        let commit = if had == on {
            None
        } else {
            commit(&repo, head.as_deref(), author, &msg, |to| {
                write_list(to, &file, &list)
            })?
        };
        let changed = commit.is_some();
        let version = match commit {
            Some(c) => c,
            None => head.unwrap_or_default(),
        };
        Ok(Attached {
            scope: scope.to_string(),
            path,
            version,
            changed,
        })
    }

    /// Removes a doc, or a folder with every doc under it, as one commit by
    /// `author` that deletes the files: a tombstone. History stays (`log`
    /// lists the removal, `get --version` reads an older version) and `list`
    /// no longer shows the files. A path that scopes still attach (it, or a
    /// path under it) is refused with [`StillAttached`] unless `detach`, which
    /// drops those attachments in the same commit. A path inside an attached
    /// folder is always refused.
    pub fn remove(&self, path: &str, detach: bool, author: &str) -> Result<Removed> {
        let path = check_path(path)?;
        let tp = format!("docs/{path}");
        let _guard = self.write.lock().unwrap_or_else(|e| e.into_inner());
        let not_found = || anyhow::anyhow!("doc {path} not found");
        let head = self.head()?.ok_or_else(not_found)?;
        let previous = self.version_at_head(&path, &head)?.ok_or_else(not_found)?;
        let repo = self.repo()?;
        let files: Vec<String> = repo
            .nodes(&head, &tp, false)?
            .iter()
            .map(|f| f.path.trim_start_matches("docs/").to_string())
            .collect();
        // Attachments per scope file, split into those the removal covers
        // (at or under the path) and attached folders holding the path.
        let under = format!("{path}/");
        // Scope files the removal changes, with what they keep.
        let mut keep: Vec<(String, Vec<String>)> = Vec::new();
        let (mut attached, mut inside) = (Vec::new(), Vec::new());
        for f in repo.nodes(&head, "attach", false)? {
            let Some(scope) = Scope::from_file(&f.path) else {
                continue;
            };
            let list = lines(&repo, &f)?;
            let before = list.len();
            let mut rest = Vec::new();
            for p in list {
                let covered = p == path || p.starts_with(&under);
                if covered || path.starts_with(&format!("{p}/")) {
                    let a = Attachment {
                        scope: scope.to_string(),
                        exists: repo.node(&head, &format!("docs/{p}"))?.is_some(),
                        path: p.clone(),
                        object: None,
                    };
                    if covered {
                        attached.push(a);
                        continue;
                    }
                    inside.push(a);
                }
                rest.push(p);
            }
            if rest.len() != before {
                keep.push((f.path, rest));
            }
        }
        if !inside.is_empty() || (!attached.is_empty() && !detach) {
            return Err(StillAttached {
                path,
                attached,
                inside,
            }
            .into());
        }
        let msg = if attached.is_empty() {
            format!("remove {path}")
        } else {
            format!("remove {path} (detached from {})", {
                let mut s: Vec<&str> = attached.iter().map(|a| a.scope.as_str()).collect();
                s.dedup();
                s.join(", ")
            })
        };
        let commit = commit(&repo, Some(&head), author, &msg, |to| {
            for f in &files {
                to.remove(&format!("docs/{f}"))?;
            }
            for (file, list) in &keep {
                write_list(to, file, list)?;
            }
            Ok(())
        })?
        .context("the removal changed nothing")?;
        Ok(Removed {
            path,
            version: commit,
            previous,
            files,
            detached: attached,
        })
    }

    /// Moves every attachment of scope `from` to scope `to` (merged with
    /// what `to` holds) in one commit, as a rename of what the scope names
    /// does. Returns the paths moved; none: no commit.
    pub fn move_scope(&self, from: &Scope, to: &Scope, author: &str) -> Result<Vec<String>> {
        let _guard = self.write.lock().unwrap_or_else(|e| e.into_inner());
        let Some(head) = self.head()? else {
            return Ok(Vec::new());
        };
        let (old_file, new_file) = (from.file(), to.file());
        let repo = self.repo()?;
        let Some(moved) = list_at(&repo, &head, &old_file)? else {
            return Ok(Vec::new());
        };
        let mut list = list_at(&repo, &head, &new_file)?.unwrap_or_default();
        list.extend(moved.iter().cloned());
        list.sort();
        list.dedup();
        let msg = format!("move attachments of {from} to {to}");
        commit(&repo, Some(&head), author, &msg, |to| {
            to.remove(&old_file)?;
            write_list(to, &new_file, &list)
        })?;
        Ok(moved)
    }

    /// Moves a label's docs to its new name in one commit: every doc under
    /// `old/` to `new/` (history stays with the old paths), every attachment
    /// of a path at or under `old` (in any scope) to the new path, and the
    /// attachments of `label:<old>` to `label:<new>`. Refused when `new/` or
    /// `label:<new>` already holds anything. `apply` false only plans.
    pub fn rename_prefix(
        &self,
        old: &str,
        new: &str,
        author: &str,
        apply: bool,
    ) -> Result<PrefixMove> {
        let (old, new) = (check_path(old)?, check_path(new)?);
        let (from_scope, to_scope) = (
            Scope::parse(&format!("label:{old}"))?,
            Scope::parse(&format!("label:{new}"))?,
        );
        let _guard = self.write.lock().unwrap_or_else(|e| e.into_inner());
        let Some(head) = self.head()? else {
            return Ok(PrefixMove::default());
        };
        let repo = self.repo()?;
        if repo.node(&head, &format!("docs/{new}"))?.is_some() {
            return invalid(format!(
                "docs under {new}/ already exist; pick another name"
            ));
        }
        if repo.node(&head, &to_scope.file())?.is_some() {
            return invalid(format!(
                "scope {to_scope} already has attachments; pick another name"
            ));
        }
        let moved = |p: &str| -> Option<String> {
            if p == old {
                Some(new.clone())
            } else {
                p.strip_prefix(&format!("{old}/"))
                    .map(|rest| format!("{new}/{rest}"))
            }
        };
        let files = repo.nodes(&head, &format!("docs/{old}"), false)?;
        let under = |f: &Node| f.path.trim_start_matches("docs/").to_string();
        // Scope files to rewrite: (old file, new file, new list).
        let mut lists: Vec<(String, String, Vec<String>)> = Vec::new();
        let mut plan = PrefixMove {
            docs: files.iter().map(under).collect(),
            ..Default::default()
        };
        for f in repo.nodes(&head, "attach", false)? {
            let Some(scope) = Scope::from_file(&f.path) else {
                continue;
            };
            let list = lines(&repo, &f)?;
            let mut changed = false;
            let mut out = Vec::new();
            for p in list {
                match moved(&p) {
                    Some(n) => {
                        plan.attachments.push(Attachment {
                            scope: scope.to_string(),
                            exists: true,
                            path: p,
                            object: None,
                        });
                        changed = true;
                        out.push(n);
                    }
                    None => out.push(p),
                }
            }
            out.sort();
            out.dedup();
            if scope == from_scope {
                plan.label_attachments = out.len();
                lists.push((f.path, to_scope.file(), out));
            } else if changed {
                lists.push((f.path.clone(), f.path, out));
            }
        }
        if !apply || plan.is_empty() {
            return Ok(plan);
        }
        let msg = format!("rename label {old} to {new}");
        plan.version = commit(&repo, Some(&head), author, &msg, |to| {
            for f in &files {
                to.remove(&f.path)?;
                let new = moved(&under(f)).expect("listed under the old name");
                to.link(&format!("docs/{new}"), f.mode, &f.object)?;
            }
            for (from_file, to_file, list) in &lists {
                to.remove(from_file)?;
                write_list(to, to_file, list)?;
            }
            Ok(())
        })?;
        Ok(plan)
    }
}

/// What [`Store::rename_prefix`] moves (or would move).
#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq)]
pub struct PrefixMove {
    /// Docs under the old folder, by their old path.
    pub docs: Vec<String>,
    /// Attachments whose path moves, by their old path.
    pub attachments: Vec<Attachment>,
    /// Attachments `label:<old>` held, now `label:<new>`'s.
    pub label_attachments: usize,
    /// The commit that moved them; `None` for a plan or when nothing moved.
    pub version: Option<String>,
}

impl PrefixMove {
    pub fn is_empty(&self) -> bool {
        self.docs.is_empty() && self.attachments.is_empty() && self.label_attachments == 0
    }
}

/// `path` relative to `dir` when it is `dir` (`""`) or under it.
fn below<'a>(path: &'a str, dir: &str) -> Option<&'a str> {
    match path.strip_prefix(dir)? {
        "" => Some(""),
        rest => rest.strip_prefix('/'),
    }
}

/// Whether `path` (as [`check_path`] returns it) is `policy` or under it:
/// what runs never override.
pub fn is_policy(path: &str) -> bool {
    below(path, crate::iam::POLICY).is_some()
}

fn is_file(node: &Option<Node>) -> bool {
    node.as_ref().is_some_and(|n| !n.folder)
}

/// The last `n` commits at or before `at` that changed tree path `tp`,
/// newest first.
fn changes(repo: &Repo, at: &str, tp: &str, n: usize) -> Result<Vec<String>> {
    let mut out = Vec::new();
    repo.history(at, tp, |c| {
        out.push(c.id().to_string());
        out.len() < n
    })?;
    Ok(out)
}

/// Every doc and folder at `head`, each with the newest commit that changed
/// it. With `since` (at an ancestor of `head`) only the commits after it are
/// walked, and a path they do not change keeps what it had there.
fn current_nodes(
    repo: &Repo,
    head: &str,
    since: Option<&Current>,
) -> Result<BTreeMap<String, Held>> {
    let mut nodes: BTreeMap<String, Held> = BTreeMap::new();
    for n in repo.nodes(head, "docs", true)? {
        let path = n.path.trim_start_matches("docs/").to_string();
        let old = since.and_then(|s| s.nodes.get(&path));
        let same = old.filter(|o| o.object == n.object && o.folder == n.folder);
        let size = match same {
            _ if n.folder => 0,
            Some(o) => o.size,
            None => repo.size(&n.object)?,
        };
        let held = Held {
            folder: n.folder,
            object: n.object,
            size,
            version: String::new(),
            at: String::new(),
        };
        nodes.insert(path, held);
    }
    let mut left = nodes.len();
    repo.changes("docs", head, since.map(|s| s.head.as_str()), |c, paths| {
        for p in paths {
            if let Some(n) = nodes.get_mut(&p).filter(|n| n.version.is_empty()) {
                n.version = c.id().to_string();
                n.at = doc_repo::time(c);
                left -= 1;
            }
        }
        left > 0
    })?;
    if let Some(since) = since {
        for (path, n) in nodes.iter_mut().filter(|(_, n)| n.version.is_empty()) {
            // Not there before and in no commit since: read it all again.
            let Some(old) = since.nodes.get(path) else {
                return current_nodes(repo, head, None);
            };
            n.version.clone_from(&old.version);
            n.at.clone_from(&old.at);
        }
    }
    Ok(nodes)
}

/// The paths an attachment list file names.
fn lines(repo: &Repo, file: &Node) -> Result<Vec<String>> {
    let content = repo.text(&file.object, usize::MAX)?;
    let lines = content.lines().map(str::trim).filter(|l| !l.is_empty());
    Ok(lines.map(String::from).collect())
}

/// [`lines`] of the list file at `path` in `head`; `None`: there is none.
fn list_at(repo: &Repo, head: &str, path: &str) -> Result<Option<Vec<String>>> {
    match repo.node(head, path)? {
        Some(n) if !n.folder => lines(repo, &n).map(Some),
        _ => Ok(None),
    }
}

/// Writes an attachment list file; an empty list has none.
fn write_list(to: &mut Files, path: &str, list: &[String]) -> Result<()> {
    if list.is_empty() {
        return to.remove(path);
    }
    to.write(path, &format!("{}\n", list.join("\n")))
}

/// Commits what `edit` makes of `head`'s files and moves the branch to it
/// (compare-and-swap on `head`). `None` when nothing changed. Callers hold
/// the write lock.
fn commit(
    repo: &Repo,
    head: Option<&str>,
    author: &str,
    message: &str,
    edit: impl FnOnce(&mut Files) -> Result<()>,
) -> Result<Option<String>> {
    let or = |s: &str, default: &str| match s.trim() {
        "" => default.to_string(),
        s => s.to_string(),
    };
    let (author, message) = (or(author, "human"), or(message, "update"));
    repo.commit(BRANCH, head, &author, &message, edit)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn store() -> (tempfile::TempDir, Store) {
        let dir = tempfile::tempdir().unwrap();
        let s = Store::open(&Docs::default(), &dir.path().join("axe.db")).unwrap();
        (dir, s)
    }

    #[test]
    fn page_url_is_the_short_doc_link() {
        assert_eq!(
            page_url("http://axe.hlab/", "/harvis/docs/x.md"),
            "http://axe.hlab/d/harvis/docs/x.md"
        );
        assert_eq!(page_path("a b/c?d"), "/d/a%20b/c%3Fd");
        assert_eq!(page_path(""), "/d");
    }

    #[test]
    fn paths_and_scopes_are_checked() {
        assert_eq!(check_path("/a/b.md/").unwrap(), "a/b.md");
        for bad in ["", "a//b", "../x", "a/.git/x", "a b", "a/../b"] {
            assert!(check_path(bad).is_err(), "{bad:?}");
        }
        assert_eq!(Scope::parse("global").unwrap(), Scope::Global);
        assert_eq!(
            Scope::parse("owner:bot:axe-os").unwrap(),
            Scope::Owner("bot:axe-os".into())
        );
        assert_eq!(Scope::parse("repo:axe").unwrap().to_string(), "repo:axe");
        for bad in ["label", "label:", "team:x", "label:a/b", "repo:.x"] {
            assert!(Scope::parse(bad).is_err(), "{bad:?}");
        }
    }

    #[test]
    fn writes_version_and_conflict() {
        let (_d, s) = store();
        let w1 = s
            .put(
                "a.md",
                &Body::Doc("one\n".into()),
                Some(""),
                "alice",
                "first",
            )
            .unwrap();
        assert!(w1.changed);
        // Create-only again: conflict.
        let e = s
            .put("a.md", &Body::Doc("x\n".into()), Some(""), "bob", "")
            .unwrap_err();
        assert!(e.downcast_ref::<Conflict>().is_some());
        // Same content: no new version.
        let same = s
            .put("a.md", &Body::Doc("one\n".into()), None, "bob", "")
            .unwrap();
        assert!(!same.changed);
        assert_eq!(same.version, w1.version);
        let w2 = s
            .put(
                "a.md",
                &Body::Doc("two\n".into()),
                Some(&w1.version[..8]),
                "bob",
                "",
            )
            .unwrap();
        assert_eq!(w2.previous.as_deref(), Some(w1.version.as_str()));
        // A stale base is rejected and names the current version.
        let e = s
            .put(
                "a.md",
                &Body::Doc("three\n".into()),
                Some(&w1.version),
                "carol",
                "",
            )
            .unwrap_err();
        let c = e.downcast_ref::<Conflict>().unwrap();
        assert_eq!(c.current.as_deref(), Some(w2.version.as_str()));
        // A doc cannot be a folder's parent.
        assert!(s
            .put("a.md/x", &Body::Doc("y".into()), None, "a", "")
            .is_err());
    }

    fn paths(s: &Store) -> Vec<String> {
        s.list(None).unwrap().into_iter().map(|e| e.path).collect()
    }

    fn folder(files: &[(&str, &str)]) -> Body {
        Body::Folder(
            files
                .iter()
                .map(|(p, c)| File {
                    path: p.to_string(),
                    content: c.to_string(),
                })
                .collect(),
        )
    }

    #[test]
    fn remove_a_doc_keeps_its_history() {
        let (_d, s) = store();
        let w = s
            .put("n/a.md", &Body::Doc("one\n".into()), None, "alice", "")
            .unwrap();
        s.put("n/b.md", &Body::Doc("b\n".into()), None, "alice", "")
            .unwrap();
        let r = s.remove("/n/a.md", false, "bob").unwrap();
        assert_eq!(r.path, "n/a.md");
        assert_eq!(r.previous, w.version);
        assert_eq!(r.files, vec!["n/a.md"]);
        assert!(r.detached.is_empty());
        // Gone from the list and the current read, kept in history.
        assert_eq!(paths(&s), vec!["n/b.md"]);
        assert_eq!(s.version("n/a.md").unwrap(), None);
        let e = s.get("n/a.md", None).unwrap_err();
        assert!(e.to_string().ends_with("not found"), "{e}");
        let log = s.log("n/a.md").unwrap();
        assert_eq!(log.len(), 2);
        assert_eq!(log[0].version, r.version);
        assert_eq!(log[0].author, "bob");
        assert_eq!(log[0].message, "remove n/a.md");
        assert_eq!(log[1].version, w.version);
        let old = s.get("n/a.md", Some(&w.version)).unwrap();
        assert_eq!(old.content.as_deref(), Some("one\n"));
        // Removing again: not found. A path can be written again after.
        let e = s.remove("n/a.md", false, "bob").unwrap_err();
        assert!(e.to_string().ends_with("not found"), "{e}");
        assert!(s.remove("nope.md", false, "bob").is_err());
        s.put("n/a.md", &Body::Doc("two\n".into()), Some(""), "c", "")
            .unwrap();
        assert_eq!(s.log("n/a.md").unwrap().len(), 3);
    }

    #[test]
    fn remove_a_folder_by_prefix() {
        let (_d, s) = store();
        s.put(
            "skills/x",
            &folder(&[("SKILL.md", "s"), ("references/r.md", "r")]),
            None,
            "a",
            "",
        )
        .unwrap();
        s.put("skills/xy.md", &Body::Doc("keep".into()), None, "a", "")
            .unwrap();
        s.put("skills/y/SKILL.md", &Body::Doc("y".into()), None, "a", "")
            .unwrap();
        let r = s.remove("skills/x", false, "a").unwrap();
        assert_eq!(
            r.files,
            vec!["skills/x/SKILL.md", "skills/x/references/r.md"]
        );
        // A prefix matches whole segments: skills/xy.md stays.
        assert_eq!(paths(&s), vec!["skills/xy.md", "skills/y/SKILL.md"]);
        assert!(s.list(Some("skills/x")).unwrap().is_empty());
        assert_eq!(s.log("skills/x").unwrap()[0].message, "remove skills/x");
        assert_eq!(
            s.log("skills/x/references/r.md").unwrap()[0].version,
            r.version
        );
    }

    #[test]
    fn remove_refuses_an_attached_path_unless_detach() {
        let (_d, s) = store();
        s.put("b/one/prompt.md", &Body::Doc("p".into()), None, "a", "")
            .unwrap();
        s.put("b/two/prompt.md", &Body::Doc("q".into()), None, "a", "")
            .unwrap();
        let bot = Scope::parse("owner:bot:x").unwrap();
        let label = Scope::parse("label:l").unwrap();
        s.attach("b/one/prompt.md", &bot, true, "a").unwrap();
        s.attach("b/one", &label, true, "a").unwrap();
        s.attach("b/two/prompt.md", &label, true, "a").unwrap();
        // The folder holds two attached paths: refused, nothing changes.
        let head = s.head().unwrap();
        let e = s.remove("b/one", false, "a").unwrap_err();
        let sa = e.downcast_ref::<StillAttached>().unwrap();
        assert_eq!(sa.attached.len(), 2);
        assert!(e.to_string().contains("--detach"), "{e}");
        assert_eq!(s.head().unwrap(), head);
        // A doc inside an attached folder is refused even with --detach.
        let e = s.remove("b/one/prompt.md", true, "a").unwrap_err();
        let sa = e.downcast_ref::<StillAttached>().unwrap();
        assert_eq!(sa.inside.len(), 1);
        assert_eq!(sa.inside[0].path, "b/one");
        assert_eq!(s.head().unwrap(), head);
        // --detach drops both attachments in the removal's one commit.
        let r = s.remove("b/one", true, "a").unwrap();
        assert_eq!(r.detached.len(), 2);
        assert_eq!(
            s.git(&["rev-parse", &format!("{}^", r.version)])
                .unwrap()
                .trim(),
            head.unwrap()
        );
        let left = s.attachments(None).unwrap();
        assert_eq!(
            left,
            vec![Attachment {
                scope: "label:l".into(),
                path: "b/two/prompt.md".into(),
                exists: true,
                object: Some(s.get("b/two/prompt.md", None).unwrap().object),
            }]
        );
        // The bot scope's list went with its last attachment.
        assert!(s.attachments(Some(&bot)).unwrap().is_empty());
        assert_eq!(paths(&s), vec!["b/two/prompt.md"]);
        assert!(s.log("b/one").unwrap()[0].message.contains("detached from"));
    }

    /// The list as a store that has read nothing yet computes it.
    fn uncached(s: &Store, prefix: Option<&str>) -> Vec<Entry> {
        let kept = s.current.lock().unwrap().take();
        let list = s.list(prefix).unwrap();
        *s.current.lock().unwrap() = kept;
        list
    }

    #[test]
    fn list_cache_follows_every_write() {
        let (_d, s) = store();
        let put = |p: &str, c: &str| {
            s.put(p, &Body::Doc(c.into()), None, "a", "").unwrap();
        };
        put("a.md", "one\n");
        put("f/b.md", "b\n");
        let first = s.list(None).unwrap();
        assert_eq!(first, uncached(&s, None));
        // A write moves the commit: the cached list is brought up to date
        // (version, size and time of the changed doc; the rest unchanged).
        put("a.md", "one two\n");
        put("f/c.md", "c\n");
        let after = s.list(None).unwrap();
        assert_eq!(after, uncached(&s, None));
        assert_ne!(after[0].version, first[0].version);
        assert_eq!(after[0].size, 8);
        assert_eq!(after[1], first[1]);
        // Prefix reads match a walk of the prefix, from the cache or not.
        assert_eq!(s.list(Some("f")).unwrap(), uncached(&s, Some("f")));
        put("f/d.md", "d\n");
        assert_eq!(s.list(Some("f/")).unwrap(), uncached(&s, Some("f")));
        assert_eq!(s.list(Some("f")).unwrap().len(), 3);
        // Removals and folder writes too.
        s.remove("f/c.md", false, "a").unwrap();
        s.put("g", &folder(&[("x.md", "x"), ("y.md", "y")]), None, "a", "")
            .unwrap();
        assert_eq!(s.list(None).unwrap(), uncached(&s, None));
        assert_eq!(
            paths(&s),
            vec!["a.md", "f/b.md", "f/d.md", "g/x.md", "g/y.md"]
        );
        // `f` is a folder, `f/b` neither a doc nor a folder.
        assert!(s.list(Some("f/b")).unwrap().is_empty());
        assert_eq!(s.list(Some("g/x.md")).unwrap().len(), 1);
    }

    #[test]
    fn a_read_is_kept_until_the_next_write() {
        let (_d, s) = store();
        let put = |p: &str, b: Body| s.put(p, &b, None, "a", "").unwrap().version;
        assert!(s.get("a.md", None).is_err());
        let v1 = put("a.md", Body::Doc("one\n".into()));
        put(
            "k",
            folder(&[("SKILL.md", "s\n"), ("x/y.md", "é"), ("z", "")]),
        );
        let one = s.get("a.md", None).unwrap();
        assert_eq!((one.content.as_deref(), &one.version), (Some("one\n"), &v1));
        let k = s.get("k", None).unwrap();
        assert_eq!(
            k.files.as_deref().unwrap(),
            [("SKILL.md", "s\n"), ("x/y.md", "é"), ("z", "")].map(|(p, c)| File {
                path: p.into(),
                content: c.into()
            })
        );
        // Read again with no objects to read: nothing asks the repository.
        let (objects, away) = (s.git_dir.join("objects"), s.git_dir.join("away"));
        std::fs::rename(&objects, &away).unwrap();
        assert_eq!(s.get("a.md", None).unwrap(), one);
        assert_eq!(s.get("k", None).unwrap(), k);
        std::fs::rename(&away, &objects).unwrap();
        // Every kind of write shows in the next read; old versions stay.
        let v2 = put("a.md", Body::Doc("two\n".into()));
        let two = s.get("a.md", None).unwrap();
        assert_eq!((two.content.as_deref(), &two.version), (Some("two\n"), &v2));
        assert_eq!(s.get("a.md", Some(&v1)).unwrap(), one);
        assert_eq!(s.get("k", None).unwrap(), k);
        // The same content again is a new version.
        let v3 = put("a.md", Body::Doc("one\n".into()));
        assert_eq!(s.get("a.md", None).unwrap().version, v3);
        // Git packed the branch's ref, so its file is gone.
        s.git(&["pack-refs", "--all"]).unwrap();
        assert!(!s.git_dir.join(BRANCH).exists());
        assert_eq!(s.get("a.md", None).unwrap().version, v3);
        s.remove("a.md", false, "a").unwrap();
        assert!(s.get("a.md", None).is_err());
    }

    #[test]
    fn kept_reads_stay_within_their_size() {
        let mut r = Reads::default();
        let got = |path: String, len: usize| {
            Arc::new(Got {
                path,
                version: String::new(),
                object: String::new(),
                kind: "doc",
                content: Some("x".repeat(len)),
                files: None,
            })
        };
        let held = |r: &Reads| -> usize {
            let docs = r.docs.values();
            docs.map(|g| g.content.as_ref().unwrap().len()).sum()
        };
        for i in 0..100 {
            r.put("h", &got(i.to_string(), MAX_DOC_BYTES));
            assert!(r.get("h", &i.to_string()).is_some());
            assert!(held(&r) <= r.bytes && r.bytes <= READS_BYTES);
        }
        // Reading one again counts it once.
        let bytes = r.bytes;
        r.put("h", &got("99".into(), MAX_DOC_BYTES));
        assert_eq!(r.bytes, bytes);
        r.put("h", &got("big".into(), READS_BYTES / 4));
        assert!(r.get("h", "big").is_none());
        // The branch moved: nothing of the old commit stays.
        r.put("i", &got("a".into(), 1));
        assert_eq!(r.docs.len(), 1);
        assert!(r.get("h", "a").is_none() && r.get("h", "99").is_none());
    }

    #[test]
    fn maintain_packs_and_reads_stay_the_same() {
        let (_d, s) = store();
        assert!(!s.maintain(true).unwrap(), "nothing to pack before a write");
        for i in 0..5 {
            s.put(
                &format!("n/{i}.md"),
                &Body::Doc(format!("{i}\n")),
                None,
                "a",
                "",
            )
            .unwrap();
        }
        s.attach("n/1.md", &Scope::Global, true, "a").unwrap();
        let before = (s.list(None).unwrap(), s.attachments(None).unwrap());
        assert!(s.maintain(true).unwrap());
        assert!(!s.maintain(false).unwrap(), "at most once per interval");
        let objects = s.git(&["count-objects", "-v"]).unwrap();
        assert!(objects.lines().any(|l| l == "count: 0"), "{objects}");
        assert!(s.git_dir.join("objects/info/commit-graph").is_file());
        *s.current.lock().unwrap() = None;
        assert_eq!(
            (s.list(None).unwrap(), s.attachments(None).unwrap()),
            before
        );
        assert_eq!(s.read("n/2.md").unwrap().as_deref(), Some("2\n"));
        assert_eq!(s.read("n").unwrap(), None);
        assert_eq!(s.read("nope.md").unwrap(), None);
    }

    #[test]
    fn attachments_report_existence_from_one_tree_read() {
        let (_d, s) = store();
        s.put("d/a.md", &Body::Doc("a".into()), None, "a", "")
            .unwrap();
        s.put("k", &folder(&[("SKILL.md", "s")]), None, "a", "")
            .unwrap();
        let bot = Scope::Owner("bot:x".into());
        s.attach("d/a.md", &bot, true, "a").unwrap();
        s.attach("k", &Scope::Global, true, "a").unwrap();
        s.attach("d", &Scope::Label("l".into()), true, "a").unwrap();
        s.attach("k", &bot, true, "a").unwrap();
        // An attachment whose doc is gone (older stores have them): written
        // straight into an attachment list.
        let head = s.head().unwrap();
        commit(&s.repo().unwrap(), head.as_deref(), "a", "stale", |to| {
            to.write("attach/repo/r", "gone.md\nd/a.md\n")
        })
        .unwrap();
        let got: Vec<(String, String, bool)> = s
            .attachments(None)
            .unwrap()
            .into_iter()
            .map(|a| (a.scope, a.path, a.exists))
            .collect();
        // Reading each path alone gives the same answers.
        let head = s.head().unwrap().unwrap();
        for (_, p, exists) in &got {
            let node = s.repo().unwrap().node(&head, &format!("docs/{p}"));
            assert_eq!(*exists, node.unwrap().is_some(), "{p}");
        }
        // Each names the object a read of it returns.
        for a in s.attachments(None).unwrap() {
            let read = s.get(&a.path, None).ok().map(|g| g.object);
            assert_eq!(a.object, read, "{}", a.path);
        }
        assert!(got.contains(&("global".into(), "k".into(), true)));
        assert!(got.contains(&("owner:bot:x".into(), "k".into(), true)));
        assert!(got.contains(&("label:l".into(), "d".into(), true)));
        assert!(got.contains(&("repo:r".into(), "gone.md".into(), false)));
        assert!(got.contains(&("repo:r".into(), "d/a.md".into(), true)));
    }

    /// The store is a plain git repository: `git` finds it sound, and gives
    /// the versions, times and diffs axe gives, before and after it packed it.
    #[test]
    fn git_and_axe_read_the_same_store() {
        let (dir, s) = store();
        let text =
            |n: usize, end: &str| (0..n).map(|i| format!("line {i}\n")).collect::<String>() + end;
        let put = |p: &str, b: Body, by: &str, why: &str| s.put(p, &b, None, by, why).unwrap();
        put(
            "a.md",
            Body::Doc(text(20, "end")),
            "Ann <x> Lee",
            "first\nline\n\nbody",
        );
        put(
            "k",
            folder(&[("SKILL.md", "s\n"), ("r/x.md", &text(9, "é\n"))]),
            "bot:b",
            "",
        );
        put("a.b/c.md", Body::Doc("c\n".into()), "", "no author");
        put("a.md", Body::Doc(text(20, "end\n")), "c", "newline");
        put("a.md", Body::Doc(text(12, "x\ny\n")), "c", "");
        s.attach("k", &Scope::Owner("bot:b".into()), true, "a")
            .unwrap();
        // A folder replaced: one file moves, one goes. A doc becomes a folder.
        put(
            "k",
            folder(&[("SKILL.md", "t\n"), ("q/x.md", &text(9, "é\n"))]),
            "bot:b",
            "",
        );
        s.remove("a.b", false, "a").unwrap();
        s.put("a.b", &Body::Doc("doc\n".into()), Some(""), "a", "")
            .unwrap();
        s.rename_prefix("k", "l", "a", true).unwrap();

        let check = |s: &Store| {
            s.git(&["fsck", "--strict", "--no-dangling"]).unwrap();
            for p in [
                "a.md",
                "a.b",
                "a.b/c.md",
                "k",
                "k/SKILL.md",
                "k/r",
                "l",
                "l/q/x.md",
            ] {
                let tp = format!("docs/{p}");
                let format = "--format=%H%x1f%ct%x1f%an%x1f%s";
                let git = s.git(&["log", format, BRANCH, "--", &tp]).unwrap();
                let log = s.log(p).unwrap();
                let ours: Vec<String> = log
                    .iter()
                    .map(|v| {
                        let at = chrono::DateTime::parse_from_rfc3339(&v.at).unwrap();
                        format!(
                            "{}\x1f{}\x1f{}\x1f{}",
                            v.version,
                            at.timestamp(),
                            v.author,
                            v.message
                        )
                    })
                    .collect();
                assert_eq!(ours, git.lines().collect::<Vec<_>>(), "{p}");
                let last = s.version(p).unwrap();
                assert_eq!(last.is_some(), s.get(p, None).is_ok(), "{p}");
                assert!(last.is_none_or(|v| v == log[0].version), "{p}");
                for pair in log.windows(2) {
                    let (new, old) = (&pair[0].version, &pair[1].version);
                    let diff = [
                        "diff",
                        "--relative=docs/",
                        "--abbrev=7",
                        old,
                        new,
                        "--",
                        &tp,
                    ];
                    let ours = s.diff(p, None, Some(new)).unwrap();
                    assert_eq!(ours.from.as_ref(), Some(old));
                    assert_eq!(ours.diff, s.git(&diff).unwrap(), "{p} {old} {new}");
                }
            }
            let all = s.log("l").unwrap().remove(0).version;
            let first = s.log("a.md").unwrap().pop().unwrap().version;
            let args = ["diff", "--name-status", "-z", &first, &all, "--", "docs/"];
            let git = s.git(&args).unwrap();
            let ours: String = s
                .diff_paths(&first, &all)
                .unwrap()
                .unwrap()
                .into_iter()
                .map(|(c, p, to)| {
                    assert!(to.is_none());
                    format!("{c}\0docs/{p}\0")
                })
                .collect();
            assert_eq!(ours, git);
        };
        check(&s);
        let list = s.list(None).unwrap();
        assert!(s.maintain(true).unwrap());
        let again = Store::open(&Docs::default(), &dir.path().join("axe.db")).unwrap();
        check(&again);
        assert_eq!(again.list(None).unwrap(), list);
    }

    /// Commits a person merged in with `git` still give every doc a version.
    #[test]
    fn a_store_with_a_merge_is_read() {
        let (_d, s) = store();
        let put = |p: &str, c: &str| {
            s.put(p, &Body::Doc(c.into()), None, "a", "")
                .unwrap()
                .version
        };
        let base = put("a.md", "one\n");
        let side = put("side.md", "s\n");
        s.git(&["update-ref", BRANCH, &base]).unwrap();
        // The branch went back: nothing kept from the other line shows.
        assert_eq!(paths(&s), vec!["a.md"]);
        let main = put("main.md", "m\n");
        let merge = |name: &str| {
            let tree = s
                .git(&["merge-tree", "--write-tree", &main, &side])
                .unwrap();
            let id = ["-c", "user.name=t", "-c", "user.email=t@t"];
            let args = [
                "commit-tree",
                tree.trim(),
                "-p",
                &main,
                "-p",
                &side,
                "-m",
                name,
            ];
            s.git(&[&id[..], &args[..]].concat()).unwrap()
        };
        s.git(&["update-ref", BRANCH, merge("m").trim()]).unwrap();
        let versions: Vec<_> = s
            .list(None)
            .unwrap()
            .into_iter()
            .map(|e| (e.path, e.version))
            .collect();
        let want = [
            ("a.md", base),
            ("main.md", main.clone()),
            ("side.md", side.clone()),
        ];
        assert_eq!(versions, want.map(|(p, v)| (p.to_string(), v)));
        assert_eq!(s.log("side.md").unwrap().len(), 1);
    }
}
