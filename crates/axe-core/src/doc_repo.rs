//! The doc store's git repository ([`crate::doc`]), read and written inside
//! this process (libgit2), so the store needs no `git` program: a new Mac has
//! none. The repository is a plain bare one that `git` and older axe versions
//! read and write too.

use std::collections::{BTreeMap, BTreeSet};
use std::path::Path;
use std::sync::Once;

use anyhow::{Context, Result};
use git2::{
    Commit, DiffFindOptions, DiffFormat, DiffOptions, ErrorCode, Index, IndexEntry, IndexTime,
    ObjectType, Oid, Repository, RepositoryInitOptions, Signature, Tree,
};

/// The mode of a doc in a tree.
pub const FILE: u32 = 0o100_644;

/// Most bytes of commits and folder lists libgit2 keeps in memory, all open
/// repositories together. Its own limit is 256 MiB: one read of a long
/// history filled tens of MiB, and the allocator kept them afterwards (task
/// 7154). The history is as fast to read with this.
const OBJECT_CACHE_BYTES: isize = 2 * 1024 * 1024;

/// Opened for each operation: it sees what `git` packed or another process
/// wrote since, and keeps no memory between them.
pub struct Repo(Repository);

/// A doc or folder in a commit's tree.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Node {
    /// From the tree's root.
    pub path: String,
    pub mode: u32,
    pub object: String,
    pub folder: bool,
}

/// The process's libgit2 settings: like the `git` calls it replaced, any
/// owner of the folder is fine (a volume's files can have another), and no
/// user or system git config changes what the store does.
fn setup() {
    static ONCE: Once = Once::new();
    ONCE.call_once(|| {
        use git2::{opts, ConfigLevel};
        // SAFETY: these set libgit2's globals. Only this module uses libgit2,
        // and every use of it goes through here first.
        unsafe {
            let _ = opts::set_verify_owner_validation(false);
            let _ = opts::set_cache_max_size(OBJECT_CACHE_BYTES);
            for level in [ConfigLevel::System, ConfigLevel::Global, ConfigLevel::XDG] {
                let _ = opts::set_search_path(level, "");
            }
        }
    });
}

fn oid(id: &str) -> Result<Oid> {
    Oid::from_str(id).with_context(|| format!("invalid object id {id:?}"))
}

/// What an entry holds, to compare: its object and mode.
type Held = Option<(Oid, i32)>;

fn held(tree: &Tree, path: &str) -> Result<Held> {
    match tree.get_path(Path::new(path)) {
        Ok(e) => Ok(Some((e.id(), e.filemode()))),
        Err(e) if e.code() == ErrorCode::NotFound => Ok(None),
        Err(e) => Err(e.into()),
    }
}

/// The commit's time, RFC 3339 with the offset it was made in.
pub fn time(c: &Commit) -> String {
    let t = c.time();
    chrono::FixedOffset::east_opt(t.offset_minutes() * 60)
        .and_then(|z| {
            let at = chrono::DateTime::from_timestamp(t.seconds(), 0)?;
            Some(at.with_timezone(&z).to_rfc3339())
        })
        .unwrap_or_default()
}

impl Repo {
    pub fn open(dir: &Path) -> Result<Repo> {
        setup();
        let repo = Repository::open_bare(dir)
            .with_context(|| format!("open the doc store {}", dir.display()))?;
        Ok(Repo(repo))
    }

    pub fn init(dir: &Path) -> Result<()> {
        setup();
        let mut opts = RepositoryInitOptions::new();
        opts.bare(true).mkpath(true).external_template(false);
        Repository::init_opts(dir, &opts)
            .with_context(|| format!("create the doc store {}", dir.display()))?;
        Ok(())
    }

    /// Makes `branch` the repository's own, which need not exist yet.
    pub fn set_head(&self, branch: &str) -> Result<()> {
        self.0.reference_symbolic("HEAD", branch, true, "")?;
        Ok(())
    }

    /// The commit `branch` is at; `None` before the first one.
    pub fn head(&self, branch: &str) -> Result<Option<String>> {
        match self.0.refname_to_id(branch) {
            Ok(id) => Ok(Some(id.to_string())),
            Err(e) if e.code() == ErrorCode::NotFound => Ok(None),
            Err(e) => Err(e.into()),
        }
    }

