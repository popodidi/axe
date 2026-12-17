//! Every `axe ...` command in README.md and docs/user/ parses against the CLI
//! at this commit (`Cli::try_parse_from`, no server), so the user docs cannot
//! drift from the verbs and flags the binary takes.
//!
//! Commands come from `sh` code blocks (a line, after `$ ` and `VAR=value`
//! prefixes, or a `|`/`&&`/`;` segment, that starts with `axe`) and from
//! inline code spans that start with `axe `. Shorthands:
//! - `<x>`, an ALL-CAPS word (`ID`, `NAME`) and `…`/`...` after a flag are
//!   placeholders: the flag's first possible value, else `1`. A placeholder
//!   where a subcommand goes (`axe <command> --help`) checks the path up to
//!   it; any other `…` stands for elided arguments and is dropped.
//! - `add/show/list` or `a|b` where a subcommand goes checks each one; `a|b`
//!   as a value takes `a`.
//! - An inline span may name a command without its required arguments
//!   (`axe doc set`) or end in a flag without its value (`axe server
//!   --listen`); a code block line must be a complete command.
//!
//! A command meant to show an error opts out with a trailing `# error` shell
//! comment, visible to readers: `axe task show   # error: needs an ID`.
use std::path::{Path, PathBuf};

use axe::cli::Cli;
use clap::error::ErrorKind;
use clap::{CommandFactory, Parser};

const OPT_OUT: &str = "# error";
const SHELL_LANGS: &[&str] = &["", "sh", "bash", "shell", "console", "zsh"];

struct Found {
    file: String,
    line: usize,
    text: String,
    inline: bool,
}

fn repo_root() -> PathBuf {
    Path::new(env!("CARGO_MANIFEST_DIR")).join("../..")
}

fn doc_files(root: &Path) -> Vec<PathBuf> {
    fn walk(dir: &Path, out: &mut Vec<PathBuf>) {
        let mut entries: Vec<_> = std::fs::read_dir(dir)
            .unwrap_or_else(|e| panic!("{}: {e}", dir.display()))
            .map(|e| e.unwrap().path())
            .collect();
        entries.sort();
        for p in entries {
            if p.is_dir() {
                walk(&p, out);
            } else if matches!(p.extension().and_then(|e| e.to_str()), Some("md" | "mdx")) {
                out.push(p);
            }
        }
    }
    let mut out = vec![root.join("README.md")];
    walk(&root.join("docs/user"), &mut out);
    out
}

/// Inline code spans of a prose line (CommonMark: a run of N backticks up to
/// the next run of exactly N).
fn code_spans(line: &str) -> Vec<String> {
    let b = line.as_bytes();
    let (mut i, mut out) = (0, Vec::new());
    while i < b.len() {
        if b[i] != b'`' {
            i += 1;
            continue;
        }
        let start = i;
        while i < b.len() && b[i] == b'`' {
            i += 1;
        }
        let n = i - start;
        let mut j = i;
        let mut close = None;
        while j < b.len() {
            if b[j] == b'`' {
                let s = j;
                while j < b.len() && b[j] == b'`' {
                    j += 1;
                }
                if j - s == n {
                    close = Some(s);
                    break;
                }
            } else {
                j += 1;
            }
        }
        match close {
            Some(c) => {
                out.push(line[i..c].trim().to_string());
                i = c + n;
            }
            None => break,
        }
    }
    out
}

