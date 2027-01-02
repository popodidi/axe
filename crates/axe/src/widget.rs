//! `axe widget`: author, publish and live-preview store canvas widgets.
//!
//! A store widget is two store objects and nothing else: its bundle, an
//! immutable blob, and its manifest doc at `widgets/<id>/manifest.json`
//! whose `entry.ref` is `blob:<sha256>` (`docs/user/guides/desktop.md`, Store
//! widgets). There is no server registry: every verb here is a thin
//! wrapper over `POST /api/blobs`, the doc ops and `axe rc do`.
use std::collections::BTreeMap;
use std::path::{Path, PathBuf};
use std::time::{Duration, SystemTime};

use anyhow::{bail, Context, Result};
use clap::Subcommand;
use serde_json::{json, Value};

use crate::client::Client;

/// The manifest contract Desktop and the phone validate (`packages/client-core/src/widget-contract.ts`).
pub const SCHEMA_VERSION: &str = "canvas.widget.v1";
/// Largest bundle they mount (`MAX_WIDGET_BUNDLE_BYTES`,
/// `packages/client-core/src/widget-sandbox.ts`).
pub const MAX_BUNDLE_BYTES: usize = 2 * 1024 * 1024;
/// Where a widget's manifest doc lives in the store.
pub const PREFIX: &str = "widgets/";
const DEFAULT_ENTRY: &str = "index.js";
const DEFAULT_OUT: &str = "dist";

#[derive(Subcommand, Clone)]
pub enum WidgetCmd {
    /// Write a starter widget: manifest.json and index.js
    ///
    /// The starter is read-only and styled only with the sandbox's Quiet
    /// tokens, so it matches the canvas in light and dark. Never overwrites
    Init {
        /// Folder to create (it may exist, but not hold manifest.json or index.js)
        dir: PathBuf,
        /// Widget id: lowercase letters, digits, `.`, `_`, `-` (default: the folder name)
        #[arg(long)]
        id: Option<String>,
        /// Pane title (default: from the id)
        #[arg(long)]
        title: Option<String>,
    },
    /// Check and pack a widget folder into one bundle and its manifest
    ///
    /// Runs --build first when given, then checks the entry file is one
    /// self-contained ES module (no imports: the sandbox has no network) of at
    /// most 2 MiB and the manifest is a valid store `canvas.widget.v1`,
    /// and writes `bundle.js` and `manifest.json` (its `entry.ref` stamped
    /// with the bundle's `blob:<sha256>`) to --out. Needs no server
    Pack {
        #[command(flatten)]
        src: Source,
        #[arg(long)]
        json: bool,
    },
    /// Pack, upload the bundle as a blob and write widgets/<id>/manifest.json
    ///
    /// The manifest doc is shared with everyone on the instance (the same
    /// permission as any doc); each publish that changes it is a new version
    /// (`axe doc log widgets/<id>/manifest.json`).
    /// With a `glance` in the manifest, says what a phone's tile cannot show
    /// of that doc
    Publish {
        #[command(flatten)]
        src: Source,
        /// Change message (default: `publish <id> <version> (blob:<sha>)`)
        #[arg(long, short)]
        message: Option<String>,
        #[arg(long)]
        json: bool,
    },
    /// Publish, open the widget in Axe Desktop, and republish and remount it on every save
    ///
    /// Publishes, then opens a canvas pane (`workspace.pane.open`), or
    /// reloads --pane, through remote control. It then watches the folder
    /// (polling; --out, node_modules and dot folders are skipped) and on each
    /// change packs, publishes and remounts the pane in place
    /// (`workspace.pane.configure`), printing its status and any error. A
    /// failed build or pack is printed and the watch goes on. Ctrl-C stops
    Dev {
        #[command(flatten)]
        src: Source,
        /// Remount this pane instead of opening a new one
        #[arg(long)]
        pane: Option<String>,
        /// The remote-control client: its name or id (`axe rc list`); default the only one
        #[arg(long, env = "AXE_RC_CLIENT")]
        client: Option<String>,
        /// How often to look for changes, in milliseconds
        #[arg(long, default_value_t = 500, value_parser = clap::value_parser!(u64).range(100..=10_000))]
        interval: u64,
    },
    /// The store's widgets: id, version, title and bundle
    ///
    /// Under a widget whose glance doc a phone's tile cannot show, or only in
    /// part, says why
    List {
        #[arg(long)]
        json: bool,
    },
    /// Remove a widget's folder (widgets/<id>) from the store
    ///
    /// A new doc version that deletes it, so `axe doc log` keeps its
    /// history; open panes show it as removed. Bundle blobs are immutable
    /// and stay
    Rm {
        id: String,
        #[arg(long)]
        json: bool,
    },
}

