//! Blob store: immutable, content-addressed files kept by `axe server`.
//!
//! A blob's id is the sha256 of its bytes, so storing the same bytes twice
//! keeps one copy. Contents live in a local directory or an S3-compatible
//! bucket (`[blobs]` in the config); there is no delete, rename or version.
//! Anyone holding a signed link (`/b/<sha256>[/<name>]?exp=..&sig=..`) can read
//! one blob until the link expires; every other blob route needs the token.

use std::fs::File;
use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use std::time::{Duration, Instant};

use anyhow::{bail, Context, Result};
use serde::Serialize;
use sha2::{Digest, Sha256};

use crate::config::{self, Blobs, BlobsS3};

/// Default largest blob, in MiB.
pub const DEFAULT_MAX_MIB: u64 = 1024;
/// Longest link lifetime: seven days.
pub const MAX_LINK_SECS: i64 = 7 * 86400;
/// Content type of a blob stored without one.
pub const OCTET_STREAM: &str = "application/octet-stream";

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct Meta {
    pub sha256: String,
    pub size: u64,
    /// Empty when the backend's listing does not carry it (S3 `ls`).
    #[serde(skip_serializing_if = "String::is_empty")]
    pub content_type: String,
    /// RFC 3339 time the blob was first stored, when the backend knows it.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub created_at: Option<String>,
}

/// A store: one backend plus the spool and signing key every backend uses.
pub struct Store {
    backend: Backend,
    spool: PathBuf,
    key: Vec<u8>,
    pub max_bytes: u64,
}

/// A blob being stored ([`Store::upload`]): its bytes so far in the spool.
/// Dropped unfinished, its spool file goes.
pub struct Upload {
    file: File,
    tmp: PathBuf,
    hasher: Sha256,
    len: u64,
    left: u64,
    content_type: String,
}

impl Upload {
    /// Bytes still to come.
    pub fn left(&self) -> u64 {
        self.left
    }

    /// Appends the next bytes; more than the declared length is an error.
    pub fn write(&mut self, data: &[u8]) -> Result<()> {
        if data.len() as u64 > self.left {
            bail!("upload is longer than its {} bytes", self.len);
        }
        self.hasher.update(data);
        self.file.write_all(data)?;
        self.left -= data.len() as u64;
        Ok(())
    }
}

impl Drop for Upload {
    fn drop(&mut self) {
        let _ = std::fs::remove_file(&self.tmp);
    }
}

enum Backend {
    Local(PathBuf),
    S3(Box<S3>),
}

impl Store {
    /// Opens (creating as needed) the store `cfg` describes; `dir` defaults to
    /// `blobs/` next to `db_path`.
    pub fn open(cfg: &Blobs, db_path: &Path) -> Result<Store> {
        let dir = match &cfg.dir {
            Some(d) => config::expand_tilde(d),
            None => db_path
                .parent()
                .unwrap_or_else(|| Path::new("."))
                .join("blobs"),
        };
        let spool = dir.join("tmp");
        std::fs::create_dir_all(&spool).with_context(|| format!("create {}", spool.display()))?;
        let key_path = cfg
            .link_key_file
            .as_deref()
            .map_or_else(|| dir.join("link.key"), config::expand_tilde);
        let key = link_key(&key_path)?;
        let backend = match &cfg.s3 {
            Some(s3) => Backend::S3(Box::new(S3::new(s3)?)),
            None => {
                let data = dir.join("sha256");
                std::fs::create_dir_all(&data)?;
                Backend::Local(data)
            }
        };
        Ok(Store {
            backend,
            spool,
            key,
            max_bytes: cfg.max_mib.unwrap_or(DEFAULT_MAX_MIB) * 1024 * 1024,
        })
    }

    /// Copies exactly `len` bytes from `body` into the spool while hashing
    /// them, then stores them under their sha256. Returns the blob and
    /// whether it was new (false: the same bytes were already stored).
    pub fn put(&self, body: &mut dyn Read, len: u64, content_type: &str) -> Result<(Meta, bool)> {
        let mut up = self.upload(len, content_type)?;
        let mut buf = vec![0u8; 64 * 1024];
        while up.left() > 0 {
            let want = buf.len().min(up.left() as usize);
            let n = body.read(&mut buf[..want])?;
            if n == 0 {
                bail!("upload ended after {} of {len} bytes", len - up.left());
            }
            up.write(&buf[..n])?;
        }
        self.finish(up)
    }

    /// Starts storing a blob of exactly `len` bytes that arrive in pieces
    /// ([`Upload::write`], then [`Store::finish`]): a server spools a slow
    /// client's body without a thread waiting on it.
    pub fn upload(&self, len: u64, content_type: &str) -> Result<Upload> {
        if len > self.max_bytes {
            bail!(
                "blob of {len} bytes is over the {} byte limit",
                self.max_bytes
            );
        }
        let tmp = self.spool.join(uuid::Uuid::new_v4().to_string());
        let file = File::create(&tmp)?;
        Ok(Upload {
            file,
            tmp,
            hasher: Sha256::new(),
            len,
            left: len,
            content_type: clean_content_type(content_type),
        })
    }

    /// Stores a complete [`Upload`] under its sha256. Returns the blob and
    /// whether it was new.
    pub fn finish(&self, mut up: Upload) -> Result<(Meta, bool)> {
        if up.left > 0 {
            bail!(
                "upload ended after {} of {} bytes",
                up.len - up.left,
                up.len
            );
        }
        up.file.sync_all()?;
        let sha = hex(&std::mem::take(&mut up.hasher).finalize());
        let meta = Meta {
            sha256: sha,
            size: up.len,
            content_type: std::mem::take(&mut up.content_type),
            created_at: Some(now_rfc3339()),
        };
        let created = match &self.backend {
            Backend::Local(dir) => local_put(dir, &up.tmp, &meta)?,
            Backend::S3(s3) => s3.put(&up.tmp, &meta)?,
        };
        Ok((meta, created))
    }

    /// The blob's metadata, or `None` when it is not stored.
    pub fn stat(&self, sha: &str) -> Result<Option<Meta>> {
        check_sha(sha)?;
        match &self.backend {
            Backend::Local(dir) => local_stat(dir, sha),
            Backend::S3(s3) => s3.head(sha),
        }
    }

