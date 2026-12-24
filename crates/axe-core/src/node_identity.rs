//! Node-owned identity (store doc harvis/docs/decisions/axe-multi-node-ux.md,
//! decision C): a node makes its own Ed25519 keypair on its host (a `0600`
//! file beside its config; the private key never leaves it), joins a server
//! with a 10-minute join code (`POST /api/nodes/join` pins its public key
//! and machine id on its `nodes` row), and then proves it holds the key on
//! every request with a short-lived signed token ([`Identity::token`])
//! instead of a static bearer secret.
//!
//! A token carries the node's reconnect epoch: the node raises it at each
//! start ([`Identity::next_epoch`]) and the server keeps the highest one it
//! saw at register. A token whose epoch is below it comes from a clone or a
//! stale backup: the server refuses it and alerts the owner (`nodes_api.rs`).
//!
//! Join codes ([`create_code`], [`join`]) are single-use and stored hashed.
use crate::telemetry::child::Start as _;
use crate::telemetry::names::Program;
use std::path::{Path, PathBuf};

use anyhow::{bail, Context, Result};
use base64::engine::general_purpose::URL_SAFE_NO_PAD as B64;
use base64::Engine as _;
use ring::signature::{self, Ed25519KeyPair, KeyPair as _};
use rusqlite::{params, Connection, OptionalExtension, Transaction};
use serde::{Deserialize, Serialize};

/// How long a join code works.
pub const CODE_TTL: i64 = 600;
/// A signed token's prefix (`Authorization: Bearer axen1.<payload>.<sig>`).
pub const TOKEN_PREFIX: &str = "axen1.";
/// How long a signed token is good for after it was made, and how far in
/// the future its time may be (clock skew).
pub const TOKEN_TTL: i64 = 300;
const TOKEN_SKEW: i64 = 60;
/// What a token signs for: no other signature of the key is a token.
const AUDIENCE: &str = "axe-node";

/// The file a node keeps its identity in: `$AXE_NODE_IDENTITY`, else
/// `node-identity.json` beside the config.
pub fn path() -> PathBuf {
    match std::env::var_os("AXE_NODE_IDENTITY").filter(|p| !p.is_empty()) {
        Some(p) => PathBuf::from(p),
        None => crate::config::beside_config("node-identity.json"),
    }
}

/// A node's identity on its host: its keypair (PKCS#8) and, once joined,
/// the server and the node name it was enrolled as.
#[derive(Clone, Serialize, Deserialize)]
pub struct Identity {
    /// PKCS#8 v2 of the Ed25519 keypair, base64url.
    key: String,
    #[serde(default)]
    pub server: Option<String>,
    #[serde(default)]
    pub name: Option<String>,
    /// The reconnect epoch of this start ([`Identity::next_epoch`]).
    #[serde(default)]
    pub epoch: i64,
    #[serde(skip)]
    pair: Option<std::sync::Arc<Ed25519KeyPair>>,
}

impl std::fmt::Debug for Identity {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("Identity")
            .field("server", &self.server)
            .field("name", &self.name)
            .field("epoch", &self.epoch)
            .field("pubkey", &self.pubkey())
            .finish()
    }
}

impl Identity {
    /// A new keypair, not joined anywhere.
    pub fn generate() -> Result<Identity> {
        let rng = ring::rand::SystemRandom::new();
        let doc = Ed25519KeyPair::generate_pkcs8(&rng)
            .map_err(|_| anyhow::anyhow!("generating an Ed25519 key failed"))?;
        Identity {
            key: B64.encode(doc.as_ref()),
            server: None,
            name: None,
            epoch: 0,
            pair: None,
        }
        .loaded()
    }

    fn loaded(mut self) -> Result<Identity> {
        let der = B64.decode(&self.key).context("node identity key")?;
        let pair = Ed25519KeyPair::from_pkcs8(&der)
            .map_err(|_| anyhow::anyhow!("node identity key is not an Ed25519 PKCS#8 key"))?;
        self.pair = Some(std::sync::Arc::new(pair));
        Ok(self)
    }