#[derive(clap::Args, Clone)]
pub struct Source {
    /// Widget folder holding manifest.json (default: the current folder)
    #[arg(default_value = ".")]
    dir: PathBuf,
    /// The ES module to pack, relative to the folder (default: index.js)
    #[arg(long, default_value = DEFAULT_ENTRY)]
    entry: PathBuf,
    /// A shell command run in the folder before packing, e.g. a bundler that
    /// writes the entry (`esbuild src/main.ts --bundle --format=esm --outfile=index.js`)
    #[arg(long)]
    build: Option<String>,
    /// Folder to write bundle.js and manifest.json to, relative to the folder (default: dist)
    #[arg(long, default_value = DEFAULT_OUT)]
    out: PathBuf,
}

pub fn run(client: &dyn Fn() -> Client, cmd: &WidgetCmd) -> Result<()> {
    match cmd {
        WidgetCmd::Init { dir, id, title } => {
            let id = match id {
                Some(id) => id.clone(),
                None => dir_id(dir)?,
            };
            check_id(&id)?;
            let title = title.clone().unwrap_or_else(|| title_from_id(&id));
            init(dir, &id, &title)?;
            println!("{}  {id}", dir.display());
            println!(
                "next: axe widget dev {}   (or: axe widget publish)",
                dir.display()
            );
        }
        WidgetCmd::Pack { src, json } => {
            let p = pack(src)?;
            if *json {
                return print_json(&p.summary());
            }
            println!(
                "{}  {} bytes  {}",
                p.entry_ref(),
                p.size,
                p.bundle_path.display()
            );
            println!("{}  {}", p.version(), p.manifest_path.display());
        }
        WidgetCmd::Publish { src, message, json } => {
            let c = client();
            let p = pack(src)?;
            let v = publish(&c, &p, message.as_deref())?;
            if *json {
                return print_json(&v);
            }
            print_published(&v);
        }
        WidgetCmd::Dev {
            src,
            pane,
            client: target,
            interval,
        } => dev(
            &client(),
            src,
            pane.as_deref(),
            target.as_deref(),
            Duration::from_millis(*interval),
        )?,
        WidgetCmd::List { json } => {
            let rows = list(&client())?;
            if *json {
                return print_json(&rows);
            }
            if rows.is_empty() {
                println!("no widgets: axe widget init <dir>, then axe widget publish <dir>");
            }
            for r in &rows {
                match r["error"].as_str() {
                    Some(e) => println!("{}  (invalid: {e})", r["id"].as_str().unwrap_or("")),
                    None => println!(
                        "{}  {}  {}  {}",
                        r["id"].as_str().unwrap_or(""),
                        r["version"].as_str().unwrap_or(""),
                        r["entry"].as_str().unwrap_or(""),
                        r["title"].as_str().unwrap_or("")
                    ),
                }
                print_glance(&r["glance"]);
            }
        }
        WidgetCmd::Rm { id, json } => {
            check_id(id)?;
            let c = client();
            let path = format!("{PREFIX}{id}");
            use axe_service::ops::doc as op;
            let v: Value = c.send(
                op::RM.method(),
                &op::RM.url(&[&path]),
                serde_json::to_value(op::Rm { detach: false })?,
            )?;
            if *json {
                return print_json(&v);
            }
            println!(
                "{path} removed at {}",
                v["version"].as_str().map_or("", |s| &s[..s.len().min(12)])
            );
        }
    }
    Ok(())
}

fn print_json<T: serde::Serialize>(v: &T) -> Result<()> {
    println!("{}", serde_json::to_string_pretty(v)?);
    Ok(())
}

// ---------- ids and the manifest ----------

/// `WIDGET_ID_RE` in `widget-contract.ts`: `^[a-z0-9][a-z0-9._-]{0,63}$`, and
/// never the bundled `axe.*` namespace.
pub fn check_id(id: &str) -> Result<()> {
    let ok = !id.is_empty()
        && id.len() <= 64
        && id
            .bytes()
            .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b"._-".contains(&b))
        && id
            .bytes()
            .next()
            .is_some_and(|b| b.is_ascii_lowercase() || b.is_ascii_digit());
    if !ok {
        bail!("widget id {id:?}: 1-64 of a-z, 0-9, '.', '_', '-', starting with a letter or digit");
    }
    if id.starts_with("axe.") {
        bail!("widget id {id:?}: axe.* ids are Desktop's bundled presets");
    }
    Ok(())
}

fn dir_id(dir: &Path) -> Result<String> {
    let abs = std::path::absolute(dir)?;
    let name = abs
        .file_name()
        .map(|n| n.to_string_lossy().to_lowercase())
        .unwrap_or_default();
    let id: String = name
        .chars()
        .map(|c| {
            if c.is_ascii_alphanumeric() || "._-".contains(c) {
                c
            } else {
                '-'
            }
        })
        .collect();
    let id = id
        .trim_matches(|c: char| !c.is_ascii_alphanumeric())
        .to_string();
    if id.is_empty() {
        bail!("cannot name a widget after {}: give --id", dir.display());
    }
    Ok(id)
}