fn extract(root: &Path, path: &Path) -> Vec<Found> {
    let text = std::fs::read_to_string(path).unwrap();
    let file = path
        .strip_prefix(root)
        .unwrap_or(path)
        .display()
        .to_string();
    let mut out = Vec::new();
    // (marker, shell?) of the open fence.
    let mut fence: Option<(String, bool)> = None;
    let mut pending: Option<(usize, String)> = None;
    for (n, line) in text.lines().enumerate().map(|(n, l)| (n + 1, l)) {
        let trimmed = line.trim_start();
        let marker: String = trimmed
            .chars()
            .take_while(|c| *c == '`' || *c == '~')
            .collect();
        if marker.len() >= 3 && marker.chars().all(|c| c == marker.chars().next().unwrap()) {
            match &fence {
                None => {
                    let lang = trimmed[marker.len()..].split_whitespace().next();
                    let shell = SHELL_LANGS.contains(&lang.unwrap_or(""));
                    fence = Some((marker, shell));
                    continue;
                }
                Some((open, _)) if marker.starts_with(open.as_str()) => {
                    fence = None;
                    pending = None;
                    continue;
                }
                _ => {}
            }
        }
        match &fence {
            Some((_, true)) => {
                // Join `\` continuations onto the first line.
                let (start, mut joined) = pending.take().unwrap_or((n, String::new()));
                joined.push_str(line.trim());
                if let Some(head) = joined.strip_suffix('\\') {
                    pending = Some((start, format!("{head} ")));
                    continue;
                }
                for cmd in shell_commands(&joined) {
                    out.push(Found {
                        file: file.clone(),
                        line: start,
                        text: cmd,
                        inline: false,
                    });
                }
            }
            Some((_, false)) => {}
            None => {
                for span in code_spans(line) {
                    // `\|` is a pipe escaped for a Markdown table cell.
                    let span = span.replace("\\|", "|");
                    for cmd in shell_commands(&span) {
                        out.push(Found {
                            file: file.clone(),
                            line: n,
                            text: cmd,
                            inline: true,
                        });
                    }
                }
            }
        }
    }
    out
}

/// The `axe ...` commands of one shell line, each with its trailing comment.
fn shell_commands(line: &str) -> Vec<String> {
    let line = line.trim();
    let line = line.strip_prefix("$ ").unwrap_or(line);
    let (tokens, comment) = split_words(line);
    let mut out = Vec::new();
    for seg in tokens.split(|t| matches!(t.as_str(), "|" | "||" | "&&" | ";")) {
        let seg: Vec<&String> = seg.iter().skip_while(|t| is_env_assignment(t)).collect();
        if seg.first().map(|t| t.as_str()) == Some("axe") {
            let mut cmd = seg.iter().map(|t| quote(t)).collect::<Vec<_>>().join(" ");
            if let Some(c) = &comment {
                cmd.push_str("   ");
                cmd.push_str(c);
            }
            out.push(cmd);
        }
    }
    out
}

fn is_env_assignment(t: &str) -> bool {
    t.split_once('=').is_some_and(|(k, _)| {
        !k.is_empty()
            && k.chars()
                .all(|c| c.is_ascii_uppercase() || c.is_ascii_digit() || c == '_')
    })
}

fn quote(t: &str) -> String {
    if t.is_empty() || t.contains(char::is_whitespace) {
        format!("'{t}'")
    } else {
        t.to_string()
    }
}

/// Shell-like words (quotes, backslash escapes) and an unquoted `# ...`
/// comment. Unbalanced quotes take the rest of the line.
fn split_words(line: &str) -> (Vec<String>, Option<String>) {
    let mut words = Vec::new();
    let mut cur = String::new();
    let mut in_word = false;
    let mut chars = line.char_indices().peekable();
    while let Some((i, c)) = chars.next() {
        match c {
            '#' if !in_word => return (words, Some(line[i..].trim().to_string())),
            c if c.is_whitespace() => {
                if in_word {
                    words.push(std::mem::take(&mut cur));
                    in_word = false;
                }
            }
            '\'' | '"' => {
                in_word = true;
                for (_, q) in chars.by_ref() {
                    if q == c {
                        break;
                    }
                    cur.push(q);
                }
            }
            '\\' => {
                in_word = true;
                if let Some((_, n)) = chars.next() {
                    cur.push(n);
                }
            }
            ';' if in_word => {
                words.push(std::mem::take(&mut cur));
                words.push(";".into());
                in_word = false;
            }
            c => {
                in_word = true;
                cur.push(c);
            }
        }
    }
    if in_word {
        words.push(cur);
    }
    (words, None)
}