    fn pair(&self) -> &Ed25519KeyPair {
        self.pair.as_deref().expect("identity loaded")
    }

    /// The public key, base64url (32 bytes).
    pub fn pubkey(&self) -> String {
        self.pair
            .as_deref()
            .map(|p| B64.encode(p.public_key().as_ref()))
            .unwrap_or_default()
    }

    /// Reads the identity at `path`; `None` when there is none.
    pub fn load(path: &Path) -> Result<Option<Identity>> {
        let text = match std::fs::read(path) {
            Ok(t) => t,
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(None),
            Err(e) => return Err(e).with_context(|| format!("read {}", path.display())),
        };
        let id: Identity = serde_json::from_slice(&text)
            .with_context(|| format!("node identity {}", path.display()))?;
        Ok(Some(id.loaded()?))
    }

    /// Writes the identity to `path`, readable by its owner only.
    pub fn save(&self, path: &Path) -> Result<()> {
        use std::io::Write;
        if let Some(dir) = path.parent().filter(|d| !d.as_os_str().is_empty()) {
            std::fs::create_dir_all(dir).with_context(|| format!("create {}", dir.display()))?;
        }
        let tmp = path.with_extension("tmp");
        {
            let mut opts = std::fs::OpenOptions::new();
            opts.create(true).truncate(true).write(true);
            #[cfg(unix)]
            {
                use std::os::unix::fs::OpenOptionsExt;
                opts.mode(0o600);
            }
            let mut f = opts
                .open(&tmp)
                .with_context(|| format!("write {}", tmp.display()))?;
            f.write_all(&serde_json::to_vec_pretty(self)?)?;
            f.sync_all()?;
        }
        std::fs::rename(&tmp, path).with_context(|| format!("write {}", path.display()))?;
        Ok(())
    }

    /// Raises the reconnect epoch for this start and saves it before any
    /// request carries it, so a later start never repeats an epoch.
    pub fn next_epoch(&mut self, path: &Path) -> Result<i64> {
        self.epoch += 1;
        self.save(path)?;
        Ok(self.epoch)
    }

    /// A token for the node named in the identity, made at `now`.
    pub fn token(&self, now: i64) -> Result<String> {
        let name = self
            .name
            .as_deref()
            .context("this node identity has not joined a server (axe node join)")?;
        let payload = B64.encode(
            serde_json::to_vec(&Claims {
                aud: AUDIENCE.into(),
                node: name.into(),
                epoch: self.epoch,
                iat: now,
            })
            .expect("claims serialize"),
        );
        let sig = B64.encode(self.pair().sign(payload.as_bytes()).as_ref());
        Ok(format!("{TOKEN_PREFIX}{payload}.{sig}"))
    }
}

/// What a signed token says.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Claims {
    pub aud: String,
    /// The node name (`nodes.name`).
    pub node: String,
    pub epoch: i64,
    /// When the node made it (epoch seconds).
    pub iat: i64,
}

/// Whether `bearer` is a signed node token (not an API key).
pub fn is_token(bearer: &str) -> bool {
    bearer.starts_with(TOKEN_PREFIX)
}

/// The claims of a signed token, unverified: which node it names.
pub fn claims(token: &str) -> Result<Claims> {
    let rest = token
        .strip_prefix(TOKEN_PREFIX)
        .context("not a node token")?;
    let (payload, _) = rest.split_once('.').context("malformed node token")?;
    let c: Claims = serde_json::from_slice(&B64.decode(payload).context("node token payload")?)
        .context("node token payload")?;
    if c.aud != AUDIENCE {
        bail!("not a node token");
    }
    Ok(c)
}

