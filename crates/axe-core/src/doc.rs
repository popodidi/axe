//! Doc store: versioned text documents kept by `axe server`, with git as the
//! backend.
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
use std::collections::{BTreeMap, HashMap};
use std::io::Write;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use anyhow::{bail, Context, Result};
use serde::{Deserialize, Serialize};

use crate::config::{self, Docs};

/// Largest doc, in bytes.
pub const MAX_DOC_BYTES: usize = 1024 * 1024;
/// Most files one folder write may hold.
pub const MAX_FOLDER_FILES: usize = 500;
const BRANCH: &str = "refs/heads/main";
const ZERO: &str = "0000000000000000000000000000000000000000";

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
    /// Every doc at one commit ([`Store::list`] with no prefix), kept until
    /// the branch moves; a later commit updates it from the commits since.
    list_cache: Mutex<Option<(String, Arc<Vec<Entry>>)>>,
    /// Current docs and folders already read ([`Store::get`]).
    reads: Mutex<Reads>,
    /// Held while [`Store::get`] runs git: a burst of reads runs one git
    /// process at a time, and reads of one current doc run it once.
    reading: Mutex<()>,
    /// When [`Store::maintain`] last packed the repository.
    last_maintain: Mutex<Option<Instant>>,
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
    /// defaults to `docs.git` next to `db_path`. Fails when `git` is missing.
    pub fn open(cfg: &Docs, db_path: &Path) -> Result<Store> {
        let git_dir = match &cfg.dir {
            Some(d) => config::expand_tilde(d),
            None => db_path
                .parent()
                .unwrap_or_else(|| Path::new("."))
                .join("docs.git"),
        };
        if !git_dir.join("HEAD").is_file() {
            std::fs::create_dir_all(&git_dir)
                .with_context(|| format!("create {}", git_dir.display()))?;
            let out = Command::new("git")
                .args(["init", "--bare", "--quiet"])
                .arg(&git_dir)
                .env_remove("GIT_DIR")
                .output_as(Program::Git)
                .context("run git (is it installed?)")?;
            if !out.status.success() {
                bail!(
                    "git init {}: {}",
                    git_dir.display(),
                    String::from_utf8_lossy(&out.stderr).trim()
                );
            }
        }
        std::fs::create_dir_all(git_dir.join("axe-empty"))?;
        let store = Store {
            git_dir,
            write: Mutex::new(()),
            list_cache: Mutex::new(None),
            reads: Mutex::default(),
            reading: Mutex::new(()),
            last_maintain: Mutex::new(None),
        };
        store.git(&["symbolic-ref", "HEAD", BRANCH], None)?;
        Ok(store)
    }

    fn cmd(&self, args: &[&str]) -> Command {
        let mut c = Command::new("git");
        c.arg("--git-dir")
            .arg(&self.git_dir)
            .args(["-c", "core.quotePath=false", "-c", "safe.directory=*"])
            .args(args)
            .env_remove("GIT_DIR")
            .env_remove("GIT_WORK_TREE")
            .env_remove("GIT_INDEX_FILE")
            .env("GIT_CONFIG_NOSYSTEM", "1")
            .stdin(Stdio::null());
        c
    }

    /// Runs git and returns stdout; `input` goes to stdin.
    fn git(&self, args: &[&str], input: Option<&[u8]>) -> Result<String> {
        self.run(self.cmd(args), args, input)
    }

    fn run(&self, mut c: Command, args: &[&str], input: Option<&[u8]>) -> Result<String> {
        c.stdout(Stdio::piped()).stderr(Stdio::piped());
        if input.is_some() {
            c.stdin(Stdio::piped());
        }
        let mut child = c.spawn_as(Program::Git).context("run git")?;
        if let Some(bytes) = input {
            let mut stdin = child.stdin.take().context("git stdin")?;
            stdin.write_all(bytes)?;
        }
        let out = child.wait_with_output()?;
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
        // its refs (`gc`) there is none until the next write: ask git then.
        if let Ok(id) = std::fs::read_to_string(self.git_dir.join(BRANCH)) {
            let id = id.trim();
            if id.len() == 40 && id.bytes().all(|b| b.is_ascii_hexdigit()) {
                return Ok(Some(id.to_string()));
            }
        }
        let out = self
            .cmd(&["rev-parse", "--verify", "--quiet", BRANCH])
            .output_as(Program::Git)
            .context("run git")?;
        let s = String::from_utf8_lossy(&out.stdout).trim().to_string();
        Ok((out.status.success() && !s.is_empty()).then_some(s))
    }

    /// Resolves a version to its full commit id (404 when unknown).
    fn resolve(&self, v: &str) -> Result<String> {
        check_version(v)?;
        let out = self
            .cmd(&[
                "rev-parse",
                "--verify",
                "--quiet",
                &format!("{v}^{{commit}}"),
            ])
            .output_as(Program::Git)
            .context("run git")?;
        let s = String::from_utf8_lossy(&out.stdout).trim().to_string();
        if !out.status.success() || s.is_empty() {
            bail!("version {v} not found");
        }
        Ok(s)
    }

    /// What `docs/<path>` is at `commit`: a blob, a tree, or nothing.
    fn kind_at(&self, commit: &str, tree_path: &str) -> Result<Option<&'static str>> {
        Ok(self.object_at(commit, tree_path)?.map(|(kind, _)| kind))
    }

    /// [`Store::kind_at`] with the git object id of its content.
    fn object_at(&self, commit: &str, tree_path: &str) -> Result<Option<(&'static str, String)>> {
        let out = self.git(&["ls-tree", commit, "--", tree_path], None)?;
        let mut words = out.split_whitespace().skip(1);
        let kind = match words.next() {
            Some("blob") => "doc",
            Some("tree") => "folder",
            _ => return Ok(None),
        };
        Ok(words.next().map(|id| (kind, id.to_string())))
    }

    /// The last commit at or before `at` that changed `tree_path`.
    fn last_change(&self, at: &str, tree_path: &str) -> Result<Option<String>> {
        let out = self.git(&["log", "-1", "--format=%H", at, "--", tree_path], None)?;
        Ok(Some(out.trim().to_string()).filter(|s| !s.is_empty()))
    }

    /// The current version of a doc or folder; `None` when it does not exist.
    pub fn version(&self, path: &str) -> Result<Option<String>> {
        let path = check_path(path)?;
        let Some(head) = self.head()? else {
            return Ok(None);
        };
        let tp = format!("docs/{path}");
        if self.kind_at(&head, &tp)?.is_none() {
            return Ok(None);
        }
        self.last_change(&head, &tp)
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
            Some(h) if self.kind_at(h, &tp)?.is_some() => self.last_change(h, &tp)?,
            _ => None,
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
        if let Some(h) = &head {
            // A doc's ancestor folders must not be docs themselves.
            let mut anc = String::from("docs");
            for seg in path.split('/').take(path.split('/').count() - 1) {
                anc = format!("{anc}/{seg}");
                if self.kind_at(h, &anc)? == Some("doc") {
                    return invalid(format!(
                        "{} is a doc, not a folder",
                        anc.trim_start_matches("docs/")
                    ));
                }
            }
        }
        let commit = self.commit(head.as_deref(), author, message, |idx| {
            // Replace whatever is at the path: a doc, or a folder's files.
            let old = idx.git(&["ls-files", "-z", "--", &tp], None)?;
            for f in old.split('\0').filter(|f| !f.is_empty()) {
                idx.git(&["update-index", "--force-remove", "--", f], None)?;
            }
            for (p, c) in &files {
                let blob = idx.git(&["hash-object", "-w", "--stdin"], Some(c.as_bytes()))?;
                idx.git(
                    &[
                        "update-index",
                        "--add",
                        "--cacheinfo",
                        &format!("100644,{},{p}", blob.trim()),
                    ],
                    None,
                )?;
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

    /// Builds a commit on `head` from an index `edit` changes and moves the
    /// branch to it (compare-and-swap on `head`). `None` when the tree did
    /// not change. Callers hold the write lock.
    fn commit(
        &self,
        head: Option<&str>,
        author: &str,
        message: &str,
        edit: impl FnOnce(&Index) -> Result<()>,
    ) -> Result<Option<String>> {
        let idx = Index {
            store: self,
            file: self
                .git_dir
                .join(format!("axe-index-{}", uuid::Uuid::new_v4().simple())),
        };
        let result = self.commit_with(&idx, head, author, message, edit);
        let _ = std::fs::remove_file(&idx.file);
        result
    }

    fn commit_with(
        &self,
        idx: &Index,
        head: Option<&str>,
        author: &str,
        message: &str,
        edit: impl FnOnce(&Index) -> Result<()>,
    ) -> Result<Option<String>> {
        match head {
            Some(h) => idx.git(&["read-tree", h], None)?,
            None => idx.git(&["read-tree", "--empty"], None)?,
        };
        edit(idx)?;
        let tree = idx.git(&["write-tree"], None)?.trim().to_string();
        if let Some(h) = head {
            let old = self.git(&["rev-parse", &format!("{h}^{{tree}}")], None)?;
            if old.trim() == tree {
                return Ok(None);
            }
        }
        let author = if author.trim().is_empty() {
            "human"
        } else {
            author.trim()
        };
        let message = if message.trim().is_empty() {
            "update"
        } else {
            message.trim()
        };
        let mut args = vec!["commit-tree", tree.as_str()];
        if let Some(h) = head {
            args.extend(["-p", h]);
        }
        let mut c = self.cmd(&args);
        let email = format!("{}@axe", author.replace(|c: char| c.is_whitespace(), "-"));
        c.env("GIT_AUTHOR_NAME", author)
            .env("GIT_AUTHOR_EMAIL", &email)
            .env("GIT_COMMITTER_NAME", author)
            .env("GIT_COMMITTER_EMAIL", &email);
        let commit = self
            .run(c, &args, Some(message.as_bytes()))?
            .trim()
            .to_string();
        self.git(&["update-ref", BRANCH, &commit, head.unwrap_or(ZERO)], None)
            .context("the docs branch moved during the write; retry")?;
        Ok(Some(commit))
    }

    /// A doc or folder at `version` (default: the current one, which costs no
    /// git process once read, until the next write).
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

    /// The doc or folder `path` (checked) at commit `at`, from git.
    fn get_at(&self, path: String, at: &str) -> Result<Got> {
        let tp = format!("docs/{path}");
        let not_found = || anyhow::anyhow!("doc {path} not found");
        let (kind, object) = self.object_at(at, &tp)?.ok_or_else(not_found)?;
        let ver = self.last_change(at, &tp)?.ok_or_else(not_found)?;
        if kind == "doc" {
            let content = self.git(&["show", &format!("{at}:{tp}")], None)?;
            return Ok(Got {
                path,
                version: ver,
                object,
                kind,
                content: Some(content),
                files: None,
            });
        }
        let list = self.git(&["ls-tree", "-r", "-z", "--name-only", at, "--", &tp], None)?;
        let names: Vec<String> = list
            .split('\0')
            .filter_map(|f| f.strip_prefix("docs/"))
            .map(String::from)
            .collect();
        let dir = format!("{path}/");
        let files = self
            .read_prefixes_at(at, &names, usize::MAX)?
            .into_iter()
            .map(|(f, content)| File {
                path: f.strip_prefix(&dir).unwrap_or(&f).to_string(),
                content,
            })
            .collect();
        Ok(Got {
            path,
            version: ver,
            object,
            kind,
            content: None,
            files: Some(files),
        })
    }

    /// Every version of a doc or folder, newest first.
    pub fn log(&self, path: &str) -> Result<Vec<Version>> {
        let path = check_path(path)?;
        let Some(head) = self.head()? else {
            bail!("doc {path} not found");
        };
        let out = self.git(
            &[
                "log",
                "--format=%H%x1f%cI%x1f%an%x1f%s%x1e",
                &head,
                "--",
                &format!("docs/{path}"),
            ],
            None,
        )?;
        let v: Vec<Version> = out
            .split('\x1e')
            .filter_map(|r| {
                let mut f = r.trim_start_matches('\n').split('\x1f');
                Some(Version {
                    version: f.next().filter(|s| !s.is_empty())?.to_string(),
                    at: f.next()?.to_string(),
                    author: f.next()?.to_string(),
                    message: f.next()?.trim_end().to_string(),
                })
            })
            .collect();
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
                let out = self.git(&["log", "-2", "--format=%H", &to, "--", &tp], None)?;
                out.lines().nth(1).map(String::from)
            }
        };
        // The empty tree stands in for "before the first version".
        let empty = self.git(&["hash-object", "-t", "tree", "--stdin"], Some(b""))?;
        let a = from.clone().unwrap_or_else(|| empty.trim().to_string());
        let diff = self.git(
            &[
                "diff",
                "--no-color",
                "--no-ext-diff",
                "--relative=docs/",
                &a,
                &to,
                "--",
                &tp,
            ],
            None,
        )?;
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
        if !self.is_ancestor(from, to)? {
            return Ok(None);
        }
        let raw = self.git(
            &["diff", "--name-status", "-z", from, to, "--", "docs/"],
            None,
        )?;
        let mut parts = raw.split('\0').peekable();
        let mut out = Vec::new();
        while let Some(status) = parts.next() {
            if status.is_empty() {
                continue;
            }
            let code = status.chars().next().unwrap_or('M');
            if code == 'R' || code == 'C' {
                let Some(old_p) = parts.next() else { break };
                let Some(new_p) = parts.next() else { break };
                let old_clean = old_p.strip_prefix("docs/").unwrap_or(old_p).to_string();
                let new_clean = new_p.strip_prefix("docs/").unwrap_or(new_p).to_string();
                out.push((code, old_clean, Some(new_clean)));
            } else {
                let Some(p) = parts.next() else { break };
                let clean = p.strip_prefix("docs/").unwrap_or(p).to_string();
                out.push((code, clean, None));
            }
        }
        Ok(Some(out))
    }

    /// Reads up to `max_bytes` from each doc at `head` in one `git cat-file --batch`
    /// pass (bounded memory and O(1) process spawns for metadata indexing).
    pub fn read_prefixes_at(
        &self,
        head: &str,
        paths: &[String],
        max_bytes: usize,
    ) -> Result<BTreeMap<String, String>> {
        use std::io::{BufRead, BufReader, Read};

        let mut out = BTreeMap::new();
        if paths.is_empty() {
            return Ok(out);
        }
        let mut c = self.cmd(&["cat-file", "--batch"]);
        c.stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped());
        let mut child = c
            .spawn_as(Program::Git)
            .context("run git cat-file --batch")?;
        let mut stdin = child.stdin.take().context("git cat-file stdin")?;
        let specs: Vec<String> = paths.iter().map(|p| format!("{head}:docs/{p}\n")).collect();
        let writer = std::thread::spawn(move || -> std::io::Result<()> {
            for s in specs {
                stdin.write_all(s.as_bytes())?;
            }
            Ok(())
        });

        let stdout = child.stdout.take().context("git cat-file stdout")?;
        let mut reader = BufReader::new(stdout);
        let mut header_line = String::new();
        for path in paths {
            header_line.clear();
            if reader.read_line(&mut header_line)? == 0 {
                break;
            }
            let trimmed = header_line.trim_end_matches(['\r', '\n']);
            if trimmed.ends_with(" missing") {
                continue;
            }
            let size: usize = trimmed
                .split_whitespace()
                .nth(2)
                .and_then(|s| s.parse().ok())
                .unwrap_or(0);
            let to_read = size.min(max_bytes);
            let mut buf = vec![0u8; to_read];
            if to_read > 0 {
                reader.read_exact(&mut buf)?;
            }
            let mut rem = size.saturating_sub(to_read);
            let mut discard = [0u8; 4096];
            while rem > 0 {
                let n = rem.min(discard.len());
                reader.read_exact(&mut discard[..n])?;
                rem -= n;
            }
            // Consume trailing newline after blob payload.
            let mut nl = [0u8; 1];
            let _ = reader.read_exact(&mut nl);
            let text = String::from_utf8_lossy(&buf).into_owned();
            out.insert(path.clone(), text);
        }

        let _ = writer.join();
        let status = child.wait()?;
        if !status.success() {
            bail!("git cat-file --batch exited with {status}");
        }
        Ok(out)
    }

    /// The content of the doc (a file) at `path` in the current commit;
    /// `None` when there is no such file.
    pub fn read(&self, path: &str) -> Result<Option<String>> {
        let path = check_path(path)?;
        let Some(head) = self.head()? else {
            return Ok(None);
        };
        if self.kind_at(&head, &format!("docs/{path}"))? != Some("doc") {
            return Ok(None);
        }
        Ok(Some(
            self.git(&["show", &format!("{head}:docs/{path}")], None)?,
        ))
    }

    /// Current docs (files) under `prefix`, with each one's version and time.
    ///
    /// The whole list is cached by commit: a read at the cached commit costs
    /// nothing, and after a write it is brought up to date from the commits
    /// since (not a walk of all history). A prefix read filters the cached
    /// list when it is current and reads git for the prefix alone otherwise.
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
        let Some(p) = prefix else {
            return Ok(self.list_all(&head)?.as_ref().clone());
        };
        let cached = self.list_cache.lock().unwrap_or_else(|e| e.into_inner());
        if let Some((_, all)) = cached.as_ref().filter(|(h, _)| *h == head) {
            let dir = format!("{p}/");
            return Ok(all
                .iter()
                .filter(|e| e.path == p || e.path.starts_with(&dir))
                .cloned()
                .collect());
        }
        drop(cached);
        self.list_walk(&head, &format!("docs/{p}"), None)
    }

    /// Every doc at `head`, from the cache when it is at `head`.
    fn list_all(&self, head: &str) -> Result<Arc<Vec<Entry>>> {
        let prev = self
            .list_cache
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .clone();
        let all = match prev {
            Some((h, all)) if h == head => return Ok(all),
            // Linear history: the old list plus the commits since it.
            Some((h, all)) if self.is_ancestor(&h, head)? => {
                self.list_walk(head, "docs", Some((&h, &all)))?
            }
            _ => self.list_walk(head, "docs", None)?,
        };
        let all = Arc::new(all);
        let mut cache = self.list_cache.lock().unwrap_or_else(|e| e.into_inner());
        *cache = Some((head.to_string(), Arc::clone(&all)));
        Ok(all)
    }

    fn is_ancestor(&self, a: &str, b: &str) -> Result<bool> {
        let st = self
            .cmd(&["merge-base", "--is-ancestor", a, b])
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .status_as(Program::Git)
            .context("run git")?;
        Ok(st.success())
    }

    /// The docs under tree path `tp` at `head`, each with the newest commit
    /// that names it. With `since` (an ancestor commit and its full list),
    /// only the commits after it are walked; a doc they do not name keeps
    /// its version from that list (a doc in neither falls back to a full
    /// walk).
    fn list_walk(
        &self,
        head: &str,
        tp: &str,
        since: Option<(&str, &[Entry])>,
    ) -> Result<Vec<Entry>> {
        let tree = self.git(&["ls-tree", "-r", "-z", "--long", head, "--", tp], None)?;
        let mut sizes = BTreeMap::new();
        for line in tree.split('\0').filter(|l| !l.is_empty()) {
            let Some((meta, name)) = line.split_once('\t') else {
                continue;
            };
            let size = meta
                .split_whitespace()
                .nth(3)
                .and_then(|s| s.parse().ok())
                .unwrap_or(0);
            sizes.insert(name.to_string(), size);
        }
        // One pass over history: the newest commit naming a file is its version.
        let range = match since {
            Some((from, _)) => format!("{from}..{head}"),
            None => head.to_string(),
        };
        let log = self.git(
            &[
                "log",
                "-z",
                "--name-only",
                "--format=%x1e%H%x1f%cI",
                &range,
                "--",
                tp,
            ],
            None,
        )?;
        let mut seen: BTreeMap<String, (String, String)> = BTreeMap::new();
        for rec in log.split('\x1e').filter(|r| !r.is_empty()) {
            let mut parts = rec.split('\0');
            let header = parts.next().unwrap_or("");
            let (h, at) = header.trim().split_once('\x1f').unwrap_or((header, ""));
            for name in parts.map(|n| n.trim_start_matches('\n')) {
                if sizes.contains_key(name) && !seen.contains_key(name) {
                    seen.insert(name.to_string(), (h.to_string(), at.to_string()));
                }
            }
        }
        if let Some((_, old)) = since {
            for e in old {
                let name = format!("docs/{}", e.path);
                if sizes.contains_key(&name) && !seen.contains_key(&name) {
                    seen.insert(name, (e.version.clone(), e.updated_at.clone()));
                }
            }
            if sizes.keys().any(|n| !seen.contains_key(n)) {
                return self.list_walk(head, tp, None);
            }
        }
        Ok(sizes
            .into_iter()
            .map(|(name, size)| {
                let (version, updated_at) = seen.remove(&name).unwrap_or_default();
                Entry {
                    path: name.trim_start_matches("docs/").to_string(),
                    size,
                    version,
                    updated_at,
                }
            })
            .collect())
    }

    /// Packs the repository when [`MAINTAIN_EVERY`] has passed since the
    /// last pack (or `force`): loose objects into a pack (`repack -d`),
    /// packs merged when there are many (`gc --auto`), and a commit graph
    /// with changed-path filters, so history walks (`list`, `log`, a doc's
    /// version) read packs instead of thousands of loose objects. Doc writes
    /// use plumbing, which never packs on its own. Holds the write lock.
    /// Returns whether it ran.
    pub fn maintain(&self, force: bool) -> Result<bool> {
        {
            let mut last = self.last_maintain.lock().unwrap_or_else(|e| e.into_inner());
            if !force && last.is_some_and(|t| t.elapsed() < MAINTAIN_EVERY) {
                return Ok(false);
            }
            *last = Some(Instant::now());
        }
        let _guard = self.write.lock().unwrap_or_else(|e| e.into_inner());
        if self.head()?.is_none() {
            return Ok(false);
        }
        self.git(&["repack", "-d", "-q"], None)?;
        self.git(&["gc", "--auto", "--quiet"], None)?;
        self.git(
            &[
                "commit-graph",
                "write",
                "--reachable",
                "--changed-paths",
                "--no-progress",
            ],
            None,
        )?;
        Ok(true)
    }

    /// Attachments of one scope, or of every scope.
    pub fn attachments(&self, scope: Option<&Scope>) -> Result<Vec<Attachment>> {
        let Some(head) = self.head()? else {
            return Ok(Vec::new());
        };
        let where_ = scope.map_or_else(|| "attach".to_string(), Scope::file);
        let names = self.git(
            &["ls-tree", "-r", "-z", "--name-only", &head, "--", &where_],
            None,
        )?;
        // Every doc and folder with its object id, once, rather than one
        // `ls-tree` per attachment.
        let tree = self.git(&["ls-tree", "-r", "-t", "-z", &head, "--", "docs"], None)?;
        let present: std::collections::HashMap<&str, &str> = tree
            .split('\0')
            .filter_map(|f| {
                // `<mode> <type> <object>\t<path>`
                let (meta, path) = f.split_once('\t')?;
                Some((path.strip_prefix("docs/")?, meta.rsplit(' ').next()?))
            })
            .collect();
        let mut out = Vec::new();
        for f in names.split('\0').filter(|f| !f.is_empty()) {
            let Some(s) = Scope::from_file(f) else {
                continue;
            };
            if scope.is_some_and(|want| *want != s) {
                continue;
            }
            for p in self.attach_list(&head, f)? {
                let object = present.get(p.as_str()).map(|o| o.to_string());
                out.push(Attachment {
                    scope: s.to_string(),
                    path: p,
                    exists: object.is_some(),
                    object,
                });
            }
        }
        Ok(out)
    }

    fn attach_list(&self, head: &str, file: &str) -> Result<Vec<String>> {
        let content = self.git(&["show", &format!("{head}:{file}")], None)?;
        Ok(content
            .lines()
            .map(str::trim)
            .filter(|l| !l.is_empty())
            .map(String::from)
            .collect())
    }

    /// Attaches (`on`) or detaches a doc or folder to a scope. Attaching
    /// needs the path to exist; detaching needs the attachment to exist.
    pub fn attach(&self, path: &str, scope: &Scope, on: bool, author: &str) -> Result<Attached> {
        let path = check_path(path)?;
        let _guard = self.write.lock().unwrap_or_else(|e| e.into_inner());
        let head = self.head()?;
        let file = scope.file();
        let mut list = match &head {
            Some(h) if self.kind_at(h, &file)? == Some("doc") => self.attach_list(h, &file)?,
            _ => Vec::new(),
        };
        let had = list.contains(&path);
        if on {
            let exists = match &head {
                Some(h) => self.kind_at(h, &format!("docs/{path}"))?.is_some(),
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
            self.commit(head.as_deref(), author, &msg, |idx| {
                if list.is_empty() {
                    idx.git(&["update-index", "--force-remove", "--", &file], None)?;
                    return Ok(());
                }
                let body = format!("{}\n", list.join("\n"));
                let blob = idx.git(&["hash-object", "-w", "--stdin"], Some(body.as_bytes()))?;
                idx.git(
                    &[
                        "update-index",
                        "--add",
                        "--cacheinfo",
                        &format!("100644,{},{file}", blob.trim()),
                    ],
                    None,
                )?;
                Ok(())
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
        if self.kind_at(&head, &tp)?.is_none() {
            return Err(not_found());
        }
        let previous = self.last_change(&head, &tp)?.ok_or_else(not_found)?;
        let files: Vec<String> = self
            .git(
                &["ls-tree", "-r", "-z", "--name-only", &head, "--", &tp],
                None,
            )?
            .split('\0')
            .filter(|f| !f.is_empty())
            .map(|f| f.trim_start_matches("docs/").to_string())
            .collect();
        // Attachments per scope file, split into those the removal covers
        // (at or under the path) and attached folders holding the path.
        let under = format!("{path}/");
        // Scope files the removal changes, with what they keep.
        let mut keep: Vec<(String, Vec<String>)> = Vec::new();
        let (mut attached, mut inside) = (Vec::new(), Vec::new());
        let names = self.git(
            &["ls-tree", "-r", "-z", "--name-only", &head, "--", "attach"],
            None,
        )?;
        for f in names.split('\0').filter(|f| !f.is_empty()) {
            let Some(scope) = Scope::from_file(f) else {
                continue;
            };
            let list = self.attach_list(&head, f)?;
            let before = list.len();
            let mut rest = Vec::new();
            for p in list {
                let covered = p == path || p.starts_with(&under);
                if covered || path.starts_with(&format!("{p}/")) {
                    let a = Attachment {
                        scope: scope.to_string(),
                        exists: self.kind_at(&head, &format!("docs/{p}"))?.is_some(),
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
                keep.push((f.to_string(), rest));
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
        let commit = self
            .commit(Some(&head), author, &msg, |idx| {
                for f in &files {
                    idx.git(
                        &["update-index", "--force-remove", "--", &format!("docs/{f}")],
                        None,
                    )?;
                }
                for (file, list) in &keep {
                    if list.is_empty() {
                        idx.git(&["update-index", "--force-remove", "--", file], None)?;
                        continue;
                    }
                    let body = format!("{}\n", list.join("\n"));
                    let blob = idx.git(&["hash-object", "-w", "--stdin"], Some(body.as_bytes()))?;
                    idx.git(
                        &[
                            "update-index",
                            "--add",
                            "--cacheinfo",
                            &format!("100644,{},{file}", blob.trim()),
                        ],
                        None,
                    )?;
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
        if self.kind_at(&head, &old_file)? != Some("doc") {
            return Ok(Vec::new());
        }
        let moved = self.attach_list(&head, &old_file)?;
        let mut list = match self.kind_at(&head, &new_file)? {
            Some("doc") => self.attach_list(&head, &new_file)?,
            _ => Vec::new(),
        };
        list.extend(moved.iter().cloned());
        list.sort();
        list.dedup();
        let msg = format!("move attachments of {from} to {to}");
        self.commit(Some(&head), author, &msg, |idx| {
            idx.git(&["update-index", "--force-remove", "--", &old_file], None)?;
            let body = format!("{}\n", list.join("\n"));
            let blob = idx.git(&["hash-object", "-w", "--stdin"], Some(body.as_bytes()))?;
            idx.git(
                &[
                    "update-index",
                    "--add",
                    "--cacheinfo",
                    &format!("100644,{},{new_file}", blob.trim()),
                ],
                None,
            )?;
            Ok(())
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
        if self.kind_at(&head, &format!("docs/{new}"))?.is_some() {
            return invalid(format!(
                "docs under {new}/ already exist; pick another name"
            ));
        }
        if self.kind_at(&head, &to_scope.file())?.is_some() {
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
        // (mode, blob, path under docs/) of every file under docs/<old>.
        let tree = self.git(
            &["ls-tree", "-r", "-z", &head, "--", &format!("docs/{old}")],
            None,
        )?;
        let mut files = Vec::new();
        for line in tree.split('\0').filter(|l| !l.is_empty()) {
            let Some((meta, name)) = line.split_once('\t') else {
                continue;
            };
            let Some(path) = name.strip_prefix("docs/").filter(|p| moved(p).is_some()) else {
                continue;
            };
            let mut m = meta.split_whitespace();
            let (mode, blob) = (m.next().unwrap_or("100644"), m.nth(1).unwrap_or(""));
            files.push((mode.to_string(), blob.to_string(), path.to_string()));
        }
        // Scope files to rewrite: (old file, new file, new list).
        let mut lists: Vec<(String, String, Vec<String>)> = Vec::new();
        let mut plan = PrefixMove {
            docs: files.iter().map(|f| f.2.clone()).collect(),
            ..Default::default()
        };
        let names = self.git(
            &["ls-tree", "-r", "-z", "--name-only", &head, "--", "attach"],
            None,
        )?;
        for f in names.split('\0').filter(|f| !f.is_empty()) {
            let Some(scope) = Scope::from_file(f) else {
                continue;
            };
            let list = self.attach_list(&head, f)?;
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
                lists.push((f.to_string(), to_scope.file(), out));
            } else if changed {
                lists.push((f.to_string(), f.to_string(), out));
            }
        }
        if !apply || plan.is_empty() {
            return Ok(plan);
        }
        let msg = format!("rename label {old} to {new}");
        plan.version = self.commit(Some(&head), author, &msg, |idx| {
            for (mode, blob, path) in &files {
                idx.git(
                    &[
                        "update-index",
                        "--force-remove",
                        "--",
                        &format!("docs/{path}"),
                    ],
                    None,
                )?;
                let to = moved(path).expect("filtered above");
                idx.git(
                    &[
                        "update-index",
                        "--add",
                        "--cacheinfo",
                        &format!("{mode},{blob},docs/{to}"),
                    ],
                    None,
                )?;
            }
            for (from_file, to_file, list) in &lists {
                idx.git(&["update-index", "--force-remove", "--", from_file], None)?;
                if list.is_empty() {
                    continue;
                }
                let body = format!("{}\n", list.join("\n"));
                let blob = idx.git(&["hash-object", "-w", "--stdin"], Some(body.as_bytes()))?;
                idx.git(
                    &[
                        "update-index",
                        "--add",
                        "--cacheinfo",
                        &format!("100644,{},{to_file}", blob.trim()),
                    ],
                    None,
                )?;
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

/// A temporary index over the store's repository.
struct Index<'a> {
    store: &'a Store,
    file: PathBuf,
}

impl Index<'_> {
    fn git(&self, args: &[&str], input: Option<&[u8]>) -> Result<String> {
        let mut c = self.store.cmd(args);
        // update-index wants a work tree; it never touches its files here.
        c.env("GIT_INDEX_FILE", &self.file)
            .env("GIT_WORK_TREE", self.store.git_dir.join("axe-empty"));
        self.store.run(c, args, input)
    }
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
            s.git(&["rev-parse", &format!("{}^", r.version)], None)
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

    /// The full list as a fresh store (no cache) would compute it.
    fn uncached(s: &Store, prefix: Option<&str>) -> Vec<Entry> {
        let head = s.head().unwrap().unwrap();
        let tp = prefix.map_or("docs".to_string(), |p| format!("docs/{p}"));
        s.list_walk(&head, &tp, None).unwrap()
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
        // Read again with no objects to read: nothing asks git.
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
        s.git(&["pack-refs", "--all"], None).unwrap();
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
        let objects = s.git(&["count-objects", "-v"], None).unwrap();
        assert!(objects.lines().any(|l| l == "count: 0"), "{objects}");
        assert!(s.git_dir.join("objects/info/commit-graph").is_file());
        *s.list_cache.lock().unwrap() = None;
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
        s.commit(head.as_deref(), "a", "stale", |idx| {
            let blob = idx.git(
                &["hash-object", "-w", "--stdin"],
                Some(b"gone.md\nd/a.md\n"),
            )?;
            idx.git(
                &[
                    "update-index",
                    "--add",
                    "--cacheinfo",
                    &format!("100644,{},attach/repo/r", blob.trim()),
                ],
                None,
            )?;
            Ok(())
        })
        .unwrap();
        let got: Vec<(String, String, bool)> = s
            .attachments(None)
            .unwrap()
            .into_iter()
            .map(|a| (a.scope, a.path, a.exists))
            .collect();
        // The per-attachment `kind_at` it replaced gives the same answers.
        let head = s.head().unwrap().unwrap();
        for (_, p, exists) in &got {
            assert_eq!(
                *exists,
                s.kind_at(&head, &format!("docs/{p}")).unwrap().is_some(),
                "{p}"
            );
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
}