    /// The blob's metadata and a reader of its bytes, or `None`.
    pub fn open_blob(&self, sha: &str) -> Result<Option<(Meta, Box<dyn Read + Send>)>> {
        check_sha(sha)?;
        match &self.backend {
            Backend::Local(dir) => {
                let Some(meta) = local_stat(dir, sha)? else {
                    return Ok(None);
                };
                Ok(Some((meta, Box::new(File::open(dir.join(sha))?))))
            }
            Backend::S3(s3) => s3.get(sha),
        }
    }

    /// Whether this store is backed by a local directory (fast walk, no network).
    pub fn is_local(&self) -> bool {
        matches!(self.backend, Backend::Local(_))
    }

    /// Every stored blob, oldest first when creation times are known.
    pub fn list(&self) -> Result<Vec<Meta>> {
        let mut all = match &self.backend {
            Backend::Local(dir) => {
                let mut out = Vec::new();
                for entry in std::fs::read_dir(dir)? {
                    let name = entry?.file_name().to_string_lossy().into_owned();
                    if check_sha(&name).is_ok() {
                        if let Some(m) = local_stat(dir, &name)? {
                            out.push(m);
                        }
                    }
                }
                out
            }
            Backend::S3(s3) => s3.list()?,
        };
        all.sort_by(|a, b| (&a.created_at, &a.sha256).cmp(&(&b.created_at, &b.sha256)));
        Ok(all)
    }

    /// A signed path (`/b/<sha>[/<name>]?exp=..&sig=..`) readable until `exp`
    /// (epoch seconds).
    pub fn link_path(&self, sha: &str, name: Option<&str>, exp: i64) -> String {
        let name = name.unwrap_or("");
        let sig = hex(&hmac_sha256(
            &self.key,
            link_message(sha, name, exp).as_bytes(),
        ));
        let file = if name.is_empty() {
            String::new()
        } else {
            format!("/{}", crate::channel::pct_encode(name))
        };
        format!("/b/{sha}{file}?exp={exp}&sig={sig}")
    }

    /// Checks a link's signature and expiry at `now` (epoch seconds).
    pub fn verify_link(
        &self,
        sha: &str,
        name: Option<&str>,
        exp: &str,
        sig: &str,
        now: i64,
    ) -> Result<(), LinkError> {
        let exp: i64 = exp.parse().map_err(|_| LinkError::Invalid)?;
        let want = hex(&hmac_sha256(
            &self.key,
            link_message(sha, name.unwrap_or(""), exp).as_bytes(),
        ));
        if want.len() != sig.len()
            || want
                .bytes()
                .zip(sig.bytes())
                .fold(0u8, |acc, (a, b)| acc | (a ^ b))
                != 0
        {
            return Err(LinkError::Invalid);
        }
        if now >= exp {
            return Err(LinkError::Expired);
        }
        Ok(())
    }
}

/// Lifetime of a browser read session (`/api/session`, `/login`): 30 days.
pub const SESSION_SECS: i64 = 30 * 86400;

impl Store {
    /// A read-session value (`<exp>.<sig>`) valid until `exp`, signed with the
    /// link key: the dashboard's cookie for store reads.
    pub fn session_value(&self, exp: i64) -> String {
        let sig = hex(&hmac_sha256(&self.key, session_message(exp).as_bytes()));
        format!("{exp}.{sig}")
    }

    /// The expiry of a valid, unexpired read-session value at `now`.
    pub fn verify_session(&self, value: &str, now: i64) -> Option<i64> {
        let (exp, sig) = value.split_once('.')?;
        let exp: i64 = exp.parse().ok()?;
        let want = hex(&hmac_sha256(&self.key, session_message(exp).as_bytes()));
        let same = want.len() == sig.len()
            && want
                .bytes()
                .zip(sig.bytes())
                .fold(0u8, |acc, (a, b)| acc | (a ^ b))
                == 0;
        (same && now < exp).then_some(exp)
    }
}

impl Store {
    /// A tunnel auth cookie value (`<exp>.<sig>`) for tunnel `id`, valid
    /// until `exp`: signed with the link key under its own tag, so it is
    /// never a read session and opens no other tunnel.
    pub fn tunnel_value(&self, id: &str, exp: i64) -> String {
        let sig = hex(&hmac_sha256(&self.key, tunnel_message(id, exp).as_bytes()));
        format!("{exp}.{sig}")
    }

    /// Whether `value` is a valid, unexpired tunnel auth value for `id` at `now`.
    pub fn verify_tunnel(&self, id: &str, value: &str, now: i64) -> bool {
        let Some((exp, sig)) = value.split_once('.') else {
            return false;
        };
        let Ok(exp) = exp.parse::<i64>() else {
            return false;
        };
        let want = hex(&hmac_sha256(&self.key, tunnel_message(id, exp).as_bytes()));
        want.len() == sig.len()
            && want
                .bytes()
                .zip(sig.bytes())
                .fold(0u8, |acc, (a, b)| acc | (a ^ b))
                == 0
            && now < exp
    }
}

fn tunnel_message(id: &str, exp: i64) -> String {
    format!("axe-tunnel-auth-v1\n{id}\n{exp}")
}

fn session_message(exp: i64) -> String {
    format!("axe-read-session-v1\n{exp}")
}

#[derive(Debug, PartialEq, Eq)]
pub enum LinkError {
    Invalid,
    Expired,
}

fn link_message(sha: &str, name: &str, exp: i64) -> String {
    format!("axe-blob-link-v1\n{sha}\n{name}\n{exp}")
}

/// Reads the signing key, creating a random one (mode 0600) if missing.
fn link_key(path: &Path) -> Result<Vec<u8>> {
    match std::fs::read_to_string(path) {
        Ok(s) if !s.trim().is_empty() => return Ok(s.trim().as_bytes().to_vec()),
        Ok(_) => bail!("link key file {} is empty", path.display()),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
        Err(e) => return Err(e).with_context(|| format!("read {}", path.display())),
    }
    let key = format!(
        "{}{}",
        uuid::Uuid::new_v4().simple(),
        uuid::Uuid::new_v4().simple()
    );
    // Written beside it, then linked to its name: the file appears whole, and
    // the first of several servers wins.
    let tmp = path.with_file_name(format!("link.key.{}.tmp", uuid::Uuid::new_v4()));
    let linked = write_new(&tmp, &key).map(|()| std::fs::hard_link(&tmp, path));
    let _ = std::fs::remove_file(&tmp);
    let made = match linked.with_context(|| format!("create {}", tmp.display()))? {
        Err(e) if e.kind() != std::io::ErrorKind::AlreadyExists => {
            // A filesystem without hard links.
            write_new(path, &key)
        }
        made => made,
    };
    match made {
        Ok(()) => {
            // The name must outlast a crash too: links signed from now on need it.
            if let Some(Ok(dir)) = path.parent().map(File::open) {
                let _ = dir.sync_all();
            }
            Ok(key.into_bytes())
        }
        // Another server created it first.
        Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => link_key(path),
        Err(e) => Err(e).with_context(|| format!("create {}", path.display())),
    }
}