/// Checks `token` against public key `pubkey` (base64url) at `now`: its
/// signature and its time. Returns its claims.
pub fn verify(token: &str, pubkey: &str, now: i64) -> Result<Claims> {
    let c = claims(token)?;
    let rest = &token[TOKEN_PREFIX.len()..];
    let (payload, sig) = rest.split_once('.').context("malformed node token")?;
    let key = B64.decode(pubkey).context("node public key")?;
    let sig = B64.decode(sig).context("node token signature")?;
    signature::UnparsedPublicKey::new(&signature::ED25519, &key)
        .verify(payload.as_bytes(), &sig)
        .map_err(|_| anyhow::anyhow!("bad node token signature"))?;
    if c.iat > now + TOKEN_SKEW || now - c.iat > TOKEN_TTL {
        bail!("node token expired (made at {}, now {now})", c.iat);
    }
    Ok(c)
}

/// Whether `pubkey` is a base64url Ed25519 public key (32 bytes).
pub fn check_pubkey(pubkey: &str) -> Result<()> {
    match B64.decode(pubkey.trim()) {
        Ok(k) if k.len() == 32 => Ok(()),
        _ => bail!("pubkey must be an Ed25519 public key, 32 bytes base64url"),
    }
}

/// The prefix of a macOS machine id ([`machine_id`]): its hardware UUID.
pub const MACOS_ID_PREFIX: &str = "macos:";

/// This host's machine id: on macOS its hardware UUID (`macos:<UUID>`,
/// `gethostuuid`); else `/etc/machine-id` (or D-Bus's copy), else the host
/// name. A clone of a VM may share it; the reconnect epoch tells those
/// apart. macOS once used the host name, which it changes with the network
/// (`mac` on one, `macbook-pro` on another): a node joined with one was
/// refused as another machine (task 4237; the server moves such a node to
/// its hardware id, `nodes_api.rs` `check_register`).
pub fn machine_id() -> String {
    #[cfg(target_os = "macos")]
    if let Some(id) = mac_hardware_uuid() {
        return format!("{MACOS_ID_PREFIX}{id}");
    }
    for p in ["/etc/machine-id", "/var/lib/dbus/machine-id"] {
        if let Ok(s) = std::fs::read_to_string(p) {
            let s = s.trim();
            if !s.is_empty() {
                return s.to_string();
            }
        }
    }
    host_name()
}

/// This Mac's hardware UUID (`gethostuuid`, as `IOPlatformUUID`), upper
/// case and hyphenated; `None` when the kernel does not say.
#[cfg(target_os = "macos")]
fn mac_hardware_uuid() -> Option<String> {
    let mut id = [0u8; 16];
    let wait = libc::timespec {
        tv_sec: 1,
        tv_nsec: 0,
    };
    // SAFETY: `id` is the 16-byte buffer gethostuuid writes; `wait` lives
    // for the call.
    if unsafe { libc::gethostuuid(id.as_mut_ptr(), &wait) } != 0 || id == [0u8; 16] {
        return None;
    }
    Some(
        uuid::Uuid::from_bytes(id)
            .hyphenated()
            .to_string()
            .to_ascii_uppercase(),
    )
}

/// Whether a node pinned to machine id `pinned` that now says `given` is
/// the same Mac moving from its host name (what macOS nodes sent before
/// task 4237) to its hardware id ([`machine_id`]), not another machine.
pub fn moves_to_hardware_id(pinned: &str, given: &str) -> bool {
    given.starts_with(MACOS_ID_PREFIX) && !pinned.starts_with(MACOS_ID_PREFIX)
}

/// Pins node `name` to machine id `machine` ([`moves_to_hardware_id`]).
pub fn repin_machine(conn: &Connection, name: &str, machine: &str) -> Result<()> {
    conn.execute(
        "UPDATE nodes SET machine_id=?2 WHERE name=?1 AND state != 'removed'",
        params![name, machine],
    )?;
    Ok(())
}

/// The host name, `node` when unknown: the default node name to join as.
pub fn host_name() -> String {
    let raw = std::fs::read_to_string("/proc/sys/kernel/hostname")
        .ok()
        .or_else(|| std::env::var("HOSTNAME").ok())
        .or_else(|| {
            std::process::Command::new("hostname")
                .output_as(Program::Tool)
                .ok()
                .map(|o| String::from_utf8_lossy(&o.stdout).into_owned())
        })
        .unwrap_or_default();
    let name: String = raw
        .trim()
        .split('.')
        .next()
        .unwrap_or("")
        .chars()
        .filter(|c| c.is_ascii_alphanumeric() || matches!(c, '-' | '_'))
        .take(60)
        .collect();
    if name.is_empty() {
        "node".into()
    } else {
        name.to_ascii_lowercase()
    }
}