    /// The full id of the commit `prefix` starts, when there is exactly one.
    pub fn commit_id(&self, prefix: &str, head: Option<&str>) -> Result<Option<String>> {
        match self.0.find_commit_by_prefix(prefix) {
            Ok(c) => Ok(Some(c.id().to_string())),
            // Other objects share the prefix: look at the commits alone.
            Err(e) if e.code() == ErrorCode::Ambiguous => {
                let (mut walk, prefix) = (self.0.revwalk()?, prefix.to_ascii_lowercase());
                if let Some(h) = head {
                    walk.push(oid(h)?)?;
                }
                let mut found = Vec::new();
                for id in walk {
                    let id = id?.to_string();
                    if id.starts_with(&prefix) {
                        found.push(id);
                    }
                }
                Ok(found.pop().filter(|_| found.is_empty()))
            }
            Err(e) if e.code() == ErrorCode::NotFound => Ok(None),
            Err(e) => Err(e.into()),
        }
    }

    /// Whether commit `a` is `b` or before it; false when either is unknown.
    pub fn is_ancestor(&self, a: &str, b: &str) -> Result<bool> {
        let known = |id: &str| {
            let id = Oid::from_str(id).ok()?;
            self.0.find_commit(id).ok().map(|c| c.id())
        };
        match (known(a), known(b)) {
            (Some(a), Some(b)) => Ok(a == b || self.0.graph_descendant_of(b, a)?),
            _ => Ok(false),
        }
    }