/// Writes `text` to a new file only its owner can read.
fn write_new(path: &Path, text: &str) -> std::io::Result<()> {
    let mut opts = std::fs::OpenOptions::new();
    opts.write(true).create_new(true);
    #[cfg(unix)]
    std::os::unix::fs::OpenOptionsExt::mode(&mut opts, 0o600);
    let mut f = opts.open(path)?;
    f.write_all(text.as_bytes())?;
    f.sync_all()
}

/// A sha256 id: 64 lowercase hex digits.
pub fn check_sha(sha: &str) -> Result<()> {
    if sha.len() == 64 && sha.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f')) {
        Ok(())
    } else {
        bail!("invalid blob id {sha:?}: want a lowercase hex sha256")
    }
}

/// An expiry epoch as RFC 3339, for a signed blob link reply.
pub fn link_expires_at(epoch: i64) -> Result<String> {
    Ok(time::OffsetDateTime::from_unix_timestamp(epoch)?
        .format(&time::format_description::well_known::Rfc3339)?)
}

/// How many blobs, and their bytes.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize)]
pub struct Tally {
    pub count: u64,
    pub bytes: u64,
}

impl Tally {
    pub fn add(&mut self, bytes: u64) {
        self.count += 1;
        self.bytes += bytes;
    }
}

/// Blobs of one content type (parameters dropped, `unknown` when the backend
/// listing has none).
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct TypeTally {
    pub content_type: String,
    pub count: u64,
    pub bytes: u64,
}

/// The store at a glance (`GET /api/store/stats`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct Stats {
    pub total: Tally,
    /// Blobs first stored at or after `recent_since`.
    pub recent: Tally,
    pub recent_since: String,
    /// The largest content types by bytes, at most the `top` asked for.
    pub types: Vec<TypeTally>,
    /// Every content type not in `types`.
    pub other_types: Tally,
    /// Blobs no task event links (as [`crate::blob_refs::index`] finds).
    pub unreferenced: Tally,
}

/// Sums `blobs`: totals, those stored since `since`, the `top` content types
/// by bytes, and those `referenced` says no task links.
pub fn stats(
    blobs: &[Meta],
    since: time::OffsetDateTime,
    top: usize,
    referenced: impl Fn(&str) -> bool,
) -> Result<Stats> {
    use time::format_description::well_known::Rfc3339;
    let mut total = Tally::default();
    let mut recent = Tally::default();
    let mut unreferenced = Tally::default();
    let mut by_type: std::collections::BTreeMap<String, Tally> = Default::default();
    for b in blobs {
        total.add(b.size);
        let created = b
            .created_at
            .as_deref()
            .and_then(|t| time::OffsetDateTime::parse(t, &Rfc3339).ok());
        if created.is_some_and(|t| t >= since) {
            recent.add(b.size);
        }
        if !referenced(&b.sha256) {
            unreferenced.add(b.size);
        }
        let ct = b.content_type.split(';').next().unwrap_or("").trim();
        let ct = if ct.is_empty() {
            "unknown".to_string()
        } else {
            ct.to_ascii_lowercase()
        };
        by_type.entry(ct).or_default().add(b.size);
    }
    let mut types: Vec<TypeTally> = by_type
        .into_iter()
        .map(|(content_type, t)| TypeTally {
            content_type,
            count: t.count,
            bytes: t.bytes,
        })
        .collect();
    types.sort_by(|a, b| {
        b.bytes
            .cmp(&a.bytes)
            .then(a.content_type.cmp(&b.content_type))
    });
    let mut other_types = Tally::default();
    for t in types.drain(top.min(types.len())..) {
        other_types.count += t.count;
        other_types.bytes += t.bytes;
    }
    Ok(Stats {
        total,
        recent,
        recent_since: since.replace_nanosecond(0)?.format(&Rfc3339)?,
        types,
        other_types,
        unreferenced,
    })
}

/// A content type safe to send back in a header; anything else is
/// `application/octet-stream`.
pub fn clean_content_type(ct: &str) -> String {
    let ct = ct.trim();
    if !ct.is_empty()
        && ct.len() <= 128
        && ct.contains('/')
        && ct
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || "/+.-;= _".contains(c))
    {
        ct.to_string()
    } else {
        OCTET_STREAM.to_string()
    }
}

/// Content type from a file name's extension.
pub fn guess_content_type(name: &str) -> &'static str {
    let ext = name
        .rsplit_once('.')
        .map(|(_, e)| e.to_ascii_lowercase())
        .unwrap_or_default();
    match ext.as_str() {
        "png" => "image/png",
        "jpg" | "jpeg" => "image/jpeg",
        "gif" => "image/gif",
        "webp" => "image/webp",
        "svg" => "image/svg+xml",
        "pdf" => "application/pdf",
        "html" | "htm" => "text/html; charset=utf-8",
        "txt" | "log" => "text/plain; charset=utf-8",
        "md" => "text/markdown; charset=utf-8",
        "csv" => "text/csv; charset=utf-8",
        "json" => "application/json",
        "mp4" | "m4v" => "video/mp4",
        "webm" => "video/webm",
        "mov" => "video/quicktime",
        "mp3" => "audio/mpeg",
        "m4a" => "audio/mp4",
        "wav" => "audio/wav",
        "ogg" | "oga" | "opus" => "audio/ogg",
        "weba" => "audio/webm",
        "zip" => "application/zip",
        "gz" | "tgz" => "application/gzip",
        _ => OCTET_STREAM,
    }
}

pub fn hex(bytes: &[u8]) -> String {
    bytes.iter().map(|b| format!("{b:02x}")).collect()
}

pub fn sha256_hex(bytes: &[u8]) -> String {
    hex(&Sha256::digest(bytes))
}