fn is_placeholder(t: &str) -> bool {
    let all_caps = t.chars().next().is_some_and(|c| c.is_ascii_uppercase())
        && t.chars()
            .all(|c| c.is_ascii_uppercase() || c.is_ascii_digit() || c == '_');
    all_caps || (t.starts_with('<') && t.ends_with('>')) || is_ellipsis(t)
}

fn is_ellipsis(t: &str) -> bool {
    t == "…" || t == "..."
}

/// `<x>` inside a word (`--file=<path>`, `bot:<name>`) becomes `1`.
fn fill_inner(t: &str) -> String {
    let mut out = String::new();
    let mut rest = t;
    while let Some(s) = rest.find('<') {
        match rest[s..].find('>') {
            Some(e) => {
                out.push_str(&rest[..s]);
                out.push('1');
                rest = &rest[s + e + 1..];
            }
            None => break,
        }
    }
    out.push_str(rest);
    out
}

/// The concrete argv(s) a documented command stands for, after placeholders
/// and alternatives (see the module docs).
fn expand(root: &clap::Command, words: &[String], inline: bool) -> Vec<Vec<String>> {
    fn go(
        inline: bool,
        cmd: &clap::Command,
        words: &[String],
        mut argv: Vec<String>,
        out: &mut Vec<Vec<String>>,
    ) {
        let mut i = 0;
        while i < words.len() {
            let w = &words[i];
            if let Some(flag) = w.strip_prefix('-').filter(|_| w.len() > 1) {
                let (name, inline_value) = match flag.split_once('=') {
                    Some((n, v)) => (n, Some(v)),
                    None => (flag, None),
                };
                let arg = match name.strip_prefix('-') {
                    Some(long) => cmd.get_arguments().find(|a| {
                        a.get_long() == Some(long)
                            || a.get_all_aliases().is_some_and(|al| al.contains(&long))
                    }),
                    None => cmd
                        .get_arguments()
                        .find(|a| name.len() == 1 && a.get_short() == name.chars().next()),
                };
                let dummy = |a: &clap::Arg| {
                    a.get_possible_values()
                        .first()
                        .map(|p| p.get_name().to_string())
                        .unwrap_or_else(|| "1".into())
                };
                match (arg, inline_value) {
                    (Some(a), Some(v)) if is_placeholder(v) => {
                        argv.push(format!("-{name}={}", dummy(a)))
                    }
                    (Some(a), None) if a.get_action().takes_values() => {
                        argv.push(w.clone());
                        match words.get(i + 1) {
                            Some(v) => {
                                i += 1;
                                argv.push(if is_placeholder(v) {
                                    dummy(a)
                                } else {
                                    value(v)
                                });
                            }
                            None if inline => argv.push(dummy(a)),
                            None => {}
                        }
                    }
                    _ => argv.push(fill_inner(w)),
                }
                i += 1;
                continue;
            }
            if cmd.has_subcommands() {
                if is_placeholder(w) {
                    // `axe <command> --help`: the path so far exists.
                    argv.push("--help".into());
                    out.push(argv);
                    return;
                }
                let alts: Vec<&str> = w.split(['/', '|']).collect();
                if alts.len() > 1 && alts.iter().all(|a| cmd.find_subcommand(a).is_some()) {
                    for a in alts {
                        let mut ws = vec![a.to_string()];
                        ws.extend_from_slice(&words[i + 1..]);
                        go(inline, cmd, &ws, argv.clone(), out);
                    }
                    return;
                }
                if let Some(sub) = cmd.find_subcommand(w) {
                    argv.push(w.clone());
                    return go(inline, sub, &words[i + 1..], argv, out);
                }
                argv.push(w.clone());
            } else if is_ellipsis(w) {
                // Elided arguments.
            } else if is_placeholder(w) {
                argv.push("1".into());
            } else {
                argv.push(value(w));
            }
            i += 1;
        }
        out.push(argv);
    }
    /// A value word: `a|b` takes `a`, `<x>` inside it becomes `1`.
    fn value(w: &str) -> String {
        let w = if w.contains('|') && !w.contains(' ') {
            w.split('|').next().unwrap()
        } else {
            w
        };
        fill_inner(w)
    }
    let mut out = Vec::new();
    go(inline, root, &words[1..], vec!["axe".into()], &mut out);
    out
}