/// A join code as the owner reads and types it: 16 letters and digits in
/// four groups (80 random bits).
fn new_code() -> String {
    const ALPHABET: &[u8] = b"ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
    let mut raw = [0u8; 16];
    rand_core::RngCore::fill_bytes(&mut rand_core::OsRng, &mut raw);
    let chars: Vec<char> = raw
        .iter()
        .map(|b| ALPHABET[(*b as usize) % ALPHABET.len()] as char)
        .collect();
    chars
        .chunks(4)
        .map(|c| c.iter().collect::<String>())
        .collect::<Vec<_>>()
        .join("-")
}

/// A code as stored: dashes and case do not count.
fn code_hash(code: &str) -> String {
    let norm: String = code
        .chars()
        .filter(|c| c.is_ascii_alphanumeric())
        .map(|c| c.to_ascii_uppercase())
        .collect();
    crate::iam::hash(&norm)
}

/// A new join code (`POST /api/nodes/join-codes`), good for [`CODE_TTL`]
/// from `now`, for a node named `name` (else the name it asks for). Returns
/// the code (shown once) and when it expires.
pub fn create_code(
    tx: &Transaction,
    name: Option<&str>,
    by: &str,
    now: i64,
) -> Result<(String, i64)> {
    let name = name
        .map(str::trim)
        .filter(|n| !n.is_empty())
        .map(crate::node_bind::name)
        .transpose()?;
    tx.execute(
        "DELETE FROM node_join_codes WHERE expires_at < ?1",
        [now - 86400],
    )?;
    let code = new_code();
    let expires = now + CODE_TTL;
    tx.execute(
        "INSERT INTO node_join_codes(code_hash, name, created_at, expires_at, created_by)
         VALUES(?1, ?2, ?3, ?4, ?5)",
        params![code_hash(&code), name, crate::db::now(), expires, by],
    )?;
    Ok((code, expires))
}

/// What a node sends to join (`POST /api/nodes/join`).
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct JoinRequest {
    pub code: String,
    pub pubkey: String,
    pub machine_id: String,
    /// The name it would like (its host name); the code's name wins.
    #[serde(default)]
    pub name: Option<String>,
    #[serde(default)]
    pub os: Option<String>,
    #[serde(default)]
    pub arch: Option<String>,
}

/// The first free node name from `base`: `base`, else `base-2`, `base-3`,
/// ... A name any node ever had (removed ones too) is never reused: a slot
/// is one machine's context.
fn free_name(conn: &Connection, base: &str) -> Result<String> {
    let taken = |n: &str| -> Result<bool> {
        Ok(conn
            .query_row("SELECT 1 FROM nodes WHERE name=?1", [n], |_| Ok(()))
            .optional()?
            .is_some())
    };
    if !taken(base)? {
        return Ok(base.to_string());
    }
    for i in 2..10_000 {
        let n = format!("{base}-{i}");
        if !taken(&n)? {
            return Ok(n);
        }
    }
    bail!("no free node name from {base}");
}

/// What [`join`] enrolled.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Joined {
    pub name: String,
    /// The key row that stands for the node's signed tokens (its secret is
    /// never shown or sent).
    pub token: i64,
}