/// HMAC-SHA256 (RFC 2104).
pub fn hmac_sha256(key: &[u8], msg: &[u8]) -> [u8; 32] {
    const BLOCK: usize = 64;
    let mut k = [0u8; BLOCK];
    if key.len() > BLOCK {
        k[..32].copy_from_slice(&Sha256::digest(key));
    } else {
        k[..key.len()].copy_from_slice(key);
    }
    let mut inner = Sha256::new();
    inner.update(k.map(|b| b ^ 0x36));
    inner.update(msg);
    let mut outer = Sha256::new();
    outer.update(k.map(|b| b ^ 0x5c));
    outer.update(inner.finalize());
    outer.finalize().into()
}

fn now_rfc3339() -> String {
    time::OffsetDateTime::now_utc()
        .replace_nanosecond(0)
        .unwrap_or_else(|_| time::OffsetDateTime::now_utc())
        .format(&time::format_description::well_known::Rfc3339)
        .unwrap_or_default()
}

// ---- local backend: `<dir>/<sha>` plus `<dir>/<sha>.json` ----

fn local_stat(dir: &Path, sha: &str) -> Result<Option<Meta>> {
    if !dir.join(sha).is_file() {
        return Ok(None);
    }
    let meta: serde_json::Value = match std::fs::read(dir.join(format!("{sha}.json"))) {
        Ok(b) => serde_json::from_slice(&b).unwrap_or_default(),
        Err(_) => serde_json::Value::Null,
    };
    let size = std::fs::metadata(dir.join(sha))?.len();
    Ok(Some(Meta {
        sha256: sha.to_string(),
        size,
        content_type: meta["content_type"]
            .as_str()
            .map_or_else(|| OCTET_STREAM.to_string(), clean_content_type),
        created_at: meta["created_at"].as_str().map(String::from),
    }))
}

/// Moves the spooled file into place unless the blob exists. The metadata
/// goes first, so a stored blob always has it.
fn local_put(dir: &Path, tmp: &Path, meta: &Meta) -> Result<bool> {
    let data = dir.join(&meta.sha256);
    if data.is_file() {
        return Ok(false);
    }
    let meta_tmp = tmp.with_extension("json");
    std::fs::write(&meta_tmp, serde_json::to_vec(meta)?)?;
    std::fs::rename(&meta_tmp, dir.join(format!("{}.json", meta.sha256)))?;
    std::fs::rename(tmp, &data)?;
    Ok(true)
}

// ---- S3 backend: AWS Signature Version 4 over plain HTTP(S) ----

struct S3 {
    endpoint: String,
    host: String,
    bucket: String,
    region: String,
    prefix: String,
    path_style: bool,
    auth: S3Auth,
    agent: ureq::Agent,
}

/// How requests to the bucket authenticate.
enum S3Auth {
    /// SigV4 with an access key pair.
    Keys {
        access_key: String,
        secret_key: String,
    },
    /// `Authorization: Bearer` with a token from `bearer_token_url`.
    Bearer(Bearer),
}

/// A bearer token source (`[blobs.s3] bearer_token_url`) and its cached
/// token with the time to fetch a new one.
struct Bearer {
    url: String,
    /// Its own agent: the token source (often the metadata server, listed
    /// in `NO_PROXY`) may take a different proxy than the bucket.
    agent: ureq::Agent,
    headers: Vec<(String, String)>,
    cached: Mutex<Option<(String, Instant)>>,
}

/// How long before a token expires it is fetched again.
const TOKEN_MARGIN_SECS: u64 = 60;

impl Bearer {
    /// The cached token, or a new one when there is none or it is due. One
    /// fetch at a time: concurrent requests wait for it.
    fn token(&self) -> Result<String> {
        let mut cached = self.cached.lock().unwrap_or_else(|e| e.into_inner());
        if let Some((token, refresh_at)) = cached.as_ref() {
            if Instant::now() < *refresh_at {
                return Ok(token.clone());
            }
        }
        let mut req = self.agent.get(&self.url);
        for (k, v) in &self.headers {
            req = req.set(k, v);
        }
        let body: serde_json::Value = req
            .call()
            .map_err(|e| anyhow::anyhow!("blob store token from {}: {e}", self.url))?
            .into_json()
            .with_context(|| format!("blob store token from {}: not JSON", self.url))?;
        let token = body["access_token"]
            .as_str()
            .filter(|t| !t.is_empty())
            .with_context(|| format!("blob store token from {}: no access_token", self.url))?
            .to_string();
        // Refresh a minute early; a token shorter-lived than that, halfway.
        let life = body["expires_in"].as_u64().unwrap_or(300);
        let refresh_in = if life > 2 * TOKEN_MARGIN_SECS {
            life - TOKEN_MARGIN_SECS
        } else {
            life / 2
        };
        *cached = Some((
            token.clone(),
            Instant::now() + Duration::from_secs(refresh_in),
        ));
        Ok(token)
    }

    /// Drops the cached token (the bucket refused it).
    fn forget(&self) {
        *self.cached.lock().unwrap_or_else(|e| e.into_inner()) = None;
    }
}

/// One sent request's outcome, before it is mapped to an error.
type Sent = std::result::Result<ureq::Response, ureq::Error>;

const EMPTY_SHA256: &str = "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855";

