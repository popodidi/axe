//! The dashboard, embedded in the binary and served by `axe server` at `/`.
//! Build it first: `npm ci && npm -w web run build` at the repository root
//! (the npm workspace of `packages/ui` and `web`) writes the static export
//! to `web/out`, which this module embeds. A build without `web/out`
//! embeds nothing and `/` answers [`NOT_BUILT`].

use std::borrow::Cow;

#[derive(rust_embed::Embed)]
#[folder = "../../web/out"]
#[allow_missing = true]
struct Assets;

/// The answer at `/` when this build embeds no dashboard.
pub const NOT_BUILT: &str =
    "axe portal not built: run `npm ci && npm -w web run build` at the repository root, then rebuild axe\n";

/// Whether this build embeds the dashboard (`web/out` existed at build time).
pub fn built() -> bool {
    Assets::get("index.html").is_some()
}

/// The dashboard's view paths (`/tasks`, `/bots/<name>`, `/stats/cost`,
/// `web/lib/route.ts`), and former views old links still open (`runtimes`,
/// `cost`, `attention`, `node`): each is the dashboard page, which reads the
/// view from the path.
const VIEWS: [&str; 15] = [
    "tasks",
    "nodes",
    "routines",
    "services",
    "tunnels",
    "bots",
    "goals",
    "store",
    "stats",
    "cost",
    "attention",
    "node",
    "runtimes",
    "settings",
    "access",
];

/// The embedded file for a request path: the file itself, then `<path>.html`
/// and `<path>/index.html` (the static export's routes); `/` and a view path
/// (`/tasks`, `/tasks/12`, `/bots/cos`) are `index.html`, and a doc's page
/// (`/d/<doc path>`, `app/d`) is `d.html`, which reads the doc path from the URL.
pub fn asset(path: &[String]) -> Option<(&'static str, Cow<'static, [u8]>)> {
    let joined = path.join("/");
    let view = path.len() <= 2 && path.first().is_some_and(|p| VIEWS.contains(&p.as_str()));
    let candidates = if joined.is_empty() || view {
        vec!["index.html".to_string()]
    } else if path[0] == "d" {
        vec!["d.html".to_string()]
    } else {
        vec![
            joined.clone(),
            format!("{joined}.html"),
            format!("{joined}/index.html"),
        ]
    };
    candidates
        .into_iter()
        .find_map(|name| Assets::get(&name).map(|f| (mime(&name), f.data)))
}

/// Whether `path` may be a dashboard file rather than a server route.
pub fn is_ui_path(path: &[String]) -> bool {
    !matches!(
        path.first().map(String::as_str),
        Some("api" | "healthz" | "metrics")
    )
}

fn mime(name: &str) -> &'static str {
    match name.rsplit_once('.').map(|(_, ext)| ext) {
        Some("html") => "text/html; charset=utf-8",
        Some("js") => "application/javascript",
        Some("css") => "text/css",
        Some("json") => "application/json",
        Some("txt") => "text/plain; charset=utf-8",
        Some("svg") => "image/svg+xml",
        Some("ico") => "image/x-icon",
        Some("png") => "image/png",
        Some("woff2") => "font/woff2",
        _ => "application/octet-stream",
    }
}
