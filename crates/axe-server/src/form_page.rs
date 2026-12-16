//! The sealed form page (`crates/axe-server/form`), embedded in the binary
//! and served by `axe server` at [`FORM_PATH`] on the portal's domain, with
//! no sign-in (the owner opens it from Telegram). It is static: it encrypts
//! in the browser and sends nothing to any server, which its
//! Content-Security-Policy enforces (no network connections at all). The
//! spec or message rides in the URL fragment, which browsers never send, so
//! it reaches neither this server nor its logs. The same files are published
//! to the axe repository's GitHub Pages (`.github/workflows/form-page.yml`).
//! Its `sealed.js` is the shared `packages/sealed-form` module (Axe Desktop
//! seals runtime logins with it too); `form/sealed.js` is a symlink to it,
//! which keeps the embed inside the crate, so `cargo package` ships the file
//! itself.

use axe_core::config::FORM_PATH;

/// The page's files: name, content type, bytes. Only these are served.
const FILES: [(&str, &str, &[u8]); 6] = [
    (
        "index.html",
        "text/html; charset=utf-8",
        include_bytes!("../form/index.html"),
    ),
    (
        "app.js",
        "text/javascript; charset=utf-8",
        include_bytes!("../form/app.js"),
    ),
    (
        "sealed.js",
        "text/javascript; charset=utf-8",
        include_bytes!("../form/sealed.js"),
    ),
    (
        "device.js",
        "text/javascript; charset=utf-8",
        include_bytes!("../form/device.js"),
    ),
    (
        "passkey.js",
        "text/javascript; charset=utf-8",
        include_bytes!("../form/passkey.js"),
    ),
    (
        "style.css",
        "text/css; charset=utf-8",
        include_bytes!("../form/style.css"),
    ),
];

/// The page's policy: its own scripts and styles only, no inline script,
/// no third-party origin and no connections (`connect-src 'none'`), no form
/// posts. The same as `index.html`'s meta policy, which also guards the
/// GitHub Pages copy. Framing stays allowed: Telegram's web client opens a
/// Mini App in an iframe.
pub const CSP: &str = "default-src 'none'; script-src 'self'; style-src 'self'; \
     img-src 'self' data:; connect-src 'none'; form-action 'none'; base-uri 'none'";

/// What a request path gets from the form page.
#[derive(Debug, PartialEq, Eq)]
pub enum Answer {
    /// A file: content type and bytes.
    File(&'static str, &'static [u8]),
    /// `/form`: redirect to `/form/` (the page's links are relative).
    Slash,
}

/// The form page's answer for a request target's path (`/form/app.js`,
/// before any `?`), or `None` outside [`FORM_PATH`].
pub fn answer(path: &str) -> Option<Answer> {
    if path == FORM_PATH.trim_end_matches('/') {
        return Some(Answer::Slash);
    }
    let name = match path.strip_prefix(FORM_PATH)? {
        "" => "index.html",
        n => n,
    };
    FILES
        .iter()
        .find(|(f, _, _)| *f == name)
        .map(|(_, mime, body)| Answer::File(mime, body))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn serves_only_the_page_files() {
        assert_eq!(answer("/form"), Some(Answer::Slash));
        let Some(Answer::File(mime, body)) = answer("/form/") else {
            panic!("no index");
        };
        assert!(mime.starts_with("text/html"));
        assert!(std::str::from_utf8(body).unwrap().contains("Seal and send"));
        assert!(matches!(
            answer("/form/sealed.js"),
            Some(Answer::File("text/javascript; charset=utf-8", _))
        ));
        for other in [
            "/form/README.md",
            "/form/test/unit.mjs",
            "/form/../x",
            "/form//app.js",
            "/formx",
            "/x/form/",
        ] {
            assert_eq!(answer(other), None, "{other}");
        }
    }

    #[test]
    fn embeds_the_shared_sealed_form_module() {
        let shared = include_bytes!("../../../packages/sealed-form/sealed.js");
        let Some(Answer::File(_, body)) = answer("/form/sealed.js") else {
            panic!("no sealed.js");
        };
        assert_eq!(body, &shared[..]);
        assert!(std::str::from_utf8(body)
            .unwrap()
            .contains("export async function seal("));
    }

    #[test]
    fn the_header_policy_matches_the_page() {
        let html = std::str::from_utf8(FILES[0].2).unwrap();
        let meta = html
            .split("Content-Security-Policy\" content=\"")
            .nth(1)
            .and_then(|r| r.split('"').next())
            .unwrap();
        assert_eq!(meta, CSP);
        // No inline script: every script is a file this module serves.
        assert!(!html.contains("<script>"));
    }
}