impl S3 {
    fn new(cfg: &BlobsS3) -> Result<S3> {
        let read = |f: &str| -> Result<String> {
            let p = config::expand_tilde(f);
            let s = std::fs::read_to_string(&p).with_context(|| format!("read {}", p.display()))?;
            let s = s.trim().to_string();
            if s.is_empty() {
                bail!("{} is empty", p.display());
            }
            Ok(s)
        };
        let agent = |url: &str| {
            crate::proxy::agent_builder(url)
                .timeout_connect(Duration::from_secs(10))
                .timeout_read(Duration::from_secs(120))
                .timeout_write(Duration::from_secs(120))
                .build()
        };
        let endpoint = cfg.endpoint.trim_end_matches('/').to_string();
        let (scheme, host) = endpoint
            .split_once("://")
            .filter(|(s, h)| matches!(*s, "http" | "https") && !h.is_empty() && !h.contains('/'))
            .with_context(|| {
                format!("blobs.s3.endpoint {endpoint:?}: want http(s)://host[:port]")
            })?;
        let (endpoint, host) = if cfg.path_style {
            (endpoint.clone(), host.to_string())
        } else {
            let host = format!("{}.{host}", cfg.bucket);
            (format!("{scheme}://{host}"), host)
        };
        let auth = match (
            &cfg.bearer_token_url,
            &cfg.access_key_id_file,
            &cfg.secret_access_key_file,
        ) {
            (Some(url), _, _) => S3Auth::Bearer(Bearer {
                url: url.clone(),
                agent: agent(url),
                headers: cfg
                    .bearer_token_headers
                    .iter()
                    .map(|(k, v)| (k.clone(), v.clone()))
                    .collect(),
                cached: Mutex::new(None),
            }),
            (None, Some(id), Some(secret)) => S3Auth::Keys {
                access_key: read(id)?,
                secret_key: read(secret)?,
            },
            _ => bail!(
                "blobs.s3: set access_key_id_file and secret_access_key_file, or bearer_token_url"
            ),
        };
        let bucket_agent = agent(&endpoint);
        Ok(S3 {
            endpoint,
            host,
            bucket: cfg.bucket.clone(),
            region: cfg.region.clone(),
            prefix: cfg.prefix.clone(),
            path_style: cfg.path_style,
            auth,
            agent: bucket_agent,
        })
    }

    fn key(&self, sha: &str) -> String {
        format!("{}sha256/{sha}", self.prefix)
    }

    /// The request path for an object key (or the bucket root for `""`).
    fn path(&self, key: &str) -> String {
        let key = key.split('/').map(uri_encode).collect::<Vec<_>>().join("/");
        if self.path_style {
            format!("/{}/{key}", self.bucket)
        } else {
            format!("/{key}")
        }
    }

    /// An authenticated request; `query` must already be sorted by key.
    fn request(
        &self,
        method: &str,
        path: &str,
        query: &[(&str, &str)],
        payload_sha: &str,
    ) -> Result<ureq::Request> {
        let qs = canonical_query(query);
        let url = if qs.is_empty() {
            format!("{}{path}", self.endpoint)
        } else {
            format!("{}{path}?{qs}", self.endpoint)
        };
        let (access_key, secret_key) = match &self.auth {
            S3Auth::Bearer(b) => {
                return Ok(self
                    .agent
                    .request(method, &url)
                    .set("Authorization", &format!("Bearer {}", b.token()?)));
            }
            S3Auth::Keys {
                access_key,
                secret_key,
            } => (access_key, secret_key),
        };
        let now = time::OffsetDateTime::now_utc();
        let amz_date = format!(
            "{:04}{:02}{:02}T{:02}{:02}{:02}Z",
            now.year(),
            u8::from(now.month()),
            now.day(),
            now.hour(),
            now.minute(),
            now.second()
        );
        let auth = sigv4(&SigV4 {
            method,
            host: &self.host,
            path,
            query,
            payload_sha,
            amz_date: &amz_date,
            region: &self.region,
            access_key,
            secret_key,
            extra_headers: &[],
        });
        Ok(self
            .agent
            .request(method, &url)
            .set("Host", &self.host)
            .set("X-Amz-Date", &amz_date)
            .set("X-Amz-Content-Sha256", payload_sha)
            .set("Authorization", &auth))
    }

    /// Runs `send` (builds and sends one request). With a bearer token, a
    /// 401 drops the cached token and sends once more with a new one; every
    /// request here is idempotent.
    fn send(&self, send: impl Fn() -> Result<Sent>) -> Result<Sent> {
        let sent = send()?;
        match (&sent, &self.auth) {
            (Err(ureq::Error::Status(401, _)), S3Auth::Bearer(b)) => {
                b.forget();
                send()
            }
            _ => Ok(sent),
        }
    }

    fn head(&self, sha: &str) -> Result<Option<Meta>> {
        let path = self.path(&self.key(sha));
        match self.send(|| Ok(self.request("HEAD", &path, &[], EMPTY_SHA256)?.call()))? {
            Ok(r) => Ok(Some(s3_meta(sha, &r))),
            Err(ureq::Error::Status(404, _)) => Ok(None),
            Err(e) => Err(s3_error("HEAD", e)),
        }
    }

    fn get(&self, sha: &str) -> Result<Option<(Meta, Box<dyn Read + Send>)>> {
        let path = self.path(&self.key(sha));
        match self.send(|| Ok(self.request("GET", &path, &[], EMPTY_SHA256)?.call()))? {
            Ok(r) => Ok(Some((s3_meta(sha, &r), Box::new(r.into_reader())))),
            Err(ureq::Error::Status(404, _)) => Ok(None),
            Err(e) => Err(s3_error("GET", e)),
        }
    }

    fn put(&self, file: &Path, meta: &Meta) -> Result<bool> {
        if self.head(&meta.sha256)?.is_some() {
            return Ok(false);
        }
        // The payload hash of a blob is its id.
        let path = self.path(&self.key(&meta.sha256));
        self.send(|| {
            Ok(self
                .request("PUT", &path, &[], &meta.sha256)?
                .set("Content-Type", &meta.content_type)
                .set("Content-Length", &meta.size.to_string())
                .send(File::open(file)?))
        })?
        .map_err(|e| s3_error("PUT", e))?;
        Ok(true)
    }

    fn list(&self) -> Result<Vec<Meta>> {
        let prefix = format!("{}sha256/", self.prefix);
        let mut out = Vec::new();
        let mut token: Option<String> = None;
        loop {
            let mut query = vec![];
            if let Some(t) = &token {
                query.push(("continuation-token", t.as_str()));
            }
            query.push(("list-type", "2"));
            query.push(("prefix", prefix.as_str()));
            let root = self.path("");
            let body = self
                .send(|| Ok(self.request("GET", &root, &query, EMPTY_SHA256)?.call()))?
                .map_err(|e| s3_error("LIST", e))?
                .into_string()?;
            for item in xml_all(&body, "Contents") {
                let Some(sha) = xml_one(item, "Key").and_then(|k| k.strip_prefix(&prefix)) else {
                    continue;
                };
                if check_sha(sha).is_err() {
                    continue;
                }
                out.push(Meta {
                    sha256: sha.to_string(),
                    size: xml_one(item, "Size")
                        .and_then(|s| s.parse().ok())
                        .unwrap_or(0),
                    content_type: String::new(),
                    created_at: xml_one(item, "LastModified").map(String::from),
                });
            }
            token = match xml_one(&body, "IsTruncated") {
                Some("true") => xml_one(&body, "NextContinuationToken").map(xml_unescape),
                _ => None,
            };
            if token.is_none() {
                return Ok(out);
            }
        }
    }
}

