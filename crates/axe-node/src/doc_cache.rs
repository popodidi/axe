//! The server as one build's doc store ([`Source`]): each doc or folder is
//! read once per build, and a run's build keeps the bodies on disk, so the
//! next run downloads only what changed. `axe doc show` keeps what it reads
//! in the same folder ([`show`]).
//!
//! A body is kept under the id of its content (`Attachment::object`), never
//! under its path. Every build asks the server what is attached now, with
//! its own credentials, and takes from disk only a body that listing names:
//! a doc that was detached, removed or changed, or that the node may no
//! longer read, is not served from here. `axe doc show` asks for the doc
//! each time, naming the content it holds (`?have=`), and takes that from disk
//! only when the server answers that it is still the doc's content.
//!
//! The folder (`<log_dir>/.docs`) is the user's only, holds at most
//! [`KEEP_BYTES`] (the longest unused go first) and may be deleted at any
//! time. A read or write of it that fails only costs a download.
use std::cell::RefCell;
use std::collections::BTreeMap;
use std::path::{Path, PathBuf};
use std::time::SystemTime;

use anyhow::{Context as _, Result};
use serde_json::{json, Value};

use crate::client::Client;
use crate::config::Config;
use crate::context::{self, Fetched, Source};
use crate::doc::Attachment;

/// The most the folder holds.
const KEEP_BYTES: u64 = 64 * 1024 * 1024;

pub struct Cached<'a> {
    client: &'a Client,
    /// What this build read: content and version.
    read: RefCell<BTreeMap<String, (Fetched, String)>>,
    /// The content id of each attached path, from this build's listing.
    objects: RefCell<BTreeMap<String, String>>,
    disk: Option<Disk>,
}

impl<'a> Cached<'a> {
    /// Keeps nothing past the build: `axe workspace` needs each file's
    /// current version, which its content does not tell.
    pub fn new(client: &'a Client) -> Cached<'a> {
        Cached {
            client,
            read: Default::default(),
            objects: Default::default(),
            disk: None,
        }
    }

    /// For a run's build on this node.
    pub fn on_disk(client: &'a Client, cfg: &Config) -> Cached<'a> {
        Cached {
            disk: Some(Disk::of(cfg)),
            ..Cached::new(client)
        }
    }
}

impl Source for Cached<'_> {
    fn attachments(&self) -> Result<Vec<Attachment>> {
        let all = self.client.attachments()?;
        *self.objects.borrow_mut() = all
            .iter()
            .filter_map(|a| Some((a.path.clone(), a.object.clone()?)))
            .collect();
        Ok(all)
    }

    fn get(&self, path: &str) -> Result<Fetched> {
        if let (Some(disk), Some(object)) = (&self.disk, self.objects.borrow().get(path)) {
            if let Some(got) = disk.get(object) {
                return Ok(got);
            }
        }
        Ok(self.get_versioned(path)?.0)
    }

    fn get_versioned(&self, path: &str) -> Result<(Fetched, String)> {
        if let Some(got) = self.read.borrow().get(path) {
            return Ok(got.clone());
        }
        let v: Value = self
            .client
            .get_private("/api/docs/file", &[("path", path)])?;
        // Named by the body itself: the doc may have changed since the
        // listing. A server that names none (v0.16) is asked every time.
        let object = v["object"].as_str().map(String::from);
        let got = context::versioned(v)?;
        if let (Some(disk), Some(object)) = (&self.disk, object) {
            if let Err(e) = disk.put(&object, &got.0) {
                axe_core::warn!("axe: {path} not kept in the doc cache: {e:#}");
            }
        }
        self.read.borrow_mut().insert(path.to_string(), got.clone());
        Ok(got)
    }

    fn repo_url(&self, name: &str) -> Result<Option<String>> {
        self.client.repo_url(name)
    }
}

/// The server's reply to a read of the current doc or folder at `path`
/// (`doc.show`), its body from disk when that is still what the server has.
/// `cfg`: where the folder is; `None` keeps nothing.
pub fn show(client: &Client, cfg: Option<&Config>, path: &str) -> Result<Value> {
    let disk = cfg.map(Disk::of);
    let name = format!("{}\n{path}", client.base());
    // Read before the server is asked: another process may remove it.
    let held = disk.as_ref().and_then(|d| {
        let object = d.last(&name)?;
        Some((d.get(&object)?, object))
    });
    let mut query = vec![("path", path)];
    if let Some((_, object)) = &held {
        query.push(("have", object));
    }
    let mut v: Value = client.get_private("/api/docs/file", &query)?;
    if let (Some((got, _)), Some(true)) = (held, v["unchanged"].as_bool()) {
        let reply = v.as_object_mut().context("doc reply is not an object")?;
        reply.remove("unchanged");
        match got {
            Fetched::Doc(text) => reply.insert("content".into(), text.into()),
            Fetched::Folder(files) => reply.insert("files".into(), serde_json::to_value(files)?),
        };
        return Ok(v);
    }
    // Failing to keep it costs the next read a download, nothing else.
    if let (Some(disk), Some(object)) = (&disk, v["object"].as_str()) {
        if let Ok(got) = context::fetched(v.clone()) {
            let _ = disk
                .put(object, &got)
                .and_then(|()| disk.set_last(&name, object));
        }
    }
    Ok(v)
}

/// The folder: one file per content id, and one per doc `axe doc show` read,
/// with the id of what it held then.
struct Disk {
    dir: PathBuf,
    keep: u64,
}

impl Disk {
    fn of(cfg: &Config) -> Disk {
        Disk {
            dir: cfg.log_dir().join(".docs"),
            keep: KEEP_BYTES,
        }
    }