    fn commit_at(&self, id: &str) -> Result<Commit<'_>> {
        Ok(self.0.find_commit(oid(id)?)?)
    }

    /// The folder `path` in `tree`; `None` when it holds no such folder.
    fn subtree(&self, tree: &Tree, path: &str) -> Result<Option<Tree<'_>>> {
        match held(tree, path)? {
            Some((id, 0o040_000)) => Ok(Some(self.0.find_tree(id)?)),
            _ => Ok(None),
        }
    }

    /// The doc or folder at `path` in `commit`.
    pub fn node(&self, commit: &str, path: &str) -> Result<Option<Node>> {
        let tree = self.commit_at(commit)?.tree()?;
        Ok(held(&tree, path)?.map(|(id, mode)| Node {
            path: path.to_string(),
            mode: mode as u32,
            object: id.to_string(),
            folder: mode == 0o040_000,
        }))
    }

    /// Every file at or under `path` in `commit`, in path order; with
    /// `folders`, the folders under it too.
    pub fn nodes(&self, commit: &str, path: &str, folders: bool) -> Result<Vec<Node>> {
        let mut out = Vec::new();
        match self.node(commit, path)? {
            Some(n) if n.folder => {
                let tree = self.0.find_tree(oid(&n.object)?)?;
                self.collect(&tree, path, folders, &mut out)?;
            }
            Some(n) => out.push(n),
            None => {}
        }
        Ok(out)
    }

    fn collect(&self, tree: &Tree, at: &str, folders: bool, out: &mut Vec<Node>) -> Result<()> {
        for e in tree.iter() {
            let node = Node {
                path: format!("{at}/{}", String::from_utf8_lossy(e.name_bytes())),
                mode: e.filemode() as u32,
                object: e.id().to_string(),
                folder: e.kind() == Some(ObjectType::Tree),
            };
            if !node.folder {
                out.push(node);
                continue;
            }
            let path = node.path.clone();
            if folders {
                out.push(node);
            }
            self.collect(&self.0.find_tree(e.id())?, &path, folders, out)?;
        }
        Ok(())
    }

    /// The text of file object `id`, at most its first `max` bytes.
    pub fn text(&self, id: &str, max: usize) -> Result<String> {
        let blob = self.0.find_blob(oid(id)?)?;
        let bytes = blob.content();
        Ok(String::from_utf8_lossy(&bytes[..bytes.len().min(max)]).into_owned())
    }

    /// The bytes file object `id` holds.
    pub fn size(&self, id: &str) -> Result<u64> {
        Ok(self.0.odb()?.read_header(oid(id)?)?.0 as u64)
    }

    /// The commits at or before `at` that changed `path`, newest first, until
    /// `f` returns false. A merge is one when it differs from every parent.
    pub fn history(&self, at: &str, path: &str, mut f: impl FnMut(&Commit) -> bool) -> Result<()> {
        let mut walk = self.0.revwalk()?;
        walk.push(oid(at)?)?;
        // What a commit read as a parent holds: it is read again next.
        let mut last: Option<(Oid, Held)> = None;
        for id in walk {
            let commit = self.0.find_commit(id?)?;
            let now = match last.take() {
                Some((c, h)) if c == commit.id() => h,
                _ => held(&commit.tree()?, path)?,
            };
            let mut changed = commit.parent_count() > 0 || now.is_some();
            for parent in commit.parents() {
                let before = if parent.tree_id() == commit.tree_id() {
                    now
                } else {
                    held(&parent.tree()?, path)?
                };
                changed &= before != now;
                last = Some((parent.id(), before));
            }
            if changed && !f(&commit) {
                break;
            }
        }
        Ok(())
    }

    /// The paths under `root` (without it; docs and the folders that hold
    /// them) each commit changed, newest commit first, from `head` back to
    /// `since` (not included), until `f` returns false.
    pub fn changes(
        &self,
        root: &str,
        head: &str,
        since: Option<&str>,
        mut f: impl FnMut(&Commit, BTreeSet<String>) -> bool,
    ) -> Result<()> {
        let mut walk = self.0.revwalk()?;
        walk.push(oid(head)?)?;
        if let Some(s) = since {
            walk.hide(oid(s)?)?;
        }
        for id in walk {
            let commit = self.0.find_commit(id?)?;
            let now = self.subtree(&commit.tree()?, root)?;
            let mut changed: Option<BTreeSet<String>> = None;
            for parent in commit.parents() {
                let before = self.subtree(&parent.tree()?, root)?;
                let mut paths = BTreeSet::new();
                self.differing(before.as_ref(), now.as_ref(), "", &mut paths)?;
                changed = Some(match changed {
                    Some(c) => c.intersection(&paths).cloned().collect(),
                    None => paths,
                });
            }
            let changed = match changed {
                Some(c) => c,
                None => {
                    let mut paths = BTreeSet::new();
                    self.differing(None, now.as_ref(), "", &mut paths)?;
                    paths
                }
            };
            if !f(&commit, changed) {
                break;
            }
        }
        Ok(())
    }

    fn differing(
        &self,
        a: Option<&Tree>,
        b: Option<&Tree>,
        at: &str,
        out: &mut BTreeSet<String>,
    ) -> Result<()> {
        if a.map(Tree::id) == b.map(Tree::id) {
            return Ok(());
        }
        let mut both: BTreeMap<String, [Held; 2]> = BTreeMap::new();
        for (side, tree) in [a, b].into_iter().enumerate() {
            for e in tree.iter().flat_map(|t| t.iter()) {
                let name = String::from_utf8_lossy(e.name_bytes()).into_owned();
                both.entry(name).or_default()[side] = Some((e.id(), e.filemode()));
            }
        }
        for (name, [x, y]) in both {
            if x == y {
                continue;
            }
            let path = format!("{at}{name}");
            let tree = |h: Held| match h {
                Some((id, 0o040_000)) => self.0.find_tree(id).map(Some),
                _ => Ok(None),
            };
            let (x, y) = (tree(x)?, tree(y)?);
            if x.is_some() || y.is_some() {
                self.differing(x.as_ref(), y.as_ref(), &format!("{path}/"), out)?;
            }
            out.insert(path);
        }
        Ok(())
    }

    /// The changes under `root` between two commits (`from` `None`: nothing
    /// before), of `path` in it or of everything, with renames.
    fn diff(
        &self,
        root: &str,
        path: Option<&str>,
        from: Option<&str>,
        to: &str,
    ) -> Result<git2::Diff<'_>> {
        let tree = |id: &str| self.subtree(&self.commit_at(id)?.tree()?, root);
        let a = from.map(tree).transpose()?.flatten();
        let b = tree(to)?;
        let mut opts = DiffOptions::new();
        opts.indent_heuristic(true).disable_pathspec_match(true);
        if let Some(p) = path {
            opts.pathspec(p);
        }
        let mut diff = self
            .0
            .diff_tree_to_tree(a.as_ref(), b.as_ref(), Some(&mut opts))?;
        diff.find_similar(Some(DiffFindOptions::new().renames(true)))?;
        Ok(diff)
    }

    /// The unified diff of `path` (in folder `root`) between two commits.
    pub fn patch(&self, root: &str, path: &str, from: Option<&str>, to: &str) -> Result<String> {
        let mut out = Vec::new();
        self.diff(root, Some(path), from, to)?
            .print(DiffFormat::Patch, |_, _, line| {
                if matches!(line.origin(), '+' | '-' | ' ') {
                    out.push(line.origin() as u8);
                }
                out.extend_from_slice(line.content());
                true
            })?;
        Ok(String::from_utf8_lossy(&out).into_owned())
    }

    /// What changed under `root` between two commits: git's status letter,
    /// the path in `root`, and the new path of a rename.
    pub fn changed(
        &self,
        root: &str,
        from: &str,
        to: &str,
    ) -> Result<Vec<(char, String, Option<String>)>> {
        let diff = self.diff(root, None, Some(from), to)?;
        let text = |f: git2::DiffFile| {
            f.path_bytes()
                .map(|p| String::from_utf8_lossy(p).into_owned())
                .unwrap_or_default()
        };
        Ok(diff
            .deltas()
            .map(|d| {
                let (old, new) = (text(d.old_file()), text(d.new_file()));
                match d.status() {
                    git2::Delta::Added => ('A', new, None),
                    git2::Delta::Deleted => ('D', old, None),
                    git2::Delta::Renamed => ('R', old, Some(new)),
                    git2::Delta::Typechange => ('T', new, None),
                    _ => ('M', new, None),
                }
            })
            .collect())
    }

    /// Commits what `edit` makes of `parent`'s files and moves `branch` to
    /// it, only while the branch is still at `parent`. `None` when nothing
    /// changed.
    pub fn commit(
        &self,
        branch: &str,
        parent: Option<&str>,
        author: &str,
        message: &str,
        edit: impl FnOnce(&mut Files) -> Result<()>,
    ) -> Result<Option<String>> {
        let parent = parent.map(|p| self.commit_at(p)).transpose()?;
        let mut files = Files {
            repo: &self.0,
            index: Index::new()?,
        };
        if let Some(p) = &parent {
            files.index.read_tree(&p.tree()?)?;
        }
        edit(&mut files)?;
        let tree = files.index.write_tree_to(&self.0)?;
        if parent.as_ref().is_some_and(|p| p.tree_id() == tree) {
            return Ok(None);
        }
        // git drops these from a name; libgit2 refuses them.
        let name: String = author
            .chars()
            .filter(|c| !matches!(c, '<' | '>' | '\n' | '\0'))
            .collect();
        let email = format!("{}@axe", name.replace(char::is_whitespace, "-"));
        let who = Signature::now(&name, &email)?;
        let tree = self.0.find_tree(tree)?;
        let parents: Vec<&Commit> = parent.iter().collect();
        let id = self.0.commit(None, &who, &who, message, &tree, &parents)?;
        match &parent {
            Some(p) => self.0.reference_matching(branch, id, true, p.id(), ""),
            None => self.0.reference(branch, id, false, ""),
        }
        .context("the docs branch moved during the write; retry")?;
        Ok(Some(id.to_string()))
    }
}