fn title_from_id(id: &str) -> String {
    id.split(['-', '_', '.'])
        .filter(|w| !w.is_empty())
        .map(|w| {
            let mut c = w.chars();
            c.next()
                .map(|f| f.to_uppercase().chain(c).collect::<String>())
                .unwrap_or_default()
        })
        .collect::<Vec<_>>()
        .join(" ")
}

fn is_semver(v: &str) -> bool {
    let (core, pre) = match v.split_once('-') {
        Some((c, p)) => (c, Some(p)),
        None => (v, None),
    };
    let parts: Vec<&str> = core.split('.').collect();
    parts.len() == 3
        && parts
            .iter()
            .all(|p| !p.is_empty() && p.bytes().all(|b| b.is_ascii_digit()))
        && pre.is_none_or(|p| {
            !p.is_empty()
                && p.bytes()
                    .all(|b| b.is_ascii_alphanumeric() || b == b'.' || b == b'-')
        })
}

/// The store-manifest checks of `validateManifest` (`widget-contract.ts`) that
/// need no schema engine, so a bad manifest fails here rather than in the
/// pane. `entry` is set by pack and not checked.
pub fn check_manifest(m: &Value) -> Result<()> {
    let o = m.as_object().context("manifest.json: not a JSON object")?;
    let s = |k: &str| o.get(k).and_then(Value::as_str);
    if s("schemaVersion") != Some(SCHEMA_VERSION) {
        bail!("manifest.json: schemaVersion must be {SCHEMA_VERSION:?}");
    }
    check_id(s("id").context("manifest.json: id is required")?).context("manifest.json: id")?;
    match s("version") {
        Some(v) if is_semver(v) => {}
        _ => bail!("manifest.json: version must be semver (1.0.0)"),
    }
    if s("source") != Some("store") {
        bail!("manifest.json: source must be \"store\"");
    }
    if s("title").is_none_or(|t| t.trim().is_empty()) {
        bail!("manifest.json: title is required");
    }
    let sizing = o.get("sizing");
    let dim = |k: &str, min: f64| {
        sizing
            .and_then(|z| z.get(k))
            .and_then(Value::as_f64)
            .is_some_and(|n| n >= min)
    };
    if !dim("minWidth", 120.0) || !dim("minHeight", 100.0) {
        bail!("manifest.json: sizing.minWidth (>= 120) and sizing.minHeight (>= 100) are required");
    }
    let caps = o
        .get("requestedCapabilities")
        .and_then(Value::as_array)
        .context("manifest.json: requestedCapabilities must be an array")?;
    for cap in caps {
        if !cap["view"].is_string() || cap["access"] != "read" {
            bail!("manifest.json: each requestedCapabilities entry needs a string view and access \"read\"");
        }
    }
    for k in ["bindingsSchema", "configSchema"] {
        if o.get(k).and_then(|x| x.get("type")).and_then(Value::as_str) != Some("object") {
            bail!("manifest.json: {k} must be an object schema ({{\"type\": \"object\"}})");
        }
    }
    if !o.get("defaults").is_some_and(Value::is_object) {
        bail!("manifest.json: defaults must be an object");
    }
    if let Some(glance) = o.get("glance") {
        // The path as the server keeps it: nothing around it.
        let ok = glance
            .as_str()
            .is_some_and(|p| axe_core::doc::check_path(p).is_ok_and(|kept| kept == p));
        if !ok {
            bail!("manifest.json: glance must be the path of a store doc, such as \"{PREFIX}<id>/glance.json\" (no doc:, no web address)");
        }
    }
    if let Some(tile_sizes) = o.get("tileSizes") {
        let arr = tile_sizes.as_array().filter(|a| !a.is_empty()).context(
            "manifest.json: tileSizes must be a non-empty array of unique tile sizes (1x1, 2x1, 2x2, 3x1, 3x2)",
        )?;
        let mut seen = std::collections::BTreeSet::new();
        for item in arr {
            let Some(sz) = item
                .as_str()
                .filter(|s| crate::glance::TILE_SIZES.contains(s))
            else {
                bail!("manifest.json: tileSizes entries must be one of 1x1, 2x1, 2x2, 3x1, 3x2");
            };
            if !seen.insert(sz) {
                bail!("manifest.json: tileSizes must not contain duplicate size {sz:?}");
            }
        }
    }
    Ok(())
}