    /// The file with the content id `name` (a server and a path) last had.
    fn last_file(&self, name: &str) -> PathBuf {
        let name = axe_core::blob::sha256_hex(name.as_bytes());
        self.dir.join(format!("{name}.last"))
    }

    fn last(&self, name: &str) -> Option<String> {
        let f = self.last_file(name);
        let object = std::fs::read_to_string(&f).ok()?;
        used(&f);
        Some(object)
    }

    fn set_last(&self, name: &str, object: &str) -> Result<()> {
        self.write(&self.last_file(name), object.as_bytes())
    }

    /// The file of `object`; `None` for what is not a git object id.
    fn file(&self, object: &str) -> Option<PathBuf> {
        let id = matches!(object.len(), 40 | 64) && object.bytes().all(|b| b.is_ascii_hexdigit());
        id.then(|| self.dir.join(object))
    }

    fn get(&self, object: &str) -> Option<Fetched> {
        let f = self.file(object)?;
        let got = context::fetched(serde_json::from_slice(&std::fs::read(&f).ok()?).ok()?).ok()?;
        used(&f);
        Some(got)
    }

    fn put(&self, object: &str, got: &Fetched) -> Result<()> {
        let Some(to) = self.file(object) else {
            return Ok(());
        };
        let body = serde_json::to_vec(&match got {
            Fetched::Doc(text) => json!({"content": text}),
            Fetched::Folder(files) => json!({"files": files}),
        })?;
        // One large folder must not push everything else out.
        if body.len() as u64 > self.keep / 4 {
            return Ok(());
        }
        self.write(&to, &body)?;
        self.trim()
    }

    fn write(&self, to: &Path, body: &[u8]) -> Result<()> {
        use std::os::unix::fs::PermissionsExt as _;
        std::fs::create_dir_all(&self.dir)
            .with_context(|| format!("create {}", self.dir.display()))?;
        std::fs::set_permissions(&self.dir, std::fs::Permissions::from_mode(0o700))?;
        // Replaced whole: a build beside this one never reads half a file.
        let tmp = self.dir.join(format!("{}.tmp", uuid::Uuid::new_v4()));
        std::fs::write(&tmp, body)?;
        std::fs::rename(&tmp, to)?;
        Ok(())
    }

    /// Removes the longest unused files until the folder is within `keep`.
    fn trim(&self) -> Result<()> {
        let mut files: Vec<(SystemTime, u64, PathBuf)> = std::fs::read_dir(&self.dir)?
            .flatten()
            .filter_map(|e| {
                let m = e.metadata().ok()?;
                Some((m.modified().ok()?, m.len(), e.path()))
            })
            .collect();
        files.sort();
        let mut total: u64 = files.iter().map(|f| f.1).sum();
        for (_, size, path) in files {
            if total <= self.keep {
                break;
            }
            let _ = std::fs::remove_file(path);
            total -= size;
        }
        Ok(())
    }
}

/// Marks `f` as used now: a file's age is the time since its last use.
fn used(f: &Path) {
    if let Ok(f) = std::fs::File::open(f) {
        let _ = f.set_modified(SystemTime::now());
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn id(n: u8) -> String {
        format!("{n:040x}")
    }

    fn text(got: Option<Fetched>) -> Option<String> {
        match got? {
            Fetched::Doc(t) => Some(t),
            Fetched::Folder(f) => Some(f.iter().map(|f| f.content.clone()).collect()),
        }
    }

    #[test]
    fn it_keeps_the_most_recently_used_within_its_size() {
        let d = tempfile::tempdir().unwrap();
        let disk = Disk {
            dir: d.path().join("c"),
            keep: 500,
        };
        let body = |n: u8| Fetched::Doc(n.to_string().repeat(100));
        let age = |n: u8, secs: u64| {
            let at = SystemTime::now() - std::time::Duration::from_secs(secs);
            let f = std::fs::File::open(disk.dir.join(id(n))).unwrap();
            f.set_modified(at).unwrap();
        };
        for n in 1..=4 {
            disk.put(&id(n), &body(n)).unwrap();
            age(n, 100 - u64::from(n));
        }
        // The oldest, used again, outlives the next oldest.
        assert_eq!(text(disk.get(&id(1))), Some("1".repeat(100)));
        disk.put(&id(5), &body(5)).unwrap();
        assert!(disk.get(&id(2)).is_none());
        for n in [1, 3, 4, 5] {
            assert!(disk.get(&id(n)).is_some(), "{n}");
        }
        // One too large for its share is not kept, and evicts nothing.
        disk.put(&id(6), &Fetched::Doc("x".repeat(200))).unwrap();
        assert!(disk.get(&id(6)).is_none());
        assert!(disk.get(&id(3)).is_some());
    }

    #[test]
    fn a_damaged_file_or_a_strange_id_is_a_miss() {
        let d = tempfile::tempdir().unwrap();
        let disk = Disk {
            dir: d.path().into(),
            keep: KEEP_BYTES,
        };
        disk.put(&id(1), &Fetched::Doc("a".into())).unwrap();
        std::fs::write(d.path().join(id(1)), "{\"cont").unwrap();
        assert!(disk.get(&id(1)).is_none());
        disk.put("../x", &Fetched::Doc("a".into())).unwrap();
        assert!(disk.get("../x").is_none());
        assert_eq!(std::fs::read_dir(d.path()).unwrap().count(), 1);
    }
}