fn s3_meta(sha: &str, r: &ureq::Response) -> Meta {
    Meta {
        sha256: sha.to_string(),
        size: r
            .header("Content-Length")
            .and_then(|s| s.parse().ok())
            .unwrap_or(0),
        content_type: clean_content_type(r.header("Content-Type").unwrap_or("")),
        created_at: None,
    }
}

fn s3_error(op: &str, e: ureq::Error) -> anyhow::Error {
    match e {
        ureq::Error::Status(code, r) => {
            let body = r.into_string().unwrap_or_default();
            let what = xml_one(&body, "Code").unwrap_or("").to_string();
            anyhow::anyhow!("blob store S3 {op}: HTTP {code} {what}")
        }
        e => anyhow::anyhow!("blob store S3 {op}: {e}"),
    }
}

/// Inner text of each `<tag>...</tag>` in `xml` (no nesting of the same tag).
fn xml_all<'a>(xml: &'a str, tag: &str) -> Vec<&'a str> {
    let (open, close) = (format!("<{tag}>"), format!("</{tag}>"));
    let mut out = Vec::new();
    let mut rest = xml;
    while let Some(i) = rest.find(&open) {
        let after = &rest[i + open.len()..];
        let Some(j) = after.find(&close) else { break };
        out.push(&after[..j]);
        rest = &after[j + close.len()..];
    }
    out
}

fn xml_one<'a>(xml: &'a str, tag: &str) -> Option<&'a str> {
    xml_all(xml, tag).into_iter().next()
}

fn xml_unescape(s: &str) -> String {
    s.replace("&lt;", "<")
        .replace("&gt;", ">")
        .replace("&quot;", "\"")
        .replace("&apos;", "'")
        .replace("&amp;", "&")
}

/// SigV4 URI encoding: everything but unreserved characters.
fn uri_encode(s: &str) -> String {
    crate::channel::pct_encode(s)
}

fn canonical_query(query: &[(&str, &str)]) -> String {
    let mut q: Vec<(String, String)> = query
        .iter()
        .map(|(k, v)| (uri_encode(k), uri_encode(v)))
        .collect();
    q.sort();
    q.iter()
        .map(|(k, v)| format!("{k}={v}"))
        .collect::<Vec<_>>()
        .join("&")
}

/// Inputs of one SigV4 signature (service `s3`).
pub struct SigV4<'a> {
    pub method: &'a str,
    pub host: &'a str,
    /// Already URI-encoded path.
    pub path: &'a str,
    pub query: &'a [(&'a str, &'a str)],
    pub payload_sha: &'a str,
    /// `YYYYMMDDTHHMMSSZ`
    pub amz_date: &'a str,
    pub region: &'a str,
    pub access_key: &'a str,
    pub secret_key: &'a str,
    /// More signed headers as (lowercase name, value).
    pub extra_headers: &'a [(&'a str, &'a str)],
}