/// A module the sandbox cannot load: it imports others (`connect-src
/// 'none'`, no network) or exports no mount function. Line-based, so it
/// catches the usual forms (`import x from "y"`, `import "y"`,
/// `export * from "y"`, `import("y")`) without parsing JavaScript.
pub fn check_bundle(code: &str) -> Result<()> {
    for (i, line) in code.lines().enumerate() {
        let t = line.trim_start();
        let static_import = t.strip_prefix("import").is_some_and(|rest| {
            rest.starts_with([' ', '{', '*', '"', '\'', '\t'])
                && !rest.trim_start().starts_with('(')
        });
        let re_export = t
            .strip_prefix("export")
            .map(str::trim_start)
            .is_some_and(|rest| {
                rest.starts_with('*') || (rest.starts_with('{') && rest.contains("} from"))
            });
        let dynamic = ["import(\"", "import('", "import(`"]
            .iter()
            .any(|p| t.contains(p));
        if static_import || re_export || dynamic {
            bail!(
                "line {}: {:?}: a widget is one self-contained ES module (the sandbox has no network); bundle its imports in (--build)",
                i + 1,
                t.chars().take(80).collect::<String>()
            );
        }
    }
    if !code.contains("export") {
        bail!("no export: the module must export a default mount(root, host) function");
    }
    Ok(())
}

// ---------- init ----------

fn init(dir: &Path, id: &str, title: &str) -> Result<()> {
    let manifest = dir.join("manifest.json");
    let entry = dir.join(DEFAULT_ENTRY);
    for p in [&manifest, &entry] {
        if p.exists() {
            bail!("{} exists: init never overwrites", p.display());
        }
    }
    std::fs::create_dir_all(dir).with_context(|| format!("create {}", dir.display()))?;
    let m = json!({
        "schemaVersion": SCHEMA_VERSION,
        "id": id,
        "version": "0.1.0",
        "source": "store",
        "title": title,
        "sizing": {"minWidth": 320, "minHeight": 220},
        "requestedCapabilities": [{"view": "tasks.list", "access": "read"}],
        "bindingsSchema": {"type": "object", "additionalProperties": false, "properties": {}},
        "configSchema": {"type": "object", "additionalProperties": false, "properties": {}},
        "defaults": {},
    });
    std::fs::write(
        &manifest,
        format!("{}\n", serde_json::to_string_pretty(&m)?),
    )?;
    std::fs::write(&entry, STARTER)?;
    Ok(())
}

/// The starter module: read-only, styled only with the sandbox's Quiet
/// tokens (no colors of its own, no colored borders; state as a subtle
/// dot and text tone).
const STARTER: &str = r##"// A store canvas widget: one self-contained ES module, mounted in a
// sandboxed pane. `axe widget dev .` republishes it on every save.
// Read-only: it reads data-hub views listed in manifest.json's
// requestedCapabilities and has no network.
export default function mount(root, host) {
  root.innerHTML = `
    <style>
      .wrap { padding: var(--space-2); display: grid; gap: var(--space-12px); }
      .meta { font-size: var(--text-label); color: var(--text-secondary); }
      .card { background: var(--card-bg); border-radius: var(--card-radius); padding: var(--space-6px) var(--space-12px); }
      .row { display: flex; align-items: center; gap: var(--space-2); padding: var(--space-6px) 0; color: var(--text-secondary); min-width: 0; }
      .row + .row { border-top: var(--border-subtle); }
      .dot { width: 6px; height: 6px; border-radius: 50%; background: var(--text-tertiary); flex: none; }
      .dot.on { background: var(--accent-teal); }
      .id { color: var(--text-tertiary); font-variant-numeric: tabular-nums; flex: none; }
      .name { color: var(--text-primary); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
      .empty { color: var(--text-tertiary); padding: var(--space-6px) 0; }
    </style>
    <div class="wrap">
      <div class="meta" id="meta"></div>
      <div class="card" id="rows"><div class="empty">Loading…</div></div>
    </div>`;
  const rows = root.querySelector("#rows");
  const meta = root.querySelector("#meta");
  const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]);

  // Live: the host pushes a new snapshot whenever tasks change.
  const stop = host.hub.subscribe({ kind: "tasks.list", state: "active", limit: 8 }, (snap) => {
    const tasks = snap.tasks || [];
    meta.textContent = `${tasks.length} active`;
    rows.innerHTML = tasks.length
      ? tasks
          .map(
            (t) => `<div class="row"><span class="dot ${t.state === "in_progress" ? "on" : ""}"></span>` +
              `<span class="id">#${t.id}</span><span class="name">${esc(t.title)}</span></div>`,
          )
          .join("")
      : `<div class="empty">No active tasks</div>`;
    host.setReadiness("ready");
  });
  return () => stop();
}
"##;

// ---------- pack ----------