/// Enrolls the node `req` describes with a live join code: a new `active`
/// node under a free name ([`free_name`]) with its public key and machine
/// id pinned, and a key row bound to it that its signed tokens resolve to.
/// The code is used up.
pub fn join(tx: &Transaction, req: &JoinRequest, by: &crate::iam::By, now: i64) -> Result<Joined> {
    check_pubkey(&req.pubkey)?;
    let machine = req.machine_id.trim();
    if machine.is_empty() || machine.len() > 200 {
        bail!("machine_id must be 1..=200 characters");
    }
    let hash = code_hash(&req.code);
    let named: Option<Option<String>> = tx
        .query_row(
            "SELECT name FROM node_join_codes WHERE code_hash=?1 AND used_at IS NULL AND expires_at >= ?2",
            params![hash, now],
            |r| r.get(0),
        )
        .optional()?;
    let Some(named) = named else {
        bail!("invalid, used or expired join code: ask for a new one (they last 10 minutes)");
    };
    let base = match named {
        Some(n) => n,
        None => match req.name.as_deref().map(str::trim).filter(|n| !n.is_empty()) {
            Some(n) => crate::node_bind::name(n)?,
            None => "node".to_string(),
        },
    };
    let name = free_name(tx, &base)?;
    let short = |v: &Option<String>| v.as_deref().map(|s| s.chars().take(40).collect::<String>());
    tx.execute(
        "INSERT INTO nodes(name, state, created_at, pubkey, machine_id, os, arch, reconnect_epoch)
         VALUES(?1, 'active', ?2, ?3, ?4, ?5, ?6, 0)",
        params![
            name,
            crate::db::now(),
            req.pubkey.trim(),
            machine,
            short(&req.os),
            short(&req.arch)
        ],
    )?;
    tx.execute(
        "UPDATE node_join_codes SET used_at=?2, used_by=?3 WHERE code_hash=?1",
        params![hash, crate::db::now(), name],
    )?;
    let (token, _secret) = crate::node_bind::mint_key(tx, &name, by, now)?;
    Ok(Joined { name, token })
}

/// The pinned identity of node `name`: its public key and the highest
/// reconnect epoch it proved; `None` for a node without one.
pub fn pinned(conn: &Connection, name: &str) -> Result<Option<(String, i64)>> {
    Ok(conn
        .query_row(
            "SELECT pubkey, reconnect_epoch FROM nodes WHERE name=?1 AND pubkey IS NOT NULL
              AND state != 'removed'",
            [name],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )
        .optional()?)
}

/// A verified signed token: the node, the key row it stands for and the
/// epoch it carries.
#[derive(Debug, Clone)]
pub struct Verified {
    pub claims: Claims,
    pub token_id: i64,
    /// The highest epoch the server holds for the node.
    pub pinned_epoch: i64,
}

/// Resolves a signed token at `now`: the node it names must have a pinned
/// key that signed it and a live key row. `Ok(None)`: not valid.
pub fn resolve(conn: &Connection, token: &str, now: i64) -> Result<Option<Verified>> {
    let Ok(c) = claims(token) else {
        return Ok(None);
    };
    let Some((pubkey, pinned_epoch)) = pinned(conn, &c.node)? else {
        return Ok(None);
    };
    let Ok(claims) = verify(token, &pubkey, now) else {
        return Ok(None);
    };
    let Some(token_id) = crate::node_bind::keys(conn, &c.node, now)?
        .into_iter()
        .next()
    else {
        return Ok(None);
    };
    Ok(Some(Verified {
        claims,
        token_id,
        pinned_epoch,
    }))
}

/// Records epoch `epoch` for node `name` at its register: the highest one
/// seen. `Err`: it is below the one held (a clone or a stale backup).
pub fn advance_epoch(conn: &Connection, name: &str, epoch: i64) -> Result<()> {
    let held: Option<i64> = conn
        .query_row(
            "SELECT reconnect_epoch FROM nodes WHERE name=?1",
            [name],
            |r| r.get(0),
        )
        .optional()?;
    let Some(held) = held else {
        bail!("node {name} not found");
    };
    if epoch < held {
        bail!(StaleEpoch { held, given: epoch });
    }
    conn.execute(
        "UPDATE nodes SET reconnect_epoch=?2 WHERE name=?1 AND reconnect_epoch < ?2",
        params![name, epoch],
    )?;
    Ok(())
}

/// A reconnect below the epoch the server holds.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct StaleEpoch {
    pub held: i64,
    pub given: i64,
}