/// Ok, or the clap error's first line.
fn check(argv: &[String], inline: bool) -> Result<(), String> {
    let err = match Cli::try_parse_from(argv) {
        Ok(_) => return Ok(()),
        Err(e) => e,
    };
    let ok = match err.kind() {
        ErrorKind::DisplayHelp | ErrorKind::DisplayVersion => true,
        ErrorKind::DisplayHelpOnMissingArgumentOrSubcommand
        | ErrorKind::MissingSubcommand
        | ErrorKind::MissingRequiredArgument => inline,
        _ => false,
    };
    if ok {
        return Ok(());
    }
    let msg = err.render().to_string();
    Err(msg.lines().next().unwrap_or_default().to_string())
}

#[test]
fn doc_commands_parse_against_the_cli() {
    let mut root_cmd = Cli::command();
    root_cmd.build();
    // A variable a flag reads (`AXE_TASK`, ...) would fill a missing argument.
    for c in std::iter::once(&root_cmd).chain(all_subcommands(&root_cmd)) {
        for a in c.get_arguments() {
            if let Some(var) = a.get_env() {
                std::env::remove_var(var);
            }
        }
    }
    let root = repo_root();
    let (mut checked, mut skipped, mut failures) = (0, 0, Vec::new());
    for path in doc_files(&root) {
        for f in extract(&root, &path) {
            if f.text.contains(OPT_OUT) {
                skipped += 1;
                continue;
            }
            let words = split_words(&f.text).0;
            for argv in expand(&root_cmd, &words, f.inline) {
                checked += 1;
                if let Err(e) = check(&argv, f.inline) {
                    failures.push(format!(
                        "{}:{}: `{}` (checked as `{}`): {e}",
                        f.file,
                        f.line,
                        f.text,
                        argv.join(" ")
                    ));
                }
            }
        }
    }
    println!("doc commands: {checked} checked, {skipped} opted out with `{OPT_OUT}`");
    assert!(
        failures.is_empty(),
        "{} documented axe command(s) do not parse (fix the doc, or mark an \
         intended error with a trailing `{OPT_OUT}` comment):\n{}",
        failures.len(),
        failures.join("\n")
    );
    // Guards the extractor itself: the docs name far more commands than this.
    assert!(checked >= 50, "only {checked} doc commands found");
}

/// Every `axe rc` verb is shown in the user docs, so the remote-control
/// commands are documented where `doc_commands_parse_against_the_cli`
/// checks them.
#[test]
fn every_rc_verb_is_documented() {
    let root = repo_root();
    let docs: String = doc_files(&root)
        .iter()
        .map(|p| std::fs::read_to_string(p).unwrap())
        .collect();
    let cli = Cli::command();
    let rc = cli.find_subcommand("rc").expect("axe rc");
    for verb in rc.get_subcommands().map(|c| c.get_name()) {
        assert!(
            docs.contains(&format!("axe rc {verb}")),
            "`axe rc {verb}` is in no user doc"
        );
    }
}

fn all_subcommands(cmd: &clap::Command) -> Vec<&clap::Command> {
    cmd.get_subcommands()
        .flat_map(|s| std::iter::once(s).chain(all_subcommands(s)))
        .collect()
}
