//! The crate layering (store doc harvis/research/20261128-axe-core-interface-review.md,
//! step P10). Each crate depends only on the crates below it, so the compiler
//! refuses a module that names a layer above its own: axe-core, which holds
//! the primitives, storage, actions, the runtime resolver and the harness
//! table, can name none of the adapters (the server, Telegram, the node, the
//! CLI). This test pins the edges themselves, so a new one is a decision made
//! here rather than a line slipped into a manifest.

use std::collections::{BTreeMap, BTreeSet};
use std::path::Path;

/// Every workspace crate, lowest layer first, with the workspace crates it
/// may depend on.
const LAYERS: &[(&str, &[&str])] = &[
    // Models of how the parts talk, for tests only
    // (no_shipped_crate_depends_on_the_test_models).
    ("axe-model", &[]),
    // The telemetry library: other programs read batches with it, so it
    // needs nothing of axe.
    ("axe-telemetry", &[]),
    ("axe-core", &["axe-telemetry"]),
    // The service layer: the operation registry the API and CLI are derived
    // from, and their access checks (lib.rs in crates/axe-service).
    ("axe-service", &["axe-core"]),
    ("axe-telegram", &["axe-core", "axe-service"]),
    ("axe-node", &["axe-core"]),
    (
        "axe-server",
        &[
            "axe-core",
            "axe-service",
            "axe-telegram",
            "axe-telemetry",
            "axe-model",
            // For tests only: the server runs beside the real node.
            "axe-node",
        ],
    ),
    (
        "axe-os",
        &[
            "axe-core",
            "axe-service",
            "axe-telegram",
            "axe-telemetry",
            "axe-node",
            "axe-server",
        ],
    ),
];

fn workspace() -> &'static Path {
    Path::new(concat!(env!("CARGO_MANIFEST_DIR"), "/../.."))
}

fn toml_at(p: &Path) -> toml::Table {
    let text = std::fs::read_to_string(p).unwrap_or_else(|e| panic!("{}: {e}", p.display()));
    text.parse()
        .unwrap_or_else(|e| panic!("{}: {e}", p.display()))
}

/// `package name -> workspace crates it depends on`, any dependency table.
fn edges() -> BTreeMap<String, BTreeSet<String>> {
    let root = toml_at(&workspace().join("Cargo.toml"));
    let members = root["workspace"]["members"].as_array().unwrap();
    let mut crates = BTreeMap::new();
    for m in members {
        let manifest = toml_at(&workspace().join(m.as_str().unwrap()).join("Cargo.toml"));
        let name = manifest["package"]["name"].as_str().unwrap().to_string();
        crates.insert(name, manifest);
    }
    let names: BTreeSet<String> = crates.keys().cloned().collect();
    crates
        .into_iter()
        .map(|(name, manifest)| {
            let mut deps = BTreeSet::new();
            for table in ["dependencies", "dev-dependencies", "build-dependencies"] {
                for (dep, spec) in manifest
                    .get(table)
                    .and_then(|t| t.as_table())
                    .into_iter()
                    .flatten()
                {
                    let pkg = spec.get("package").and_then(|p| p.as_str()).unwrap_or(dep);
                    if names.contains(pkg) {
                        deps.insert(pkg.to_string());
                    }
                }
            }
            (name, deps)
        })
        .collect()
}

/// One release version: every crate, and axe-core as axe-os depends on it.
#[test]
fn every_crate_has_the_release_version() {
    let root = toml_at(&workspace().join("Cargo.toml"));
    let cli = toml_at(&workspace().join("crates/axe/Cargo.toml"));
    let release = cli["package"]["version"].as_str().unwrap();
    for m in root["workspace"]["members"].as_array().unwrap() {
        let manifest = toml_at(&workspace().join(m.as_str().unwrap()).join("Cargo.toml"));
        let name = manifest["package"]["name"].as_str().unwrap();
        assert_eq!(
            manifest["package"]["version"].as_str(),
            Some(release),
            "{name}: its version differs from axe-os {release}"
        );
    }
    for (dep, spec) in root["workspace"]["dependencies"].as_table().unwrap() {
        if spec.get("path").is_some() {
            assert_eq!(
                spec["version"].as_str(),
                Some(release),
                "workspace.dependencies.{dep}: version differs from axe-os {release}"
            );
        }
    }
}

