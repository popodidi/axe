//! `axe widget` against a real server: init writes a starter, publish
//! stores the bundle blob and `widgets/<id>/manifest.json` (stamped with
//! its `blob:<sha256>`), list reads the store's manifests, a bot publishes
//! with the same doc permission, and rm removes the folder keeping history.
//! `dev` needs Axe Desktop: `desktop/tests/electron/widget-cli.spec.ts`.
mod common;

use common::Server;
use serde_json::Value;

fn json(out: &str) -> Value {
    serde_json::from_str(out).unwrap_or_else(|e| panic!("{e}: {out}"))
}

#[test]
fn init_publish_list_rm() {
    let dir = tempfile::tempdir().unwrap();
    let srv = Server::start(dir.path());
    let comp = dir.path().join("ops-pulse");
    let c = comp.to_str().unwrap();

    srv.ok(&["widget", "init", c]);
    let out = srv.run(&["widget", "init", c]);
    assert!(!out.status.success(), "init never overwrites");

    // pack needs no server and writes the stamped manifest beside the bundle.
    let packed = json(&srv.ok(&["widget", "pack", c, "--json"]));
    let code = std::fs::read(comp.join("index.js")).unwrap();
    let sha = axe::blob::sha256_hex(&code);
    assert_eq!(packed["entry"], format!("blob:{sha}"));
    assert_eq!(std::fs::read(comp.join("dist/bundle.js")).unwrap(), code);

    let v = json(&srv.ok(&["widget", "publish", c, "--json"]));
    assert_eq!(v["id"], "ops-pulse");
    assert_eq!(v["ref"], "doc:widgets/ops-pulse/manifest.json");
    assert_eq!(v["changed"], true);
    let doc = srv.ok(&["doc", "show", "widgets/ops-pulse/manifest.json"]);
    let m = json(&doc);
    assert_eq!(m["schemaVersion"], "canvas.widget.v1");
    assert_eq!(m["source"], "store");
    assert_eq!(m["title"], "Ops Pulse");
    assert_eq!(m["entry"]["kind"], "blob");
    assert_eq!(m["entry"]["ref"], format!("blob:{sha}"));
    let got = srv.cli(&["blob", "show", &sha]).output().unwrap();
    assert_eq!(got.stdout, code, "the bundle is the stored blob");

    // The same bytes again: nothing new.
    let again = json(&srv.ok(&["widget", "publish", c, "--json"]));
    assert_eq!(again["changed"], false);

    // A bot publishes a new bundle under the shared doc permission.
    common::seed_bot(&srv.db, "cos");
    std::fs::write(
        comp.join("index.js"),
        "export default function mount(root, host) { root.textContent = 'v2'; host.setReadiness('ready'); }\n",
    )
    .unwrap();
    let v2 = json(&srv.ok_as("bot:cos", &["widget", "publish", c, "-m", "v2", "--json"]));
    assert_eq!(v2["changed"], true);
    assert_ne!(v2["entry"], v["entry"]);
    let log = srv.ok(&["doc", "log", "widgets/ops-pulse/manifest.json"]);
    assert!(log.contains("v2"), "{log}");

    // A bundle that imports another module is refused before upload.
    std::fs::write(
        comp.join("index.js"),
        "import x from './x.js';\nexport default x;\n",
    )
    .unwrap();
    let out = srv.run(&["widget", "publish", c]);
    assert!(!out.status.success());
    let err = String::from_utf8_lossy(&out.stderr);
    assert!(err.contains("self-contained"), "{err}");

    // list: valid manifests, an invalid one flagged, other docs skipped.
    let bad = dir.path().join("bad.json");
    std::fs::write(&bad, "{\"id\": \"broken\"}").unwrap();
    srv.ok(&[
        "doc",
        "set",
        "widgets/broken/manifest.json",
        bad.to_str().unwrap(),
    ]);
    srv.ok(&[
        "doc",
        "set",
        "widgets/ops-pulse/README.md",
        bad.to_str().unwrap(),
    ]);
    let rows = json(&srv.ok(&["widget", "list", "--json"]));
    let rows = rows.as_array().unwrap();
    assert_eq!(rows.len(), 2, "{rows:?}");
    let pulse = rows.iter().find(|r| r["id"] == "ops-pulse").unwrap();
    assert_eq!(pulse["version"], "0.1.0");
    assert_eq!(pulse["entry"], v2["entry"]);
    let broken = rows.iter().find(|r| r["id"] == "broken").unwrap();
    assert!(broken["error"].is_string(), "{broken}");
    let text = srv.ok(&["widget", "list"]);
    assert!(text.contains("ops-pulse  0.1.0  blob:"), "{text}");

    // rm takes the folder out; its history stays.
    srv.ok(&["widget", "rm", "ops-pulse"]);
    let rows = json(&srv.ok(&["widget", "list", "--json"]));
    assert!(rows
        .as_array()
        .unwrap()
        .iter()
        .all(|r| r["id"] != "ops-pulse"));
    let log = srv.ok(&["doc", "log", "widgets/ops-pulse/manifest.json"]);
    assert!(log.contains("v2"), "{log}");
    assert!(!srv.run(&["widget", "rm", "axe.tasks"]).status.success());
}