pub struct Packed {
    pub manifest: Value,
    pub sha256: String,
    pub size: usize,
    pub bundle_path: PathBuf,
    pub manifest_path: PathBuf,
}

impl Packed {
    pub fn id(&self) -> &str {
        self.manifest["id"].as_str().unwrap_or("")
    }
    fn version(&self) -> &str {
        self.manifest["version"].as_str().unwrap_or("")
    }
    pub fn entry_ref(&self) -> String {
        format!("blob:{}", self.sha256)
    }
    pub fn doc_path(&self) -> String {
        format!("{PREFIX}{}/manifest.json", self.id())
    }
    fn summary(&self) -> Value {
        json!({
            "id": self.id(),
            "version": self.version(),
            "entry": self.entry_ref(),
            "size": self.size,
            "bundle": self.bundle_path,
            "manifest": self.manifest_path,
        })
    }
}

fn run_build(dir: &Path, cmd: &str) -> Result<()> {
    let status = std::process::Command::new("sh")
        .arg("-c")
        .arg(cmd)
        .current_dir(dir)
        .status()
        .with_context(|| format!("run --build {cmd:?}"))?;
    if !status.success() {
        bail!("--build {cmd:?} failed ({status})");
    }
    Ok(())
}

pub fn pack(src: &Source) -> Result<Packed> {
    let dir = &src.dir;
    if let Some(cmd) = &src.build {
        run_build(dir, cmd)?;
    }
    let mpath = dir.join("manifest.json");
    let raw = std::fs::read_to_string(&mpath)
        .with_context(|| format!("read {} (axe widget init makes one)", mpath.display()))?;
    let mut manifest: Value =
        serde_json::from_str(&raw).with_context(|| format!("{}: not JSON", mpath.display()))?;
    check_manifest(&manifest)?;
    let epath = dir.join(&src.entry);
    let code = std::fs::read(&epath).with_context(|| format!("read {}", epath.display()))?;
    if code.len() > MAX_BUNDLE_BYTES {
        bail!(
            "{}: {} bytes, over the 2 MiB a pane mounts",
            epath.display(),
            code.len()
        );
    }
    let text = std::str::from_utf8(&code)
        .with_context(|| format!("{}: not UTF-8 JavaScript", epath.display()))?;
    check_bundle(text).with_context(|| format!("{}", epath.display()))?;
    let sha256 = crate::blob::sha256_hex(&code);
    manifest["entry"] = json!({"kind": "blob", "ref": format!("blob:{sha256}")});
    let out = dir.join(&src.out);
    std::fs::create_dir_all(&out).with_context(|| format!("create {}", out.display()))?;
    let bundle_path = out.join("bundle.js");
    let manifest_path = out.join("manifest.json");
    std::fs::write(&bundle_path, &code)?;
    std::fs::write(
        &manifest_path,
        format!("{}\n", serde_json::to_string_pretty(&manifest)?),
    )?;
    Ok(Packed {
        manifest,
        sha256,
        size: code.len(),
        bundle_path,
        manifest_path,
    })
}

// ---------- publish ----------

pub fn publish(c: &Client, p: &Packed, message: Option<&str>) -> Result<Value> {
    use axe_service::ops::doc as op;
    let blob = c.put_blob(&p.bundle_path, "text/javascript")?;
    if blob["sha256"].as_str() != Some(p.sha256.as_str()) {
        bail!(
            "the server stored the bundle as {} (expected {})",
            blob["sha256"],
            p.sha256
        );
    }
    let path = p.doc_path();
    let msg = message.map(str::to_string).unwrap_or_else(|| {
        format!(
            "publish {} {} (blob:{})",
            p.id(),
            p.version(),
            &p.sha256[..12]
        )
    });
    let req = op::Set {
        path: path.clone(),
        message: msg,
        content: Some(format!("{}\n", serde_json::to_string_pretty(&p.manifest)?)),
        ..Default::default()
    };
    let v: Value = c.send(
        op::SET.method(),
        &op::SET.url(&[]),
        serde_json::to_value(req)?,
    )?;
    Ok(json!({
        "id": p.id(),
        "version": p.version(),
        "entry": p.entry_ref(),
        "size": p.size,
        "blob_created": blob["created"],
        "path": path,
        "ref": format!("doc:{path}"),
        "doc_version": v["version"],
        "changed": v["changed"],
        "glance": glance_state(c, &p.manifest),
    }))
}