impl std::fmt::Display for StaleEpoch {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(
            f,
            "stale reconnect epoch {} (the server holds {}): a clone or a restored backup of this node",
            self.given, self.held
        )
    }
}

impl std::error::Error for StaleEpoch {}

/// Joins server `server` with `code`: makes (or reuses) the keypair at
/// `path`, sends its public key and this host's machine id, and saves the
/// node name the server enrolled. `name`: the name to ask for (default:
/// the host name).
pub fn join_server(path: &Path, server: &str, code: &str, name: Option<&str>) -> Result<Identity> {
    let mut id = match Identity::load(path)? {
        Some(id) if id.name.is_some() => bail!(
            "{} already holds the identity of node {} on {}; remove it to join again",
            path.display(),
            id.name.as_deref().unwrap_or_default(),
            id.server.as_deref().unwrap_or("a server")
        ),
        Some(id) => id,
        None => Identity::generate()?,
    };
    // The key exists on disk before it is sent anywhere.
    id.save(path)?;
    let client = crate::client::Client::at(server.to_string(), "node".into()).anonymous();
    let req = JoinRequest {
        code: code.trim().to_string(),
        pubkey: id.pubkey(),
        machine_id: machine_id(),
        name: Some(name.map(str::to_string).unwrap_or_else(host_name)),
        os: Some(std::env::consts::OS.into()),
        arch: Some(std::env::consts::ARCH.into()),
    };
    let v: serde_json::Value =
        client.send("POST", "/api/nodes/join", serde_json::to_value(&req)?)?;
    let enrolled = v["name"]
        .as_str()
        .context("the server did not name the node")?
        .to_string();
    id.name = Some(enrolled);
    id.server = Some(server.trim_end_matches('/').to_string());
    id.save(path)?;
    Ok(id)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_token_verifies_with_its_key_only_and_expires() {
        let mut id = Identity::generate().unwrap();
        id.name = Some("mac".into());
        id.epoch = 3;
        let t = id.token(1000).unwrap();
        assert!(is_token(&t));
        let c = verify(&t, &id.pubkey(), 1010).unwrap();
        assert_eq!((c.node.as_str(), c.epoch, c.iat), ("mac", 3, 1000));
        let other = Identity::generate().unwrap();
        assert!(verify(&t, &other.pubkey(), 1010).is_err());
        assert!(verify(&t, &id.pubkey(), 1000 + TOKEN_TTL + 1).is_err());
        assert!(verify(&t, &id.pubkey(), 1000 - TOKEN_SKEW - 1).is_err());
        // A payload changed after signing fails.
        let rest = &t[TOKEN_PREFIX.len()..];
        let (_, sig) = rest.split_once('.').unwrap();
        let forged = B64.encode(br#"{"aud":"axe-node","node":"other","epoch":3,"iat":1000}"#);
        assert!(verify(&format!("{TOKEN_PREFIX}{forged}.{sig}"), &id.pubkey(), 1010).is_err());
    }

    #[test]
    fn an_identity_round_trips_its_file_and_raises_its_epoch() {
        let dir = tempfile::tempdir().unwrap();
        let p = dir.path().join("id.json");
        assert!(Identity::load(&p).unwrap().is_none());
        let mut id = Identity::generate().unwrap();
        id.name = Some("n".into());
        id.save(&p).unwrap();
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let mode = std::fs::metadata(&p).unwrap().permissions().mode() & 0o777;
            assert_eq!(mode, 0o600);
        }
        let mut back = Identity::load(&p).unwrap().unwrap();
        assert_eq!(back.pubkey(), id.pubkey());
        assert_eq!(back.next_epoch(&p).unwrap(), 1);
        assert_eq!(back.next_epoch(&p).unwrap(), 2);
        assert_eq!(Identity::load(&p).unwrap().unwrap().epoch, 2);
    }

    #[test]
    fn codes_ignore_case_and_dashes() {
        let c = new_code();
        assert_eq!(c.len(), 19, "{c}");
        assert_eq!(code_hash(&c), code_hash(&c.to_lowercase().replace('-', "")));
    }
}