#[test]
fn each_crate_depends_only_on_the_layers_below_it() {
    let edges = edges();
    let listed: BTreeSet<String> = LAYERS.iter().map(|(c, _)| c.to_string()).collect();
    let members: BTreeSet<String> = edges.keys().cloned().collect();
    assert_eq!(
        members, listed,
        "workspace members and LAYERS in tests/crates.rs differ"
    );
    let mut errors = Vec::new();
    for (i, (name, allowed)) in LAYERS.iter().enumerate() {
        let below: BTreeSet<&str> = LAYERS[..i].iter().map(|(c, _)| *c).collect();
        for a in *allowed {
            assert!(
                below.contains(a),
                "LAYERS: {name} may depend only on crates listed before it, not {a}"
            );
        }
        for dep in &edges[*name] {
            if !allowed.contains(&dep.as_str()) {
                errors.push(format!(
                    "{name} depends on {dep}: a crate depends only on the layers below it \
                     (tests/crates.rs LAYERS); move the shared code down instead"
                ));
            }
        }
    }
    assert!(errors.is_empty(), "{}", errors.join("\n"));
}

/// The models are test code: a crate names them under `[dev-dependencies]` or
/// not at all, and they need no other crate, so no server code, clock, thread
/// library or database can be behind what they expect.
#[test]
fn no_shipped_crate_depends_on_the_test_models() {
    /// Every table `name` below `t`, `[target.*]` ones too.
    fn tables<'a>(t: &'a toml::Table, name: &str, out: &mut Vec<&'a toml::Table>) {
        for (k, v) in t {
            if let Some(v) = v.as_table() {
                match k == name {
                    true => out.push(v),
                    false => tables(v, name, out),
                }
            }
        }
    }
    let root = toml_at(&workspace().join("Cargo.toml"));
    let mut errors = Vec::new();
    let mut tested = 0;
    for m in root["workspace"]["members"].as_array().unwrap() {
        let manifest = toml_at(&workspace().join(m.as_str().unwrap()).join("Cargo.toml"));
        let name = manifest["package"]["name"].as_str().unwrap();
        for table in ["dependencies", "build-dependencies", "dev-dependencies"] {
            let mut found = Vec::new();
            tables(&manifest, table, &mut found);
            for (dep, spec) in found.into_iter().flatten() {
                let pkg = spec.get("package").and_then(|p| p.as_str()).unwrap_or(dep);
                if name == "axe-model" {
                    errors.push(format!("axe-model depends on {pkg}: it needs no crate"));
                } else if pkg == "axe-model" && table == "dev-dependencies" {
                    tested += 1;
                } else if pkg == "axe-model" {
                    errors.push(format!("{name} [{table}] names axe-model, a test crate"));
                }
            }
        }
        if name == "axe-model" {
            assert_eq!(
                manifest["package"].get("publish").and_then(|p| p.as_bool()),
                Some(false),
                "axe-model is never published"
            );
        }
    }
    assert!(errors.is_empty(), "{}", errors.join("\n"));
    assert!(tested > 0, "no test uses axe-model");
}

/// The async runtime and HTTP stack stay in `axe-server` (store doc
/// harvis/docs/decisions/axe-tokio-server.md §3): `axe-core` is synchronous
/// and shared by every front end, and the node and the Telegram gateway run
/// on std threads. None of them names tokio, hyper or axum directly.
#[test]
fn only_the_server_depends_on_tokio() {
    const ASYNC: [&str; 5] = ["tokio", "hyper", "hyper-util", "axum", "tokio-tungstenite"];
    let mut errors = Vec::new();
    for dir in ["axe-core", "axe-service", "axe-node", "axe-telegram"] {
        let manifest = toml_at(&workspace().join("crates").join(dir).join("Cargo.toml"));
        for table in ["dependencies", "dev-dependencies", "build-dependencies"] {
            for (dep, spec) in manifest
                .get(table)
                .and_then(|t| t.as_table())
                .into_iter()
                .flatten()
            {
                let pkg = spec.get("package").and_then(|p| p.as_str()).unwrap_or(dep);
                if ASYNC.contains(&pkg) {
                    errors.push(format!("{dir} [{table}] names {pkg}: only axe-server may"));
                }
            }
        }
    }
    assert!(errors.is_empty(), "{}", errors.join("\n"));
}