/// The manifest's glance doc in the store, and what a phone's tile cannot
/// show of it; null for a widget without one.
fn glance_state(c: &Client, manifest: &Value) -> Value {
    use axe_service::ops::doc as op;
    let Some(path) = manifest["glance"].as_str() else {
        return Value::Null;
    };
    let doc = c.get_private::<Value>(&op::SHOW.url(&[]), &[("path", path)]);
    let problems = match doc {
        Err(e) => vec![format!("not readable: {e:#}")],
        Ok(doc) => match doc["content"].as_str().map(crate::glance::check) {
            None => vec!["not a text doc".into()],
            Some(Err(e)) => vec![e],
            Some(Ok(checked)) => {
                let mut out: Vec<String> = checked
                    .problems
                    .iter()
                    .map(|(loc, e)| format!("{loc} is left out: {e}"))
                    .collect();
                if let Some(declared) = manifest.get("tileSizes").and_then(Value::as_array) {
                    for sz in declared.iter().filter_map(Value::as_str) {
                        if !checked.has_content(sz) {
                            out.push(format!(
                                "tileSizes declares {sz:?}, which has no content in the glance doc"
                            ));
                        }
                    }
                }
                out
            }
        },
    };
    json!({"path": path, "problems": problems})
}

fn print_glance(glance: &Value) {
    for p in glance["problems"].as_array().into_iter().flatten() {
        eprintln!(
            "  glance {}: {}",
            glance["path"].as_str().unwrap_or(""),
            p.as_str().unwrap_or("")
        );
    }
}

fn print_published(v: &Value) {
    let s = |k: &str| v[k].as_str().unwrap_or("").to_string();
    let state = if v["changed"] == true {
        "written"
    } else {
        "unchanged"
    };
    println!("{}  {} bytes", s("entry"), v["size"]);
    println!("{}  {}  {}  {state}", s("version"), s("path"), {
        let d = s("doc_version");
        d[..d.len().min(12)].to_string()
    });
    println!("{}", s("ref"));
    print_glance(&v["glance"]);
}

// ---------- list ----------

pub fn list(c: &Client) -> Result<Vec<Value>> {
    use axe_service::ops::doc as op;
    let docs: Vec<Value> = c.get_private(&op::LIST.url(&[]), &[("prefix", "widgets")])?;
    let mut out = Vec::new();
    for d in &docs {
        let Some(path) = d["path"].as_str() else {
            continue;
        };
        let Some(id) = path
            .strip_prefix(PREFIX)
            .and_then(|r| r.strip_suffix("/manifest.json"))
            .filter(|id| !id.contains('/'))
        else {
            continue;
        };
        let v: Value = c.get_private(&op::SHOW.url(&[]), &[("path", path)])?;
        let parsed = v["content"]
            .as_str()
            .context("not a text doc")
            .and_then(|s| serde_json::from_str::<Value>(s).context("not JSON"));
        let checked = parsed.and_then(|m| {
            check_manifest(&m)?;
            if m["id"] != id {
                bail!("its id {} is not the folder's", m["id"]);
            }
            match m["entry"]["ref"].as_str() {
                Some(r) if r.len() == 69 && r.starts_with("blob:") => Ok(m),
                _ => bail!("entry.ref is not a blob:<sha256>"),
            }
        });
        out.push(match checked {
            Ok(m) => json!({
                "id": id,
                "version": m["version"],
                "title": m["title"],
                "entry": m["entry"]["ref"],
                "ref": format!("doc:{path}"),
                "updated_at": d["updated_at"],
                "glance": glance_state(c, &m),
            }),
            Err(e) => json!({"id": id, "ref": format!("doc:{path}"), "error": format!("{e:#}")}),
        });
    }
    Ok(out)
}

// ---------- dev ----------

/// One remote-control action on Desktop; the result object.
fn rc_do(c: &Client, target: &str, action: &str, args: Value) -> Result<Value> {
    use axe_service::ops::rc as rc_op;
    let exec = Duration::from_secs(10);
    let consent = rc_op::CONSENT_TIMEOUT;
    let url = format!(
        "{}?timeout_ms={}&consent_timeout_ms={}",
        rc_op::DO.url(&[target, action]),
        exec.as_millis(),
        consent.as_millis()
    );
    c.send_timeout(
        rc_op::DO.method(),
        &url,
        json!({"args": args, "reason": "axe widget dev: live preview"}),
        Some(exec + consent + Duration::from_secs(5)),
    )
    .with_context(|| format!("axe rc do {action}"))
}

/// Path -> (modified, size) of every file the build reads: all but the
/// output folder, node_modules and dot folders.
pub fn snapshot(dir: &Path, out: &Path) -> BTreeMap<PathBuf, (SystemTime, u64)> {
    fn walk(d: &Path, skip: &Path, acc: &mut BTreeMap<PathBuf, (SystemTime, u64)>) {
        let Ok(rd) = std::fs::read_dir(d) else {
            return;
        };
        for e in rd.flatten() {
            let p = e.path();
            let name = e.file_name();
            let name = name.to_string_lossy();
            let Ok(md) = e.metadata() else {
                continue;
            };
            if md.is_dir() {
                if name.starts_with('.') || name == "node_modules" || p == skip {
                    continue;
                }
                walk(&p, skip, acc);
            } else if md.is_file() {
                acc.insert(
                    p,
                    (md.modified().unwrap_or(SystemTime::UNIX_EPOCH), md.len()),
                );
            }
        }
    }
    let mut acc = BTreeMap::new();
    walk(dir, &dir.join(out), &mut acc);
    acc
}