/// The files of a commit being made.
pub struct Files<'a> {
    repo: &'a Repository,
    index: Index,
}

impl Files<'_> {
    /// Puts `content` at `path`.
    pub fn write(&mut self, path: &str, content: &str) -> Result<()> {
        let id = self.repo.blob(content.as_bytes())?;
        self.link(path, FILE, &id.to_string())
    }

    /// Puts the stored object `object` at `path`.
    pub fn link(&mut self, path: &str, mode: u32, object: &str) -> Result<()> {
        let zero = IndexTime::new(0, 0);
        self.index.add(&IndexEntry {
            ctime: zero,
            mtime: zero,
            dev: 0,
            ino: 0,
            mode,
            uid: 0,
            gid: 0,
            file_size: 0,
            id: oid(object)?,
            flags: 0,
            flags_extended: 0,
            path: path.as_bytes().to_vec(),
        })?;
        Ok(())
    }

    /// Removes the file at `path`, if it is there.
    pub fn remove(&mut self, path: &str) -> Result<()> {
        match self.index.remove(Path::new(path), 0) {
            Err(e) if e.code() != ErrorCode::NotFound => Err(e.into()),
            _ => Ok(()),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn libgit2_keeps_little_in_memory() {
        let dir = tempfile::tempdir().unwrap();
        Repo::init(dir.path()).unwrap();
        // SAFETY: it only reads libgit2's counters.
        let (_, most) = unsafe { git2::opts::get_cached_memory() }.unwrap();
        assert_eq!(most, OBJECT_CACHE_BYTES);
    }
}