/// `glance`: a doc path or nothing, and publish and list say what a phone's
/// tile cannot show of the doc.
#[test]
fn glance() {
    let dir = tempfile::tempdir().unwrap();
    let srv = Server::start(dir.path());
    let comp = dir.path().join("sales");
    let c = comp.to_str().unwrap();
    srv.ok(&["widget", "init", c]);
    let manifest = |glance: Value| {
        let path = comp.join("manifest.json");
        let mut m = json(&std::fs::read_to_string(&path).unwrap());
        m["glance"] = glance;
        std::fs::write(&path, m.to_string()).unwrap();
    };

    manifest("https://example.com/glance.json".into());
    let out = srv.run(&["widget", "pack", c]);
    assert!(!out.status.success());
    let err = String::from_utf8_lossy(&out.stderr);
    assert!(err.contains("glance must be the path"), "{err}");

    // Published before its doc is there: that works, and says so.
    manifest("widgets/sales/glance.json".into());
    let out = srv.run(&["widget", "publish", c]);
    assert!(out.status.success());
    let err = String::from_utf8_lossy(&out.stderr);
    assert!(err.contains("glance widgets/sales/glance.json: "), "{err}");

    let glance = dir.path().join("glance.json");
    let write = |doc: &str| {
        std::fs::write(&glance, doc).unwrap();
        let path = glance.to_str().unwrap();
        srv.ok(&["doc", "set", "widgets/sales/glance.json", path]);
        let rows = json(&srv.ok(&["widget", "list", "--json"]));
        rows[0]["glance"]["problems"].clone()
    };
    let wrong = write(
        r#"{"updated_at": "2026-12-28T09:00:00Z", "blocks": [{"type": "text", "text": "Friday"}, {"type": "map"}]}"#,
    );
    assert_eq!(
        wrong,
        serde_json::json!(["blocks[1] is left out: \"map\" is no type this version knows"])
    );
    let none = write(
        r#"{"updated_at": "2026-12-28T09:00:00Z", "blocks": [{"type": "text", "text": "Friday"}]}"#,
    );
    assert_eq!(none, serde_json::json!([]));

    // manifest.tileSizes validation and per-size glance diagnostics.
    let path = comp.join("manifest.json");
    let mut m = json(&std::fs::read_to_string(&path).unwrap());
    m["tileSizes"] = serde_json::json!(["2x1", "2x2"]);
    std::fs::write(&path, m.to_string()).unwrap();
    srv.ok(&["widget", "publish", c]);

    let missing_size = write(
        r#"{"updated_at": "2026-12-28T09:00:00Z", "sizes": {"2x1": [{"type": "text", "text": "ok"}], "4x1": [{"type": "text", "text": "future"}]}}"#,
    );
    assert_eq!(
        missing_size,
        serde_json::json!([
            "sizes.4x1 is left out: not a tile size this version knows (1x1, 2x1, 2x2, 3x1, 3x2)",
            "tileSizes declares \"2x2\", which has no content in the glance doc"
        ])
    );

    let both_ok = write(
        r#"{"updated_at": "2026-12-28T09:00:00Z", "sizes": {"2x1": [{"type": "text", "text": "compact"}], "2x2": [{"type": "text", "text": "detailed"}]}}"#,
    );
    assert_eq!(both_ok, serde_json::json!([]));
}