fn dev(
    c: &Client,
    src: &Source,
    pane: Option<&str>,
    target: Option<&str>,
    every: Duration,
) -> Result<()> {
    use axe_service::ops::rc as rc_op;
    let target = target.filter(|t| !t.is_empty()).unwrap_or(rc_op::ONLY);
    // A relayed rc call must never be repeated by a transport retry.
    let rc = c.clone().retrying(Duration::ZERO);
    let p = pack(src)?;
    let v = publish(c, &p, None)?;
    print_published(&v);
    let manifest_ref = format!("doc:{}", p.doc_path());
    let pane_id = match pane {
        Some(id) => {
            rc_do(
                &rc,
                target,
                "workspace.pane.configure",
                json!({"paneId": id, "manifest": manifest_ref}),
            )?;
            id.to_string()
        }
        None => {
            let r = rc_do(
                &rc,
                target,
                "workspace.pane.open",
                json!({"widget": p.id(), "manifest": manifest_ref, "focus": true, "waitReady": true, "timeoutMs": 5000}),
            )?;
            r["paneId"]
                .as_str()
                .context("workspace.pane.open returned no paneId")?
                .to_string()
        }
    };
    println!(
        "pane {pane_id}: watching {} (Ctrl-C stops)",
        src.dir.display()
    );
    report(&rc, target, &pane_id);
    let mut seen = snapshot(&src.dir, &src.out);
    let mut last_entry = p.entry_ref();
    let mut last_manifest = p.manifest.clone();
    loop {
        std::thread::sleep(every);
        let now = snapshot(&src.dir, &src.out);
        if now == seen {
            continue;
        }
        // Let an editor finish writing (or a bundler finish its run) first.
        std::thread::sleep(Duration::from_millis(150));
        let packed = pack(src);
        // After packing: files a --build wrote are not a new change.
        seen = snapshot(&src.dir, &src.out);
        let p = match packed {
            Ok(p) => p,
            Err(e) => {
                eprintln!("pack failed: {e:#}");
                continue;
            }
        };
        if p.entry_ref() == last_entry && p.manifest == last_manifest {
            continue;
        }
        match publish(c, &p, None) {
            Ok(v) => print_published(&v),
            Err(e) => {
                eprintln!("publish failed: {e:#}");
                continue;
            }
        }
        last_entry = p.entry_ref();
        last_manifest = p.manifest.clone();
        match rc_do(
            &rc,
            target,
            "workspace.pane.configure",
            json!({"paneId": pane_id, "manifest": manifest_ref}),
        ) {
            Ok(r) => {
                let applied = r["applied"].as_str().unwrap_or("done");
                println!("pane {pane_id}: {applied}");
                std::thread::sleep(Duration::from_millis(300));
                report(&rc, target, &pane_id);
            }
            Err(e) => eprintln!("{e:#}"),
        }
    }
}