/// The `Authorization` header value of a SigV4-signed S3 request.
pub fn sigv4(r: &SigV4) -> String {
    let mut headers: Vec<(&str, &str)> = vec![
        ("host", r.host),
        ("x-amz-content-sha256", r.payload_sha),
        ("x-amz-date", r.amz_date),
    ];
    headers.extend_from_slice(r.extra_headers);
    headers.sort();
    let canonical_headers: String = headers
        .iter()
        .map(|(k, v)| format!("{k}:{}\n", v.trim()))
        .collect();
    let signed: Vec<&str> = headers.iter().map(|(k, _)| *k).collect();
    let signed = signed.join(";");
    let canonical = format!(
        "{}\n{}\n{}\n{canonical_headers}\n{signed}\n{}",
        r.method,
        r.path,
        canonical_query(r.query),
        r.payload_sha
    );
    let date = &r.amz_date[..8];
    let scope = format!("{date}/{}/s3/aws4_request", r.region);
    let to_sign = format!(
        "AWS4-HMAC-SHA256\n{}\n{scope}\n{}",
        r.amz_date,
        sha256_hex(canonical.as_bytes())
    );
    let k = hmac_sha256(format!("AWS4{}", r.secret_key).as_bytes(), date.as_bytes());
    let k = hmac_sha256(&k, r.region.as_bytes());
    let k = hmac_sha256(&k, b"s3");
    let k = hmac_sha256(&k, b"aws4_request");
    let sig = hex(&hmac_sha256(&k, to_sign.as_bytes()));
    format!(
        "AWS4-HMAC-SHA256 Credential={}/{scope}, SignedHeaders={signed}, Signature={sig}",
        r.access_key
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn stats_sum_recent_types_and_unreferenced() {
        let meta = |sha: &str, size, ct: &str, at: Option<&str>| Meta {
            sha256: sha.into(),
            size,
            content_type: ct.into(),
            created_at: at.map(String::from),
        };
        let blobs = [
            meta("a", 100, "image/png", Some("2026-11-01T00:00:00Z")),
            meta(
                "b",
                50,
                "text/plain; charset=utf-8",
                Some("2026-11-20T00:00:00Z"),
            ),
            meta("c", 30, "Text/Plain", Some("2026-11-22T10:00:00.000Z")),
            meta("d", 5, "", None),
            meta("e", 1, "application/json", Some("2026-11-19T23:59:59Z")),
        ];
        let since = time::macros::datetime!(2026-11-20 0:00 UTC);
        let s = stats(&blobs, since, 2, |sha| sha == "a" || sha == "c").unwrap();
        assert_eq!(
            s.total,
            Tally {
                count: 5,
                bytes: 186
            }
        );
        assert_eq!(
            s.recent,
            Tally {
                count: 2,
                bytes: 80
            }
        );
        assert_eq!(s.recent_since, "2026-11-20T00:00:00Z");
        let types: Vec<_> = s
            .types
            .iter()
            .map(|t| (t.content_type.as_str(), t.count, t.bytes))
            .collect();
        assert_eq!(types, [("image/png", 1, 100), ("text/plain", 2, 80)]);
        assert_eq!(s.other_types, Tally { count: 2, bytes: 6 });
        assert_eq!(
            s.unreferenced,
            Tally {
                count: 3,
                bytes: 56
            }
        );
        let none = stats(&[], since, 4, |_| false).unwrap();
        assert_eq!(none.total, Tally::default());
        assert!(none.types.is_empty());
    }

    #[test]
    fn hmac_matches_rfc4231_case_2() {
        assert_eq!(
            hex(&hmac_sha256(b"Jefe", b"what do ya want for nothing?")),
            "5bdcc146bf60754e6a042426089575c75a003f089d2739839dec58b964ec3843"
        );
    }

    /// The GET Object example of the AWS SigV4 documentation for S3.
    #[test]
    fn sigv4_matches_the_aws_get_object_example() {
        let auth = sigv4(&SigV4 {
            method: "GET",
            host: "examplebucket.s3.amazonaws.com",
            path: "/test.txt",
            query: &[],
            payload_sha: EMPTY_SHA256,
            amz_date: "20130524T000000Z",
            region: "us-east-1",
            access_key: "AKIAIOSFODNN7EXAMPLE",
            secret_key: "wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY",
            extra_headers: &[("range", "bytes=0-9")],
        });
        assert_eq!(
            auth,
            "AWS4-HMAC-SHA256 Credential=AKIAIOSFODNN7EXAMPLE/20130524/us-east-1/s3/aws4_request, \
             SignedHeaders=host;range;x-amz-content-sha256;x-amz-date, \
             Signature=f0e8bdb87c964420e857bd35b5d6ed310bd44f0170aba48dd91039c6036bdb41"
        );
    }

    #[test]
    fn links_verify_until_expiry_and_reject_tampering() {
        let dir = tempfile::tempdir().unwrap();
        let store = Store::open(&Blobs::default(), &dir.path().join("axe.db")).unwrap();
        let sha = sha256_hex(b"x");
        let path = store.link_path(&sha, Some("a b.txt"), 1000);
        assert!(path.starts_with(&format!("/b/{sha}/a%20b.txt?exp=1000&sig=")));
        let sig = path.rsplit_once("sig=").unwrap().1;
        assert_eq!(
            store.verify_link(&sha, Some("a b.txt"), "1000", sig, 999),
            Ok(())
        );
        assert_eq!(
            store.verify_link(&sha, Some("a b.txt"), "1000", sig, 1000),
            Err(LinkError::Expired)
        );
        assert_eq!(
            store.verify_link(&sha, Some("a b.txt"), "2000", sig, 999),
            Err(LinkError::Invalid)
        );
        assert_eq!(
            store.verify_link(&sha, None, "1000", sig, 999),
            Err(LinkError::Invalid)
        );
        // A second open reuses the key, so links survive a restart.
        let again = Store::open(&Blobs::default(), &dir.path().join("axe.db")).unwrap();
        assert_eq!(again.link_path(&sha, Some("a b.txt"), 1000), path);
    }

    /// Servers that start on one new folder at the same moment.
    #[test]
    fn openers_of_a_new_store_share_one_whole_key() {
        const OPENERS: usize = 16;
        for round in 0..100 {
            let dir = tempfile::tempdir().unwrap();
            let db = dir.path().join("axe.db");
            let start = std::sync::Barrier::new(OPENERS);
            let keys: Vec<Vec<u8>> = std::thread::scope(|s| {
                let open = || {
                    start.wait();
                    Store::open(&Blobs::default(), &db).map(|s| s.key)
                };
                let openers: Vec<_> = (0..OPENERS).map(|_| s.spawn(open)).collect();
                openers
                    .into_iter()
                    .map(|o| o.join().unwrap())
                    .collect::<Result<_>>()
                    .unwrap_or_else(|e| panic!("round {round}: {e:#}"))
            });
            let blobs = dir.path().join("blobs");
            let kept = std::fs::read(blobs.join("link.key")).unwrap();
            assert_eq!(kept.len(), 64);
            assert!(keys.iter().all(|k| *k == kept), "round {round}");
            let mut names: Vec<_> = std::fs::read_dir(&blobs)
                .unwrap()
                .map(|e| e.unwrap().file_name())
                .collect();
            names.sort();
            assert_eq!(names, ["link.key", "sha256", "tmp"], "nothing left behind");
        }
    }

    #[test]
    fn a_new_link_key_is_private_and_an_empty_one_is_refused() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("link.key");
        link_key(&path).unwrap();
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let mode = std::fs::metadata(&path).unwrap().permissions().mode();
            assert_eq!(mode & 0o777, 0o600);
        }
        std::fs::write(&path, "").unwrap();
        let err = link_key(&path).unwrap_err().to_string();
        assert!(err.ends_with("link.key is empty"), "{err}");
    }

    #[test]
    fn sessions_verify_until_expiry_and_reject_tampering() {
        let dir = tempfile::tempdir().unwrap();
        let store = Store::open(&Blobs::default(), &dir.path().join("axe.db")).unwrap();
        let v = store.session_value(1000);
        assert_eq!(store.verify_session(&v, 999), Some(1000));
        assert_eq!(store.verify_session(&v, 1000), None);
        assert_eq!(
            store.verify_session(&v.replace("1000.", "2000."), 999),
            None
        );
        assert_eq!(store.verify_session("1000", 999), None);
        // A link signature is not a session.
        let link = store.link_path(&sha256_hex(b"x"), None, 1000);
        let sig = link.rsplit_once("sig=").unwrap().1;
        assert_eq!(store.verify_session(&format!("1000.{sig}"), 999), None);
    }

    #[test]
    fn tunnel_values_open_one_tunnel_until_expiry() {
        let dir = tempfile::tempdir().unwrap();
        let store = Store::open(&Blobs::default(), &dir.path().join("axe.db")).unwrap();
        let v = store.tunnel_value("abc123", 1000);
        assert!(store.verify_tunnel("abc123", &v, 999));
        assert!(!store.verify_tunnel("abc123", &v, 1000), "expired");
        assert!(!store.verify_tunnel("abc124", &v, 999), "another tunnel");
        assert!(!store.verify_tunnel("abc123", &v.replace("1000.", "2000."), 999));
        assert!(!store.verify_tunnel("abc123", "1000", 999));
        // A read session is not a tunnel value, and the other way round.
        assert!(!store.verify_tunnel("abc123", &store.session_value(1000), 999));
        assert_eq!(store.verify_session(&v, 999), None);
    }

    #[test]
    fn content_types_are_sanitized() {
        assert_eq!(clean_content_type("image/png"), "image/png");
        assert_eq!(
            clean_content_type("text/html; charset=utf-8"),
            "text/html; charset=utf-8"
        );
        assert_eq!(clean_content_type("text/html\r\nX: y"), OCTET_STREAM);
        assert_eq!(clean_content_type(""), OCTET_STREAM);
    }

    #[test]
    fn audio_and_video_types_are_guessed_from_the_name() {
        for (name, ct) in [
            ("clip.mp4", "video/mp4"),
            ("clip.m4v", "video/mp4"),
            ("clip.webm", "video/webm"),
            ("clip.mov", "video/quicktime"),
            ("song.mp3", "audio/mpeg"),
            ("song.m4a", "audio/mp4"),
            ("song.wav", "audio/wav"),
            ("song.ogg", "audio/ogg"),
            ("song.oga", "audio/ogg"),
            ("song.opus", "audio/ogg"),
            ("song.weba", "audio/webm"),
            ("some.dir/My Song.WAV", "audio/wav"),
            ("CLIP.MOV", "video/quicktime"),
            ("song.xyz", OCTET_STREAM),
            ("wav", OCTET_STREAM),
        ] {
            assert_eq!(guess_content_type(name), ct, "{name}");
        }
    }

    /// (request line, Authorization) of each request a mock received.
    type Log = std::sync::Arc<Mutex<Vec<(String, String)>>>;

    /// A one-thread HTTP mock: each request's (request line, Authorization)
    /// is logged and answered by `reply` with (status, body).
    fn mock(reply: impl Fn(&str, usize) -> (u16, String) + Send + 'static) -> (String, Log) {
        use std::io::{BufRead, BufReader};
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let url = format!("http://{}", listener.local_addr().unwrap());
        let log = std::sync::Arc::new(Mutex::new(Vec::new()));
        let seen = std::sync::Arc::clone(&log);
        std::thread::spawn(move || {
            for (n, stream) in listener.incoming().enumerate() {
                let Ok(mut stream) = stream else { return };
                let mut reader = BufReader::new(stream.try_clone().unwrap());
                let mut line = String::new();
                reader.read_line(&mut line).unwrap();
                let (mut auth, mut len) = (String::new(), 0usize);
                loop {
                    let mut h = String::new();
                    reader.read_line(&mut h).unwrap();
                    let h = h.trim_end();
                    if h.is_empty() {
                        break;
                    }
                    let (k, v) = h.split_once(':').unwrap();
                    match k.to_ascii_lowercase().as_str() {
                        "authorization" => auth = v.trim().to_string(),
                        "content-length" => len = v.trim().parse().unwrap(),
                        _ => {}
                    }
                }
                let mut body = vec![0; len];
                reader.read_exact(&mut body).unwrap();
                let line = line.trim_end().to_string();
                let (status, out) = reply(&line, n);
                seen.lock().unwrap().push((line, auth));
                write!(
                    stream,
                    "HTTP/1.1 {status} X\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{out}",
                    out.len()
                )
                .unwrap();
            }
        });
        (url, log)
    }

    fn bearer_s3(bucket: &str, token_url: &str) -> S3 {
        S3::new(&BlobsS3 {
            endpoint: bucket.into(),
            bucket: "b".into(),
            region: "auto".into(),
            prefix: String::new(),
            path_style: true,
            access_key_id_file: None,
            secret_access_key_file: None,
            bearer_token_url: Some(format!("{token_url}/token")),
            bearer_token_headers: [("Metadata-Flavor".to_string(), "Google".to_string())].into(),
        })
        .unwrap()
    }

    /// `[blobs.s3] bearer_token_url`: requests carry the cached token; a 401
    /// fetches a new one and retries once; a second 401 is an error; a
    /// token near its expiry is fetched again.
    #[test]
    fn bearer_auth_caches_refreshes_and_retries_once_on_401() {
        let sha = "a".repeat(64);
        let (tokens, token_log) = mock(|_, n| {
            (
                200,
                format!(r#"{{"access_token":"t{n}","expires_in":3600}}"#),
            )
        });
        // Bucket: 404, then 401 then 200, then 401 twice.
        let (bucket, bucket_log) = mock(|_, n| match n {
            0 => (404, String::new()),
            1 | 3 | 4 => (401, String::new()),
            _ => (200, String::new()),
        });
        let s3 = bearer_s3(&bucket, &tokens);
        assert!(s3.head(&sha).unwrap().is_none());
        assert!(s3.head(&sha).unwrap().is_some(), "retried after 401");
        let err = s3.head(&sha).unwrap_err().to_string();
        assert!(err.contains("401"), "{err}");
        let auth: Vec<String> = bucket_log
            .lock()
            .unwrap()
            .iter()
            .map(|(_, a)| a.clone())
            .collect();
        assert_eq!(
            auth,
            [
                "Bearer t0",
                "Bearer t0",
                "Bearer t1",
                "Bearer t1",
                "Bearer t2"
            ]
        );
        let fetched = token_log.lock().unwrap().clone();
        assert_eq!(fetched.len(), 3);
        assert!(
            fetched.iter().all(|(l, _)| l == "GET /token HTTP/1.1"),
            "{fetched:?}"
        );
        assert!(bucket_log.lock().unwrap()[0]
            .0
            .starts_with(&format!("HEAD /b/sha256/{sha} ")));

        // A token that lives under the margin is fetched again each time
        // its half-life has passed (here: at once).
        let (tokens, token_log) =
            mock(|_, n| (200, format!(r#"{{"access_token":"s{n}","expires_in":1}}"#)));
        let (bucket, bucket_log) = mock(|_, _| (404, String::new()));
        let s3 = bearer_s3(&bucket, &tokens);
        s3.head(&sha).unwrap();
        s3.head(&sha).unwrap();
        assert_eq!(token_log.lock().unwrap().len(), 2);
        let auth: Vec<String> = bucket_log
            .lock()
            .unwrap()
            .iter()
            .map(|(_, a)| a.clone())
            .collect();
        assert_eq!(auth, ["Bearer s0", "Bearer s1"]);

        // A token endpoint that fails is the request's error.
        let (tokens, _) = mock(|_, _| (500, String::new()));
        let err = bearer_s3(&bucket, &tokens)
            .head(&sha)
            .unwrap_err()
            .to_string();
        assert!(err.contains("token"), "{err}");
    }
}