/// Prints the pane's sandbox status and any error or blocked request
/// (`workspace.pane.inspect`).
fn report(rc: &Client, target: &str, pane_id: &str) {
    let r = match rc_do(
        rc,
        target,
        "workspace.pane.inspect",
        json!({"paneId": pane_id}),
    ) {
        Ok(r) => r,
        Err(e) => {
            eprintln!("{e:#}");
            return;
        }
    };
    let status = r["status"]
        .as_str()
        .or(r["readiness"].as_str())
        .unwrap_or("unknown");
    println!("pane {pane_id}: {status}");
    if let Some(e) = r["error"].as_str().filter(|e| !e.is_empty()) {
        eprintln!("  error: {e}");
    }
    for b in r["blockedEvents"].as_array().into_iter().flatten() {
        eprintln!(
            "  blocked {}: {}",
            b["kind"].as_str().unwrap_or(""),
            b["detail"].as_str().unwrap_or("")
        );
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn ids() {
        for ok in ["ops-pulse", "a", "x.y_z-1", "0abc"] {
            check_id(ok).unwrap();
        }
        for bad in ["", "Ops", "-x", ".x", "axe.tasks", "a b", &"a".repeat(65)] {
            assert!(check_id(bad).is_err(), "{bad:?}");
        }
        assert_eq!(title_from_id("ops-pulse_v2"), "Ops Pulse V2");
        assert_eq!(dir_id(Path::new("/tmp/My Board")).unwrap(), "my-board");
    }

    #[test]
    fn semver() {
        for ok in ["1.0.0", "0.1.12", "1.0.0-dev.3"] {
            assert!(is_semver(ok), "{ok}");
        }
        for bad in ["1.0", "1.0.0.0", "v1.0.0", "1.0.0-", "1.a.0"] {
            assert!(!is_semver(bad), "{bad}");
        }
    }

    /// The cases `validateManifest` is tested with too, so the two agree.
    #[test]
    fn the_same_rules_as_the_clients() {
        let rules: Value = serde_json::from_str(include_str!(
            "../../../packages/client-core/src/widget-rules.json"
        ))
        .unwrap();
        assert_eq!(rules["schemaVersion"], SCHEMA_VERSION);
        assert_eq!(rules["maxBundleBytes"], MAX_BUNDLE_BYTES);
        for case in rules["cases"].as_array().unwrap() {
            let mut m = rules["manifest"].as_object().unwrap().clone();
            for (k, v) in case["change"].as_object().unwrap() {
                if v.is_null() {
                    m.remove(k);
                } else {
                    m.insert(k.clone(), v.clone());
                }
            }
            let ok = case["ok"] == true || case["only"] == "client";
            let got = check_manifest(&Value::Object(m));
            assert_eq!(got.is_ok(), ok, "{}: {got:?}", case["name"]);
        }
    }

    #[test]
    fn bundles() {
        check_bundle("export default function mount(root, host) {}").unwrap();
        check_bundle("const s = 'important';\nexport { mount };\nfunction mount() {}").unwrap();
        check_bundle("export default (root) => { root.textContent = `x from \"y\"`; };").unwrap();
        for bad in [
            "import x from \"y\";\nexport default x;",
            "import \"./style.css\";\nexport default 1;",
            "import { a } from './a.js';\nexport default a;",
            "export * from \"./b.js\";",
            "export { a } from './a.js';",
            "export default async () => { await import(\"./lazy.js\"); };",
            "function mount() {}",
        ] {
            assert!(check_bundle(bad).is_err(), "{bad:?}");
        }
    }

    #[test]
    fn init_then_pack() {
        let dir = tempfile::tempdir().unwrap();
        let comp = dir.path().join("ops-pulse");
        init(&comp, "ops-pulse", "Ops `Pulse`").unwrap();
        assert!(init(&comp, "ops-pulse", "x").is_err(), "never overwrites");
        let src = Source {
            dir: comp.clone(),
            entry: DEFAULT_ENTRY.into(),
            build: None,
            out: DEFAULT_OUT.into(),
        };
        let p = pack(&src).unwrap();
        let code = std::fs::read(comp.join("index.js")).unwrap();
        assert_eq!(p.sha256, crate::blob::sha256_hex(&code));
        let written: Value =
            serde_json::from_str(&std::fs::read_to_string(&p.manifest_path).unwrap()).unwrap();
        assert_eq!(
            written["entry"],
            json!({"kind": "blob", "ref": p.entry_ref()})
        );
        assert_eq!(written["title"], "Ops `Pulse`");
        assert_eq!(p.doc_path(), "widgets/ops-pulse/manifest.json");

        // The output folder is not watched; sources are.
        let snap = snapshot(&comp, Path::new(DEFAULT_OUT));
        assert!(snap.keys().all(|k| !k.starts_with(comp.join("dist"))));
        assert!(snap.contains_key(&comp.join("index.js")));

        // --build runs first, in the folder.
        let src = Source {
            build: Some("printf 'export default () => {};\\n' > out.js".into()),
            entry: "out.js".into(),
            ..src
        };
        let p = pack(&src).unwrap();
        assert_eq!(p.size, "export default () => {};\n".len());
    }

    #[test]
    fn manifests() {
        let good = json!({
            "schemaVersion": SCHEMA_VERSION, "id": "a", "version": "1.0.0", "source": "store",
            "title": "A", "sizing": {"minWidth": 320, "minHeight": 220},
            "requestedCapabilities": [], "bindingsSchema": {"type": "object"},
            "configSchema": {"type": "object"}, "defaults": {}
        });
        check_manifest(&good).unwrap();
        for (k, v) in [
            ("schemaVersion", json!("canvas.widget.v2")),
            ("id", json!("axe.tasks")),
            ("version", json!("1")),
            ("source", json!("bundled")),
            ("title", json!(" ")),
            ("sizing", json!({"minWidth": 100, "minHeight": 220})),
            (
                "requestedCapabilities",
                json!([{"view": "tasks.list", "access": "write"}]),
            ),
            ("configSchema", json!({"type": "array"})),
            ("defaults", json!([])),
        ] {
            let mut m = good.clone();
            m[k] = v;
            assert!(check_manifest(&m).is_err(), "{k}");
        }
    }
}
