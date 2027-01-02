//! Identity and access (store doc harvis/docs/decisions/axe-chat-channel.md
//! §2-§3, phase P1): who a request is (`principals`), the secrets that say
//! so (`tokens`), what each principal may do (`iam_bindings` over the four
//! built-in roles) and the audit trail (`iam_events`).
//!
//! Every bearer secret but the boot `ops` token (a file, the server's) is a
//! `tokens` row: CLI API keys, browser sessions, one-time login links and
//! the per-run tokens the node hands each agent run. Only a secret's
//! SHA-256 is stored; the secret itself is shown once, when it is minted.
//!
//! Principals are text ids: `owner`, `ops`, `bot:<name>`, `agent` (every
//! task run: task runs share the bot role) and `node:<id>`.
use anyhow::{bail, Context, Result};
use base64::engine::general_purpose::URL_SAFE_NO_PAD as B64;
use base64::Engine as _;
use rusqlite::{params, Connection, OptionalExtension};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};

/// The IAM tables.
pub const SCHEMA: &str = "
CREATE TABLE IF NOT EXISTS principals (
 id TEXT PRIMARY KEY, kind TEXT NOT NULL, ref TEXT, display TEXT, created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS tokens (
 id INTEGER PRIMARY KEY, principal_id TEXT NOT NULL REFERENCES principals(id),
 kind TEXT NOT NULL, label TEXT, hash TEXT NOT NULL UNIQUE, role_override TEXT,
 run_id INTEGER, context_id TEXT, expires_at INTEGER, last_used_at INTEGER,
 revoked_at INTEGER, created_at INTEGER NOT NULL, created_by INTEGER, node TEXT
);
CREATE INDEX IF NOT EXISTS tokens_run ON tokens(run_id) WHERE run_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS tokens_node ON tokens(node) WHERE node IS NOT NULL;
CREATE TABLE IF NOT EXISTS iam_bindings (
 id INTEGER PRIMARY KEY, principal TEXT NOT NULL, grant_kind TEXT NOT NULL,
 grant_name TEXT NOT NULL, resource TEXT NOT NULL DEFAULT '*',
 created_by TEXT NOT NULL, created_at INTEGER NOT NULL,
 UNIQUE(principal, grant_kind, grant_name, resource)
);
CREATE TABLE IF NOT EXISTS iam_events (
 id INTEGER PRIMARY KEY, at INTEGER NOT NULL, token_id INTEGER, actor TEXT NOT NULL,
 kind TEXT NOT NULL, target TEXT, detail TEXT, why TEXT
);
";

pub const OWNER: &str = "owner";
pub const OPS: &str = "ops";
/// The principal of every task run (`AXE_ACTOR=agent`).
pub const AGENT: &str = "agent";
/// The co-located node's principal (`axe mono`, cloud pods).
pub const NODE_DEFAULT: &str = "node:default";
/// Every local bot: a binding to this group applies to each `bot:<name>`
/// (`axe bot access allow <bot> local_bots` opens a bot to all of them).
pub const LOCAL_BOTS: &str = "group:local_bots";

pub const ROLE_OWNER: &str = "roles/owner";
pub const ROLE_OPS: &str = "roles/ops.login_minter";
pub const ROLE_BOT: &str = "roles/bot.default";
pub const ROLE_NODE: &str = "roles/node.default";
/// A read-only key for exporters and dashboards (task 3449): only for a
/// token's narrower role (`axe token create --role roles/stats.reader`).
pub const ROLE_STATS: &str = "roles/stats.reader";

/// Token kinds.
pub const API_KEY: &str = "api_key";
pub const SESSION: &str = "session";
pub const LOGIN_LINK: &str = "login_link";
pub const RUN: &str = "run";
/// A Desktop pairing code (task 3715): the owner's one-time code that
/// [`redeem_pairing`] trades for an API key. Never a bearer.
pub const PAIRING: &str = "pairing";
/// The owner's token in one `axe shell --owner` session (`tunnel_session.rs`):
/// it works while that session and the key that opened it live, and
/// [`shell_may`] says what it may not do.
pub const SHELL: &str = "shell";
pub const KINDS: [&str; 6] = [API_KEY, SESSION, LOGIN_LINK, RUN, PAIRING, SHELL];

/// How long a pairing code lives: 10 minutes.
pub const PAIRING_TTL: i64 = 600;

/// A run token outlives no run, and no run lives past this anyway.
pub const RUN_TTL: i64 = 7 * 86_400;

/// The longest a [`SHELL`] token lives, however long its session.
pub const SHELL_TTL: i64 = 86_400;

/// Attaching and detaching docs in a scope outside the caller's own bot, and
/// changing a skill or bundle attached there. Its resource is that scope
/// (`global`, `label:<name>`, `owner:<name>`, `repo:<name>`) or [`POLICY`],
/// never `*`. No bot role holds it; only the owner grants it.
pub const DOC_ATTACH: &str = "doc.attach";

/// Delegating label rules on `label:<name>` or `*`. Only the owner grants it.
pub const LABEL_RUNTIME: &str = "label.runtime";

/// The [`DOC_ATTACH`] resource for the docs under `policy/`.
pub const POLICY: &str = "policy";

/// Opening a TCP or a shell session on a node (`GET /api/tunnels/dial`): the
/// owner's alone, in no other role.
pub const TUNNEL_TCP: &str = "tunnel.tcp";
pub const TUNNEL_SHELL: &str = "tunnel.shell";

/// Every permission a route may need ([`ROLES`]; the server's route table
/// maps each route to one).
pub const PERMS: &[&str] = &[
    "meta.read",
    "login_link.create",
    "iam.admin",
    "node.manage",
    "dispatcher.claim",
    "dispatcher.report",
    "task.rw",
    "doc.rw",
    DOC_ATTACH,
    "blob.rw",
    "bot.read",
    "bot.self",
    "bot.reach",
    "bot.control",
    "bot.runtime",
    "chat.member",
    "service.manage",
    "runtime.manage",
    "goal.rw",
    "routine.rw",
    "rule.rw",
    "repo.rw",
    "form.rw",
    "ask.rw",
    "tunnel.rw",
    TUNNEL_TCP,
    TUNNEL_SHELL,
    "admission.manage",
    "label.rename",
    LABEL_RUNTIME,
    "setup.rw",
    "pin.rw",
    "owner.identity",
    "stats.read",
    "usage.rw",
    "backup",
    "rc.read",
    "rc.drive",
];

/// The bot role: shared content and the bot's own work. No security
/// config (store doc harvis/docs/decisions/axe-principal-isolation.md §2,
/// §3.5): the IAM, node and owner-identity routes, login links (an owner
/// link is an owner session), backups (the whole database), runtimes,
/// admission, the repo registry, setup and pins are the human's; bots read them
/// (`stats.read`). `rule.rw` reaches only a bot's own rules: the server's
/// owned-work gate refuses any other (task 3422). `bot.self` reaches only the
/// bot's own resources ([`effective_perm`]): no `bot.reach` or
/// `bot.control` on any other bot: reach comes from a binding on each bot
/// (`bot add` grants [`LOCAL_BOTS`] one). `rc.read` and `rc.drive` only let
/// a bot's request reach a remote-control client (Axe Desktop), which
/// decides itself what that bot may see or change. A bot may select its
/// own backup. Only the owner can delegate primary and cross-bot runtime
/// selection with `bot.runtime`, independent of `bot.control`.
const BOT_PERMS: &[&str] = &[
    "meta.read",
    "task.rw",
    "doc.rw",
    "blob.rw",
    "bot.read",
    "bot.self",
    "chat.member",
    "service.manage",
    "goal.rw",
    "routine.rw",
    "rule.rw",
    "form.rw",
    "ask.rw",
    "tunnel.rw",
    "label.rename",
    "stats.read",
    "usage.rw",
    "rc.read",
    "rc.drive",
];

/// The node role: the node protocol (`/api/dispatcher/...`) and what anyone
/// signed in may read. The few other calls a node makes (its run
/// workspaces' reads, its housekeeping) are named one by one in
/// `crates/axe-service/src/node_access.rs` and reach only its own work
/// (`node_work.rs`).
const NODE_PERMS: &[&str] = &["meta.read", "dispatcher.claim", "dispatcher.report"];

/// The built-in roles and their permissions (`*`: every one).
pub const ROLES: &[(&str, &[&str])] = &[
    (ROLE_OWNER, &["*"]),
    (ROLE_OPS, &["meta.read", "login_link.create"]),
    (ROLE_BOT, BOT_PERMS),
    (ROLE_NODE, NODE_PERMS),
    (ROLE_STATS, &["meta.read", "stats.read"]),
];

/// A role's permissions; `None` for no such role.
pub fn role_perms(role: &str) -> Option<&'static [&'static str]> {
    ROLES.iter().find(|(r, _)| *r == role).map(|(_, p)| *p)
}

/// One grant: a role or a single permission on a resource (`*`,
/// `bot:<name>`, `label:<name>` or a doc scope).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Grant {
    pub role: bool,
    pub name: String,
    pub resource: String,
}

/// Whether permission `held` covers `perm`: itself, `*`, or `bot.control`
/// (which covers `bot.reach`: whoever may control a bot may wake it).
fn covers(held: &str, perm: &str) -> bool {
    held == "*" || held == perm || (held == "bot.control" && perm == "bot.reach")
}

/// Whether `grants` give `perm` on `resource`.
pub fn allows(grants: &[Grant], perm: &str, resource: &str) -> bool {
    grants.iter().any(|g| {
        let on = g.resource == "*" || g.resource == resource;
        let has = if g.role {
            role_perms(&g.name).is_some_and(|p| p.iter().any(|x| covers(x, perm)))
        } else {
            covers(&g.name, perm)
        };
        on && has
    })
}

/// The permission a call really needs on `resource` from a caller that acts
/// as bot `own` (its own `bot:<name>`, if any): on its own bot a wake needs
/// only `bot.self`; on any other bot `bot.self` (control, notes, board,
/// schedules, Telegram) needs `bot.control`, so no role's `bot.self` ever
/// reaches past its own bot.
pub fn effective_perm<'a>(own: Option<&str>, perm: &'a str, resource: &str) -> &'a str {
    let is_bot = resource.starts_with("bot:");
    let mine = is_bot && own == Some(resource);
    match perm {
        "bot.self" if is_bot && !mine => "bot.control",
        "bot.reach" if mine => "bot.self",
        p => p,
    }
}

/// Whether a [`SHELL`] token may use `perm`, to `read` or to write: what
/// would outlive the session (keys, sign-ins, a node's own work, whose runs
/// have tokens, the whole database) or change access is not for it. The service layer allows a
/// few of these writes by name (`axe_service`).
pub fn shell_may(perm: &str, read: bool) -> bool {
    match perm {
        "login_link.create" | "dispatcher.claim" | "dispatcher.report" | "backup" => false,
        "iam.admin" | "node.manage" | "owner.identity" => read,
        _ => true,
    }
}

/// The principal kind of an id.
pub fn kind_of(principal: &str) -> &'static str {
    match principal {
        OWNER => "owner",
        OPS => "ops",
        AGENT => "bot",
        p if p.starts_with("bot:") => "bot",
        p if p.starts_with("node:") => "node",
        p if p.starts_with("peer:") => "peer",
        p if p.starts_with("group:") => "group",
        _ => "human",
    }
}

/// The role a new principal of `kind` gets on `*`.
fn default_role(kind: &str) -> Option<&'static str> {
    match kind {
        "owner" => Some(ROLE_OWNER),
        "ops" => Some(ROLE_OPS),
        "bot" => Some(ROLE_BOT),
        "node" => Some(ROLE_NODE),
        _ => None,
    }
}

/// Seeds `owner` and `ops` with their roles; idempotent.
pub fn seed(conn: &Connection) -> Result<()> {
    let now = crate::remote::epoch();
    for p in [OWNER, OPS] {
        ensure_principal(conn, p, now)?;
    }
    Ok(())
}

/// Adds `principal` (and its kind's default role binding) if new.
pub fn ensure_principal(conn: &Connection, principal: &str, now: i64) -> Result<()> {
    let kind = kind_of(principal);
    let reference = principal.split_once(':').map(|(_, r)| r);
    let added = conn.execute(
        "INSERT OR IGNORE INTO principals(id, kind, ref, display, created_at) VALUES(?1,?2,?3,?1,?4)",
        params![principal, kind, reference, now],
    )?;
    if added > 0 {
        if let Some(role) = default_role(kind) {
            conn.execute(
                "INSERT OR IGNORE INTO iam_bindings(principal, grant_kind, grant_name, resource, created_by, created_at)
                 VALUES(?1,'role',?2,'*','system',?3)",
                params![principal, role, now],
            )?;
        }
    }
    Ok(())
}

/// A principal's grants, with those of the groups it is in (every
/// `bot:<name>` is in [`LOCAL_BOTS`]).
pub fn grants(conn: &Connection, principal: &str) -> Result<Vec<Grant>> {
    let group = principal.starts_with("bot:").then_some(LOCAL_BOTS);
    let mut stmt = conn.prepare(
        "SELECT grant_kind, grant_name, resource FROM iam_bindings
         WHERE principal=?1 OR principal=?2 ORDER BY id",
    )?;
    let rows = stmt.query_map(params![principal, group], |r| {
        Ok(Grant {
            role: r.get::<_, String>(0)? == "role",
            name: r.get(1)?,
            resource: r.get(2)?,
        })
    })?;
    Ok(rows.collect::<rusqlite::Result<_>>()?)
}

/// The access a rename of `from` to `to` (both `bot:<name>`) would change
/// past what the owner set, one phrase each: bindings are by name and stay
/// behind, so the new name brings its own. It counts what `to` would hold
/// that `from` does not (made for it beforehand, or a new principal's default
/// role), who holds access on `to`, and who loses access on `from` (but not
/// `local_bots`' `bot.reach`: the bot only gets more closed).
pub fn rename_access(conn: &Connection, from: &str, to: &str) -> Result<Vec<String>> {
    // A name's grants, or a new principal's default role when it has no row.
    let holds = |name: &str| -> Result<Vec<Grant>> {
        let mut all = grants(conn, name)?;
        let known: bool = conn.query_row(
            "SELECT EXISTS(SELECT 1 FROM principals WHERE id=?1)",
            [name],
            |r| r.get(0),
        )?;
        if let Some(role) = default_role(kind_of(name)).filter(|_| !known) {
            all.push(Grant {
                role: true,
                name: role.into(),
                resource: "*".into(),
            });
        }
        Ok(all)
    };
    let mut next = holds(to)?;
    let held = holds(from)?;
    next.retain(|g| !held.contains(g));
    let mut out: Vec<String> = next
        .iter()
        .map(|g| format!("{to} holds {} on {}", g.name, g.resource))
        .collect();
    let mut stmt = conn.prepare(
        "SELECT principal || ' holds ' || grant_name || ' on ' || resource FROM iam_bindings
         WHERE resource IN (?2, 'owner:' || ?2)
           OR (resource IN (?1, 'owner:' || ?1) AND principal!=?1
           AND NOT (principal=?3 AND grant_name='bot.reach'))
         ORDER BY id",
    )?;
    let on = stmt.query_map(params![from, to, LOCAL_BOTS], |r| r.get::<_, String>(0))?;
    for line in on {
        let line = line?;
        if !out.contains(&line) {
            out.push(line);
        }
    }
    Ok(out)
}

/// Whether a write by `principal`'s credential may name `actor` in its body
/// (`None`: omitted, which takes the principal's own). The owner may write
/// as `human` or `owner`; a node as its own actors; a bot or task run only
/// as itself, so no bot can speak for the owner or another bot.
pub fn actor_ok(principal: &str, actor: Option<&str>) -> bool {
    let Some(actor) = actor.filter(|a| !a.is_empty()) else {
        return true;
    };
    match kind_of(principal) {
        "owner" => matches!(actor, "human" | "owner"),
        "node" => matches!(actor, "dispatcher" | "housekeeper" | "ops"),
        _ => actor == principal,
    }
}

/// Adds a binding: `principal` gets role or permission `name` on
/// `resource`. Requires `iam.admin`. Only the owner can grant `bot.runtime`,
/// [`LABEL_RUNTIME`] and [`DOC_ATTACH`], including through a wildcard. Audits the change and
/// returns whether it was new.
#[allow(clippy::too_many_arguments)]
pub fn grant(
    conn: &Connection,
    caller: &Ctx,
    by: &By,
    principal: &str,
    role: bool,
    name: &str,
    resource: &str,
    why: Option<&str>,
    now: i64,
) -> Result<bool> {
    if !check(conn, caller, "iam.admin", "*")? {
        return Err(crate::db::Forbidden(format!(
            "{} lacks iam.admin: only the owner changes IAM bindings",
            caller.principal
        ))
        .into());
    }
    // Even a delegated IAM administrator cannot grant these directly or via
    // an all-permissions binding.
    if caller.principal != OWNER
        && matches!(
            name,
            "bot.runtime" | LABEL_RUNTIME | DOC_ATTACH | "*" | ROLE_OWNER
        )
    {
        return Err(crate::db::Forbidden(format!("only the owner may grant {name}")).into());
    }
    if role && role_perms(name).is_none() {
        bail!("unknown role {name:?}");
    }
    if !role && name != "*" && !PERMS.contains(&name) {
        bail!("unknown permission {name:?}");
    }
    if !role && name == DOC_ATTACH {
        if resource != POLICY && crate::doc::Scope::parse(resource).is_err() {
            bail!(
                "{DOC_ATTACH} applies to one named scope: global, label:<name>, owner:<name>, \
                 repo:<name> or {POLICY}, not {resource:?}"
            );
        }
    } else if !role && name == LABEL_RUNTIME {
        if resource != "*" {
            let label = resource.strip_prefix("label:").with_context(|| {
                format!("{LABEL_RUNTIME} applies to label:<name> or *, not {resource:?}")
            })?;
            crate::db::validate_name("label", label)?;
        }
    } else if resource != "*" && !resource.starts_with("bot:") {
        bail!("a resource is * or bot:<name>, not {resource:?}");
    }
    bindable(principal)?;
    let kind = if role { "role" } else { "perm" };
    let added = conn.execute(
        "INSERT OR IGNORE INTO iam_bindings(principal, grant_kind, grant_name, resource, created_by, created_at)
         VALUES(?1,?2,?3,?4,?5,?6)",
        params![principal, kind, name, resource, by.actor, now],
    )? > 0;
    if added {
        record(
            conn,
            by,
            "binding_add",
            principal,
            &serde_json::json!({"grant_kind": kind, "grant": name, "resource": resource}),
            why,
            now,
        )?;
    }
    Ok(added)
}

/// Removes a binding ([`grant`]'s inverse, `iam.admin` only). Returns
/// whether there was one.
#[allow(clippy::too_many_arguments)]
pub fn ungrant(
    conn: &Connection,
    caller: &Ctx,
    by: &By,
    principal: &str,
    role: bool,
    name: &str,
    resource: &str,
    why: Option<&str>,
    now: i64,
) -> Result<bool> {
    if !check(conn, caller, "iam.admin", "*")? {
        return Err(crate::db::Forbidden(format!(
            "{} lacks iam.admin: only the owner changes IAM bindings",
            caller.principal
        ))
        .into());
    }
    let kind = if role { "role" } else { "perm" };
    let removed = conn.execute(
        "DELETE FROM iam_bindings WHERE principal=?1 AND grant_kind=?2 AND grant_name=?3 AND resource=?4",
        params![principal, kind, name, resource],
    )? > 0;
    if removed {
        record(
            conn,
            by,
            "binding_rm",
            principal,
            &serde_json::json!({"grant_kind": kind, "grant": name, "resource": resource}),
            why,
            now,
        )?;
    }
    Ok(removed)
}

/// Whether `principal` may hold a binding: a bot, task runs (`agent`), a
/// node, [`LOCAL_BOTS`] or [`OPS`] (an orchestrator's credential, e.g.
/// `node.manage` to enroll nodes without `iam.admin`). The owner holds
/// everything already.
pub fn bindable(principal: &str) -> Result<()> {
    let named = |p: &str| {
        !p.is_empty()
            && p.len() <= 64
            && p.chars()
                .all(|c| c.is_ascii_alphanumeric() || matches!(c, '-' | '_' | '.'))
    };
    let ok = principal == AGENT
        || principal == LOCAL_BOTS
        || principal == OPS
        || principal.strip_prefix("bot:").is_some_and(named)
        || principal.strip_prefix("node:").is_some_and(named);
    if !ok {
        bail!(
            "a binding's principal is bot:<name>, agent, node:<id>, ops or {LOCAL_BOTS}, not {principal:?}"
        );
    }
    Ok(())
}

/// Who a request is, for authorization.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct Ctx {
    pub principal: String,
    /// A narrower role the credential carries (a role-scoped login link's
    /// session): its permissions replace the principal's.
    pub role_override: Option<String>,
    /// A task run's task: the run acts as the bot that owns it (`bot.self`
    /// on that bot, and that bot's bindings on other bots).
    pub task: Option<i64>,
}

/// The bot a caller acts as: its own `bot:<name>`, or for a task run the
/// bot that owns its task.
pub fn acts_as(conn: &Connection, ctx: &Ctx) -> Result<Option<String>> {
    if ctx.principal.starts_with("bot:") {
        return Ok(Some(ctx.principal.clone()));
    }
    let Some(task) = ctx.task.filter(|_| ctx.principal == AGENT) else {
        return Ok(None);
    };
    let owner: Option<String> = conn
        .query_row("SELECT owner FROM tasks WHERE id=?1", [task], |r| r.get(0))
        .optional()?
        .flatten();
    Ok(owner.filter(|o| o.starts_with("bot:")))
}

/// Whether `ctx` may use `perm` on `resource` (`*`, `bot:<name>`,
/// `label:<name>` or a doc scope): the principal's bindings grant it
/// ([`effective_perm`]: on another bot, `bot.self` needs `bot.control`) and, when the credential carries a role
/// override, that role has it too (an override only ever narrows).
pub fn check(conn: &Connection, ctx: &Ctx, perm: &str, resource: &str) -> Result<bool> {
    let own = if resource.starts_with("bot:") || matches!(perm, DOC_ATTACH | LABEL_RUNTIME) {
        acts_as(conn, ctx)?
    } else {
        None
    };
    let held = held(conn, ctx, own.as_deref())?;
    Ok(permits(
        &held,
        own.as_deref(),
        ctx.role_override.as_deref(),
        perm,
        resource,
    ))
}

/// The grants `ctx` holds: its principal's and, for a task run, those of
/// the bot it acts as (`own`): a task run is that bot's work.
fn held(conn: &Connection, ctx: &Ctx, own: Option<&str>) -> Result<Vec<Grant>> {
    let mut held = grants(conn, &ctx.principal)?;
    if let Some(o) = own.filter(|o| *o != ctx.principal) {
        held.extend(grants(conn, o)?);
    }
    Ok(held)
}

/// [`check`] on grants already read: `held` give `perm` on `resource` and
/// an override role (`role_override`), if any, has it too.
fn permits(
    held: &[Grant],
    own: Option<&str>,
    role_override: Option<&str>,
    perm: &str,
    resource: &str,
) -> bool {
    let perm = effective_perm(own, perm, resource);
    if let Some(role) = role_override {
        let narrowed = [Grant {
            role: true,
            name: role.into(),
            resource: "*".into(),
        }];
        if !allows(&narrowed, perm, resource) {
            return false;
        }
    }
    allows(held, perm, resource)
}

/// One permission a key holds on a resource (`*` or `bot:<name>`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "ts", derive(ts_rs::TS))]
pub struct KeyPerm {
    pub perm: String,
    pub resource: String,
}

/// What a token may really do (task 3371): its principal's grants,
/// narrowed (never widened) by its role override, as [`check`] decides.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "ts", derive(ts_rs::TS))]
pub struct KeyAccess {
    pub token: i64,
    /// `owner` (the owner, no override: everything), `principal` (its
    /// principal's grants, no override) or `narrowed` (an override role).
    pub mode: String,
    pub principal: String,
    /// The override role, for `narrowed`.
    pub role: Option<String>,
    /// Every permission it holds, in [`PERMS`] order: on `*`, then on
    /// each bot where it holds one it lacks on `*` (`bot.self` on `*`
    /// reaches only its own bot, [`effective_perm`]).
    pub perms: Vec<KeyPerm>,
    /// What its principal holds that the override takes away (empty unless
    /// `narrowed`).
    pub removed: Vec<KeyPerm>,
}

/// The effective access of token `t` ([`KeyAccess`]): each permission in
/// [`PERMS`] on `*` and on every bot its grants name, through the same
/// [`permits`] [`check`] uses.
pub fn key_access(conn: &Connection, t: &Token) -> Result<KeyAccess> {
    let ctx = Ctx {
        principal: t.principal.clone(),
        role_override: t.role_override.clone(),
        task: None,
    };
    let own = acts_as(conn, &ctx)?;
    let held = held(conn, &ctx, own.as_deref())?;
    let mut resources: Vec<String> = vec!["*".into()];
    for r in own
        .iter()
        .cloned()
        .chain(held.iter().map(|g| g.resource.clone()))
    {
        if !resources.contains(&r) {
            resources.push(r);
        }
    }
    resources[1..].sort();
    let list = |role: Option<&str>| {
        let mut out = Vec::new();
        for perm in PERMS {
            for r in &resources {
                let on_all = r != "*" && permits(&held, own.as_deref(), role, perm, "*");
                if !on_all && permits(&held, own.as_deref(), role, perm, r) {
                    out.push(KeyPerm {
                        perm: (*perm).into(),
                        resource: r.clone(),
                    });
                }
            }
        }
        out
    };
    let perms = list(ctx.role_override.as_deref());
    let removed = match &ctx.role_override {
        Some(_) => list(None)
            .into_iter()
            .filter(|p| !perms.contains(p))
            .collect(),
        None => Vec::new(),
    };
    let mode = match (&ctx.role_override, t.principal.as_str()) {
        (Some(_), _) => "narrowed",
        (None, OWNER) => "owner",
        (None, _) => "principal",
    };
    Ok(KeyAccess {
        token: t.id,
        mode: mode.into(),
        principal: t.principal.clone(),
        role: ctx.role_override,
        perms,
        removed,
    })
}

/// One `iam_bindings` row as the API shows it.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Binding {
    pub id: i64,
    pub principal: String,
    /// `role` or `perm`.
    pub grant_kind: String,
    pub grant: String,
    pub resource: String,
    pub created_by: String,
    pub created_at: String,
}

/// Does anyone hold this permission on this exact name? Wildcards cover
/// both sides of a rename and cannot change access when a name moves.
pub fn granted_on(conn: &Connection, perm: &str, resource: &str) -> Result<bool> {
    Ok(conn.query_row(
        "SELECT EXISTS(SELECT 1 FROM iam_bindings
         WHERE grant_kind='perm' AND grant_name=?1 AND resource=?2)",
        params![perm, resource],
        |row| row.get(0),
    )?)
}

/// Bindings, oldest first, optionally of one principal and/or on one
/// resource (`bot:<name>` also lists the `*` ones that apply to it).
pub fn bindings(
    conn: &Connection,
    principal: Option<&str>,
    resource: Option<&str>,
) -> Result<Vec<Binding>> {
    let mut stmt = conn.prepare(
        "SELECT id, principal, grant_kind, grant_name, resource, created_by, created_at
         FROM iam_bindings WHERE (?1 IS NULL OR principal=?1)
           AND (?2 IS NULL OR resource=?2 OR resource='*') ORDER BY id",
    )?;
    let rows = stmt.query_map(params![principal, resource], |r| {
        Ok(Binding {
            id: r.get(0)?,
            principal: r.get(1)?,
            grant_kind: r.get(2)?,
            grant: r.get(3)?,
            resource: r.get(4)?,
            created_by: r.get(5)?,
            created_at: crate::sealed::format_time(r.get(6)?),
        })
    })?;
    Ok(rows.collect::<rusqlite::Result<_>>()?)
}

/// Who may reach bot `bot` (wake it, message it): the bindings that give
/// `bot.reach` (or `bot.control`) on it. The owner is always among them.
pub fn reach_of(conn: &Connection, bot: &str) -> Result<Vec<Binding>> {
    let resource = format!("bot:{bot}");
    Ok(bindings(conn, None, Some(&resource))?
        .into_iter()
        .filter(|b| {
            let g = [Grant {
                role: b.grant_kind == "role",
                name: b.grant.clone(),
                resource: b.resource.clone(),
            }];
            allows(&g, "bot.reach", &resource)
        })
        .collect())
}

/// Bot `bot`'s reach policy, from [`reach_of`]: `local_bots` (every local
/// bot may reach it), `allowlist` (some principals besides the owner) or
/// `owner_only`.
pub fn reach_policy(conn: &Connection, bot: &str) -> Result<&'static str> {
    let reach = reach_of(conn, bot)?;
    let open = reach.iter().any(|b| b.principal == LOCAL_BOTS);
    let others = reach
        .iter()
        .any(|b| b.principal != OWNER && b.principal != LOCAL_BOTS);
    Ok(match (open, others) {
        (true, _) => "local_bots",
        (false, true) => "allowlist",
        (false, false) => "owner_only",
    })
}

/// A cross-bot wake link seen in `bot_wakes` ([`audit_wakes`]).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct WakeLink {
    /// Who queued the wakes: `bot:<name>` or `agent` (task runs).
    pub from: String,
    /// The bot woken.
    pub to: String,
    pub wakes: i64,
    pub last_at: String,
    /// Whether `from` may reach `to` now by its bindings. (A task run
    /// always reaches the bot that owns its task: wakes from those count
    /// here too, and need no binding.)
    pub allowed: bool,
}

/// The cross-bot wakes of the last `days` days: who (another bot, or a task
/// run) woke which bot, how often, and whether that is still allowed.
/// Migration aid: each link not allowed is an `axe bot access allow` for the
/// owner to approve or leave.
pub fn audit_wakes(conn: &Connection, days: i64, now: i64) -> Result<Vec<WakeLink>> {
    if days <= 0 {
        bail!("days must be positive");
    }
    let since = crate::sealed::format_time(now - days * 86_400);
    let mut stmt = conn.prepare(
        "SELECT w.actor, b.name, count(*), max(w.created_at) FROM bot_wakes w
         JOIN bots b ON b.id = w.bot_id
         WHERE w.kind = 'wake' AND julianday(w.created_at) >= julianday(?1)
           AND (w.actor LIKE 'bot:%' OR w.actor = 'agent') AND w.actor != 'bot:' || b.name
         GROUP BY w.actor, b.name ORDER BY count(*) DESC, w.actor, b.name",
    )?;
    let rows: Vec<(String, String, i64, String)> = stmt
        .query_map([since], |r| {
            Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?))
        })?
        .collect::<rusqlite::Result<_>>()?;
    let mut out = Vec::new();
    for (from, to, wakes, last_at) in rows {
        let ctx = Ctx {
            principal: from.clone(),
            ..Ctx::default()
        };
        let allowed = check(conn, &ctx, "bot.reach", &format!("bot:{to}"))?;
        out.push(WakeLink {
            from,
            to,
            wakes,
            last_at,
            allowed,
        });
    }
    Ok(out)
}

/// A token as the API shows it: never its secret or hash.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "ts", derive(ts_rs::TS), ts(rename = "ApiToken"))]
pub struct Token {
    pub id: i64,
    pub principal: String,
    pub kind: String,
    pub label: Option<String>,
    pub role_override: Option<String>,
    pub run_id: Option<i64>,
    pub context_id: Option<String>,
    pub expires_at: Option<String>,
    pub last_used_at: Option<String>,
    pub revoked_at: Option<String>,
    pub created_at: String,
    /// The node a node key speaks for and a run token's run runs on
    /// (`node:<id>`, `node_bind.rs`); none for any other token.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "ts", ts(optional))]
    pub node: Option<String>,
}

/// What [`mint`] makes.
#[derive(Debug, Clone, Default)]
pub struct NewToken {
    pub principal: String,
    pub kind: String,
    pub label: Option<String>,
    pub role_override: Option<String>,
    pub run_id: Option<i64>,
    pub context_id: Option<String>,
    /// Seconds from now; `None`: no expiry.
    pub ttl: Option<i64>,
    /// The node a node key speaks for (`tokens.node`, `node_bind.rs`).
    pub node: Option<String>,
}

/// Who did an IAM change: the credential (a token id; none for an open
/// server, the ops file or the server itself) and its actor name.
#[derive(Debug, Clone)]
pub struct By {
    pub token_id: Option<i64>,
    pub actor: String,
}

impl By {
    pub fn system() -> By {
        By {
            token_id: None,
            actor: "system".into(),
        }
    }
}

/// The SHA-256 a secret is stored as.
pub fn hash(secret: &str) -> String {
    let d = Sha256::digest(secret.as_bytes());
    d.iter().map(|b| format!("{b:02x}")).collect()
}

/// A new secret: `axe_<k|s|l|p|t|r>_` and 32 random bytes, so a leaked one is
/// recognisable (and its kind with it).
pub fn new_secret(kind: &str) -> String {
    let mut raw = [0u8; 32];
    rand_core::RngCore::fill_bytes(&mut rand_core::OsRng, &mut raw);
    let tag = match kind {
        API_KEY => "k",
        SESSION => "s",
        LOGIN_LINK => "l",
        PAIRING => "p",
        SHELL => "t",
        _ => "r",
    };
    format!("axe_{tag}_{}", B64.encode(raw))
}

/// Whether `secret` has the shape of a [`new_secret`].
pub fn looks_like_token(secret: &str) -> bool {
    secret.len() == 49 && secret.starts_with("axe_") && secret.as_bytes()[5] == b'_'
}

fn time_of(t: Option<i64>) -> Option<String> {
    t.map(crate::sealed::format_time)
}

const COLS: &str = "id, principal_id, kind, label, role_override, run_id, context_id, expires_at,
 last_used_at, revoked_at, created_at, node";

/// A [`COLS`] row; `live` has the newer last uses ([`crate::live`]).
fn row(r: &rusqlite::Row, live: Option<&crate::live::Live>) -> rusqlite::Result<Token> {
    let id = r.get(0)?;
    let used: Option<i64> = r.get(8)?;
    Ok(Token {
        id,
        principal: r.get(1)?,
        kind: r.get(2)?,
        label: r.get(3)?,
        role_override: r.get(4)?,
        run_id: r.get(5)?,
        context_id: r.get(6)?,
        expires_at: time_of(r.get(7)?),
        last_used_at: time_of(live.map_or(used, |l| l.last_use(id, used))),
        revoked_at: time_of(r.get(9)?),
        created_at: crate::sealed::format_time(r.get(10)?),
        node: r.get(11)?,
    })
}

pub fn get(conn: &Connection, id: i64) -> Result<Option<Token>> {
    let live = crate::live::of(conn);
    Ok(conn
        .query_row(
            &format!("SELECT {COLS} FROM tokens WHERE id=?1"),
            [id],
            |r| row(r, live.as_deref()),
        )
        .optional()?)
}

/// Appends an `iam_events` row.
pub fn record(
    conn: &Connection,
    by: &By,
    kind: &str,
    target: &str,
    detail: &serde_json::Value,
    why: Option<&str>,
    now: i64,
) -> Result<()> {
    conn.execute(
        "INSERT INTO iam_events(at, token_id, actor, kind, target, detail, why) VALUES(?1,?2,?3,?4,?5,?6,?7)",
        params![now, by.token_id, by.actor, kind, target, detail.to_string(), why],
    )?;
    Ok(())
}

/// Mints a token; returns it and its secret (shown this once).
pub fn mint(conn: &Connection, t: &NewToken, by: &By, now: i64) -> Result<(Token, String)> {
    if !KINDS.contains(&t.kind.as_str()) {
        bail!("unknown token kind {:?}", t.kind);
    }
    if let Some(role) = &t.role_override {
        if role_perms(role).is_none() {
            bail!(
                "unknown role {role:?}: one of {}",
                ROLES.iter().map(|(r, _)| *r).collect::<Vec<_>>().join(", ")
            );
        }
    }
    if let Some(ttl) = t.ttl {
        if ttl <= 0 {
            bail!("a token's ttl must be positive");
        }
    }
    if let Some(l) = &t.label {
        if l.chars().count() > 100 || l.chars().any(char::is_control) {
            bail!("a token label is at most 100 characters, with no control characters");
        }
    }
    ensure_principal(conn, &t.principal, now)?;
    let secret = new_secret(&t.kind);
    conn.execute(
        "INSERT INTO tokens(principal_id, kind, label, hash, role_override, run_id, context_id,
          expires_at, created_at, created_by, node) VALUES(?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11)",
        params![
            t.principal,
            t.kind,
            t.label,
            hash(&secret),
            t.role_override,
            t.run_id,
            t.context_id,
            t.ttl.map(|s| now + s),
            now,
            by.token_id,
            t.node,
        ],
    )?;
    let id = conn.last_insert_rowid();
    let event = match t.kind.as_str() {
        LOGIN_LINK => "login_mint",
        PAIRING => "pair_mint",
        _ => "token_mint",
    };
    // Run tokens come and go with every run: the run's own events say so.
    if t.kind != RUN {
        record(
            conn,
            by,
            event,
            &format!("token:{id}"),
            &serde_json::json!({"principal": t.principal, "kind": t.kind, "label": t.label,
                "role": t.role_override, "ttl": t.ttl, "node": t.node}),
            None,
            now,
        )?;
    }
    Ok((get(conn, id)?.context("minted token")?, secret))
}

/// A live token a secret names ([`resolve`]).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Resolved {
    pub id: i64,
    pub principal: String,
    pub kind: String,
    pub role_override: Option<String>,
    pub run_id: Option<i64>,
    pub context_id: Option<String>,
    pub expires_at: Option<i64>,
    pub last_used_at: Option<i64>,
}

impl Resolved {
    pub fn ctx(&self) -> Ctx {
        Ctx {
            principal: self.principal.clone(),
            role_override: self.role_override.clone(),
            task: self
                .context_id
                .as_deref()
                .and_then(|c| c.strip_prefix("task:"))
                .and_then(|t| t.parse().ok()),
        }
    }
}

/// `t` with its last use as a running server knows it ([`crate::live`]).
fn with_live_use(conn: &Connection, mut t: Resolved) -> Resolved {
    if let Some(live) = crate::live::of(conn) {
        t.last_used_at = live.last_use(t.id, t.last_used_at);
    }
    t
}

/// A task run's context id.
pub fn task_context(task: i64) -> String {
    format!("task:{task}")
}

/// Whether a run token's run is still going: a task run (context
/// `task:<id>`) in `runs`, any other in `bot_runs`.
fn run_live(conn: &Connection, run: i64, context: Option<&str>) -> Result<bool> {
    let table = if context.is_some_and(|c| c.starts_with("task:")) {
        "runs"
    } else {
        "bot_runs"
    };
    Ok(conn
        .query_row(
            &format!("SELECT ended_at IS NULL FROM {table} WHERE id=?1"),
            [run],
            |r| r.get::<_, bool>(0),
        )
        .optional()?
        .unwrap_or(false))
}

/// The live token `secret` names: not revoked, not expired, and for a run
/// token its run not finished, for a [`SHELL`] token its opening key still
/// good (its session is the server's to know). Login links and pairing codes never
/// authenticate a request (they are redeemed, [`redeem_login`],
/// [`redeem_pairing`]).
pub fn resolve(conn: &Connection, secret: &str, now: i64) -> Result<Option<Resolved>> {
    if !looks_like_token(secret) {
        return Ok(None);
    }
    let found = conn
        .query_row(
            "SELECT id, principal_id, kind, role_override, run_id, context_id, expires_at,
              last_used_at FROM tokens WHERE hash=?1 AND revoked_at IS NULL
              AND (expires_at IS NULL OR expires_at > ?2)
              AND kind NOT IN ('login_link', 'pairing')",
            params![hash(secret), now],
            |r| {
                Ok(Resolved {
                    id: r.get(0)?,
                    principal: r.get(1)?,
                    kind: r.get(2)?,
                    role_override: r.get(3)?,
                    run_id: r.get(4)?,
                    context_id: r.get(5)?,
                    expires_at: r.get(6)?,
                    last_used_at: r.get(7)?,
                })
            },
        )
        .optional()?;
    let Some(t) = found.map(|t| with_live_use(conn, t)) else {
        return Ok(None);
    };
    if t.kind == RUN {
        let Some(run) = t.run_id else {
            return Ok(None);
        };
        if !run_live(conn, run, t.context_id.as_deref())? {
            return Ok(None);
        }
    }
    if t.kind == SHELL && !opener_live(conn, t.id, now)? {
        return Ok(None);
    }
    Ok(Some(t))
}

/// Whether the API key that opened [`SHELL`] token `id`'s session is live.
fn opener_live(conn: &Connection, id: i64, now: i64) -> Result<bool> {
    let by: Option<i64> =
        conn.query_row("SELECT created_by FROM tokens WHERE id=?1", [id], |r| {
            r.get(0)
        })?;
    Ok(match by {
        Some(key) => resolve_key(conn, key, now)?.is_some(),
        None => false,
    })
}

/// The live API key row `id` as [`resolve`] returns one: what a node's
/// signed token stands for (`node_identity::resolve`).
pub fn resolve_key(conn: &Connection, id: i64, now: i64) -> Result<Option<Resolved>> {
    Ok(conn
        .query_row(
            "SELECT id, principal_id, kind, role_override, run_id, context_id, expires_at,
              last_used_at FROM tokens WHERE id=?1 AND kind=?3 AND revoked_at IS NULL
              AND (expires_at IS NULL OR expires_at > ?2)",
            params![id, now, API_KEY],
            |r| {
                Ok(Resolved {
                    id: r.get(0)?,
                    principal: r.get(1)?,
                    kind: r.get(2)?,
                    role_override: r.get(3)?,
                    run_id: r.get(4)?,
                    context_id: r.get(5)?,
                    expires_at: r.get(6)?,
                    last_used_at: r.get(7)?,
                })
            },
        )
        .optional()?
        .map(|t| with_live_use(conn, t)))
}

/// Whether token `id` is live and of a kind that opens tunnel sessions: an
/// API key, or a [`SHELL`] token (never another `--owner` session).
pub fn opens_sessions(conn: &Connection, id: i64, now: i64) -> Result<bool> {
    if resolve_key(conn, id, now)?.is_some() {
        return Ok(true);
    }
    let shell: bool = conn.query_row(
        "SELECT EXISTS(SELECT 1 FROM tokens WHERE id=?1 AND kind=?3 AND revoked_at IS NULL
          AND expires_at > ?2)",
        params![id, now, SHELL],
        |r| r.get(0),
    )?;
    Ok(shell && opener_live(conn, id, now)?)
}

/// How stale `last_used_at` may get before a use records it again.
pub const TOUCH_SECS: i64 = 60;

/// Records a use of token `id` at `now`; a running server stores it with
/// its next flush ([`crate::live`]).
pub fn touch(conn: &Connection, id: i64, now: i64) -> Result<()> {
    if let Some(live) = crate::live::of(conn) {
        live.used(id, now);
        return Ok(());
    }
    conn.execute(
        "UPDATE tokens SET last_used_at=?2 WHERE id=?1",
        params![id, now],
    )?;
    Ok(())
}

/// Redeems a login link once: revokes it and mints a browser session for
/// the same principal and role (`session_ttl` seconds). Returns the session
/// and its secret, or `None` for a link that is unknown, used or expired.
pub fn redeem_login(
    conn: &Connection,
    secret: &str,
    session_ttl: i64,
    now: i64,
) -> Result<Option<(Token, String)>> {
    if !looks_like_token(secret) {
        return Ok(None);
    }
    let tx = conn.unchecked_transaction()?;
    let link: Option<(i64, String, Option<String>)> = tx
        .query_row(
            "SELECT id, principal_id, role_override FROM tokens WHERE hash=?1 AND kind='login_link'
              AND revoked_at IS NULL AND (expires_at IS NULL OR expires_at > ?2)",
            params![hash(secret), now],
            |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
        )
        .optional()?;
    let Some((id, principal, role)) = link else {
        return Ok(None);
    };
    tx.execute(
        "UPDATE tokens SET revoked_at=?2, last_used_at=?2 WHERE id=?1",
        params![id, now],
    )?;
    let by = By {
        token_id: Some(id),
        actor: principal.clone(),
    };
    let session = mint(
        &tx,
        &NewToken {
            principal,
            kind: SESSION.into(),
            label: Some(format!("login link {id}")),
            role_override: role,
            ttl: Some(session_ttl),
            ..Default::default()
        },
        &by,
        now,
    )?;
    tx.commit()?;
    Ok(Some(session))
}

/// A one-time code a desktop or phone app connects with (`POST
/// /api/tokens/pairing`), shown once.
#[derive(Clone, serde::Serialize)]
#[cfg_attr(feature = "ts", derive(ts_rs::TS))]
pub struct PairingCode {
    pub id: i64,
    pub code: String,
    pub expires_at: Option<String>,
    pub server: Option<String>,
    /// Opens the app connected; none without a server address.
    pub link: Option<String>,
}

/// Mints the owner's Desktop pairing code ([`PAIRING`], [`PAIRING_TTL`]):
/// stored hashed, redeemed once by [`redeem_pairing`]. Only the owner
/// pairs (the server checks the caller is the owner principal): the key it
/// becomes is the owner's, as `axe token create` mints it.
pub fn mint_pairing(conn: &Connection, by: &By, now: i64) -> Result<(Token, String)> {
    mint(
        conn,
        &NewToken {
            principal: OWNER.into(),
            kind: PAIRING.into(),
            label: Some("Desktop pairing code".into()),
            ttl: Some(PAIRING_TTL),
            ..Default::default()
        },
        by,
        now,
    )
}

/// Whether `secret` is a pairing code [`redeem_pairing`] would take.
pub fn pairing_open(conn: &Connection, secret: &str, now: i64) -> Result<bool> {
    if !looks_like_token(secret) {
        return Ok(false);
    }
    Ok(conn.query_row(
        "SELECT EXISTS(SELECT 1 FROM tokens WHERE hash=?1 AND kind='pairing'
          AND revoked_at IS NULL AND (expires_at IS NULL OR expires_at > ?2))",
        params![hash(secret), now],
        |r| r.get(0),
    )?)
}

/// Most `pair_refuse` rows kept in `iam_events`: the newest.
const PAIR_REFUSALS: i64 = 1000;

/// Audits a refused pairing code (`pair_refuse`). Anyone who reaches the
/// server can cause one, so only the newest [`PAIR_REFUSALS`] stay.
pub fn record_pair_refusal(conn: &Connection, now: i64) -> Result<()> {
    let by = By {
        token_id: None,
        actor: "pairing".into(),
    };
    let none = serde_json::json!({});
    record(conn, &by, "pair_refuse", "token:*", &none, None, now)?;
    conn.execute(
        "DELETE FROM iam_events WHERE kind='pair_refuse' AND id NOT IN
          (SELECT id FROM iam_events WHERE kind='pair_refuse' ORDER BY id DESC LIMIT ?1)",
        [PAIR_REFUSALS],
    )?;
    Ok(())
}

/// Redeems a pairing code once: revokes it and mints an API key for the
/// code's principal and role, labelled `label` (else "Axe Desktop"), with
/// no expiry, the same key `axe token create` gives. Both are audited
/// (`pair_redeem`, `token_mint`). `None` for a code that is unknown, used or
/// expired, with nothing to tell them apart.
pub fn redeem_pairing(
    conn: &Connection,
    secret: &str,
    label: Option<&str>,
    now: i64,
) -> Result<Option<(Token, String)>> {
    if !looks_like_token(secret) {
        return Ok(None);
    }
    let label = label
        .map(|l| {
            l.chars()
                .filter(|c| !c.is_control())
                .take(100)
                .collect::<String>()
        })
        .map(|l| l.trim().to_string())
        .filter(|l| !l.is_empty())
        .unwrap_or_else(|| "Axe Desktop".into());
    let tx = conn.unchecked_transaction()?;
    let code: Option<(i64, String, Option<String>)> = tx
        .query_row(
            "SELECT id, principal_id, role_override FROM tokens WHERE hash=?1 AND kind='pairing'
              AND revoked_at IS NULL AND (expires_at IS NULL OR expires_at > ?2)",
            params![hash(secret), now],
            |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
        )
        .optional()?;
    let Some((id, principal, role)) = code else {
        return Ok(None);
    };
    // Used up in the same write that mints the key: a second redeem finds
    // nothing.
    let used = tx.execute(
        "UPDATE tokens SET revoked_at=?2, last_used_at=?2 WHERE id=?1 AND revoked_at IS NULL",
        params![id, now],
    )?;
    if used != 1 {
        return Ok(None);
    }
    let by = By {
        token_id: Some(id),
        actor: principal.clone(),
    };
    let key = mint(
        &tx,
        &NewToken {
            principal: principal.clone(),
            kind: API_KEY.into(),
            label: Some(label),
            role_override: role,
            ..Default::default()
        },
        &by,
        now,
    )?;
    record(
        &tx,
        &by,
        "pair_redeem",
        &format!("token:{id}"),
        &serde_json::json!({"principal": principal, "key": key.0.id}),
        None,
        now,
    )?;
    tx.commit()?;
    Ok(Some(key))
}

/// Revokes token `id`. Revoking a revoked token changes nothing.
pub fn revoke(conn: &Connection, id: i64, by: &By, why: Option<&str>, now: i64) -> Result<Token> {
    let t = get(conn, id)?.with_context(|| format!("no token {id}"))?;
    if t.revoked_at.is_none() {
        conn.execute(
            "UPDATE tokens SET revoked_at=?2 WHERE id=?1 AND revoked_at IS NULL",
            params![id, now],
        )?;
        record(
            conn,
            by,
            "token_revoke",
            &format!("token:{id}"),
            &serde_json::json!({"principal": t.principal, "kind": t.kind}),
            why,
            now,
        )?;
    }
    get(conn, id)?.context("revoked token")
}

/// Revokes the live tokens of run `run` (a task run with `task`, else a bot
/// run): its run finished.
pub fn revoke_run(conn: &Connection, run: i64, task: bool, now: i64) -> Result<usize> {
    let pattern = if task { "task:%" } else { "" };
    Ok(conn.execute(
        "UPDATE tokens SET revoked_at=?2 WHERE kind='run' AND run_id=?1 AND revoked_at IS NULL
          AND (CASE WHEN ?3 = '' THEN context_id IS NULL OR context_id NOT LIKE 'task:%'
               ELSE context_id LIKE ?3 END)",
        params![run, now, pattern],
    )?)
}

/// Mints run `run`'s token: a task run's (`task`, principal [`AGENT`]) or a
/// bot run's (principal `bot:<name>`). An earlier token of the same run is
/// revoked first, so a node that asks again (a lost reply) leaves one.
pub fn mint_run(conn: &Connection, run: i64, task: Option<i64>, now: i64) -> Result<String> {
    let principal = match task {
        Some(t) => {
            let ok: bool = conn
                .query_row(
                    "SELECT ended_at IS NULL FROM runs WHERE id=?1 AND task_id=?2",
                    params![run, t],
                    |r| r.get(0),
                )
                .optional()?
                .unwrap_or(false);
            if !ok {
                bail!("task {t} has no live run {run}");
            }
            AGENT.to_string()
        }
        None => {
            let name: Option<String> = conn
                .query_row(
                    "SELECT b.name FROM bot_runs r JOIN bots b ON b.id=r.bot_id
                     WHERE r.id=?1 AND r.ended_at IS NULL",
                    [run],
                    |r| r.get(0),
                )
                .optional()?;
            format!(
                "bot:{}",
                name.with_context(|| format!("no live bot run {run}"))?
            )
        }
    };
    revoke_run(conn, run, task.is_some(), now)?;
    let (_, secret) = mint(
        conn,
        &NewToken {
            principal,
            kind: RUN.into(),
            run_id: Some(run),
            context_id: task.map(task_context),
            ttl: Some(RUN_TTL),
            ..Default::default()
        },
        &By::system(),
        now,
    )?;
    Ok(secret)
}

/// The context id of service `name`'s API token ([`mint_service`]).
pub fn service_context(name: &str) -> String {
    format!("service:{name}")
}

/// Mints service `name`'s API token: an API key of `principal` (its owner
/// bot), so it carries that bot's permissions and nothing more. Its earlier
/// token is revoked first ([`revoke_service`]). No expiry: it lives until
/// the service's next start, stop, removal, opt-out or owner change, until
/// its node (`node`, `node:<id>`, recorded as `tokens.node`) is removed,
/// reconciled or disallowed for the bot, or until its lease lapses (store doc
/// harvis/docs/decisions/axe-multi-node-affinity-dispatch.md, S3). The node
/// it records never makes it a node key ([`SERVICE_KEY`]).
pub fn mint_service(
    conn: &Connection,
    name: &str,
    principal: &str,
    node: Option<&str>,
    now: i64,
) -> Result<String> {
    if !principal.starts_with("bot:") {
        bail!("a service token acts as a bot, not {principal}");
    }
    revoke_service(conn, name, now)?;
    let (_, secret) = mint(
        conn,
        &NewToken {
            principal: principal.into(),
            kind: API_KEY.into(),
            label: Some(format!("service {name}")),
            context_id: Some(service_context(name)),
            node: node.map(String::from),
            ..Default::default()
        },
        &By::system(),
        now,
    )?;
    Ok(secret)
}

/// SQL: a token row is a service's API token (`context_id` `service:<name>`),
/// not a node key, even when it records the node it was minted on.
pub const SERVICE_KEY: &str = "(context_id IS NOT NULL AND context_id LIKE 'service:%')";

/// Revokes the live API tokens of every service minted on node `node`
/// (`node:<id>`); returns how many.
pub fn revoke_services_on(conn: &Connection, node: &str, now: i64) -> Result<usize> {
    Ok(conn.execute(
        &format!(
            "UPDATE tokens SET revoked_at=?2 WHERE kind='api_key' AND node=?1
              AND revoked_at IS NULL AND {SERVICE_KEY}"
        ),
        params![node, now],
    )?)
}

/// Revokes service `name`'s live API tokens; returns how many.
pub fn revoke_service(conn: &Connection, name: &str, now: i64) -> Result<usize> {
    Ok(conn.execute(
        "UPDATE tokens SET revoked_at=?2 WHERE kind='api_key' AND context_id=?1 AND revoked_at IS NULL",
        params![service_context(name), now],
    )?)
}

/// The label of the co-located node's key ([`bootstrap_node_key`]).
pub const NODE_KEY_LABEL: &str = "co-located node";

/// A fresh API key for the co-located node (`node:default`,
/// `roles/node.default`): the previous one is revoked, so each start leaves
/// one live key and never hands the node an owner or `ops` secret.
pub fn bootstrap_node_key(conn: &Connection, now: i64) -> Result<String> {
    let tx = conn.unchecked_transaction()?;
    tx.execute(
        "UPDATE tokens SET revoked_at=?2 WHERE principal_id=?1 AND kind='api_key' AND label=?3
          AND revoked_at IS NULL",
        params![NODE_DEFAULT, now, NODE_KEY_LABEL],
    )?;
    let (_, secret) = mint(
        &tx,
        &NewToken {
            principal: NODE_DEFAULT.into(),
            kind: API_KEY.into(),
            label: Some(NODE_KEY_LABEL.into()),
            ..Default::default()
        },
        &By::system(),
        now,
    )?;
    tx.commit()?;
    Ok(secret)
}

/// Tokens, newest first: the live ones, or with `all` every one but run
/// tokens' history (`kind` filters).
pub fn list(conn: &Connection, all: bool, kind: Option<&str>, now: i64) -> Result<Vec<Token>> {
    let mut stmt = conn.prepare(&format!(
        "SELECT {COLS} FROM tokens
         WHERE (?1 OR (revoked_at IS NULL AND (expires_at IS NULL OR expires_at > ?2)))
           AND (?3 IS NULL OR kind = ?3)
         ORDER BY id DESC LIMIT 500"
    ))?;
    let live = crate::live::of(conn);
    let rows = stmt.query_map(params![all, now, kind], |r| row(r, live.as_deref()))?;
    Ok(rows.collect::<rusqlite::Result<_>>()?)
}

/// The ops token: the file at `path`, made (0600, 32 random bytes) when
/// missing. The only secret outside the database.
pub fn ops_token(path: &std::path::Path) -> Result<String> {
    if let Some(t) = crate::config::read_token(path)? {
        return Ok(t);
    }
    if let Some(dir) = path.parent().filter(|d| !d.as_os_str().is_empty()) {
        std::fs::create_dir_all(dir).with_context(|| format!("create {}", dir.display()))?;
    }
    let mut raw = [0u8; 32];
    rand_core::RngCore::fill_bytes(&mut rand_core::OsRng, &mut raw);
    let secret = format!("axe_o_{}", B64.encode(raw));
    use std::io::Write as _;
    use std::os::unix::fs::OpenOptionsExt as _;
    let mut f = std::fs::OpenOptions::new()
        .write(true)
        .create_new(true)
        .mode(0o600)
        .open(path)
        .with_context(|| format!("create {}", path.display()))?;
    f.write_all(format!("{secret}\n").as_bytes())?;
    Ok(secret)
}

/// Whether two secrets are equal, in constant time over their bytes.
pub fn same_secret(a: &str, b: &str) -> bool {
    a.len() == b.len()
        && a.bytes()
            .zip(b.bytes())
            .fold(0u8, |acc, (x, y)| acc | (x ^ y))
            == 0
}

#[cfg(test)]
mod tests {
    use super::*;

    fn db() -> Connection {
        let dir = tempfile::tempdir().unwrap();
        let conn = crate::db::open(&dir.path().join("t.db")).unwrap();
        std::mem::forget(dir);
        conn
    }

    #[test]
    fn label_runtime_resources_and_delegation() {
        let conn = db();
        let owner = Ctx {
            principal: OWNER.into(),
            ..Ctx::default()
        };
        let admin = Ctx {
            principal: "bot:admin".into(),
            ..Ctx::default()
        };
        let bind = |caller, perm, resource| {
            grant(
                &conn,
                caller,
                &By::system(),
                "bot:admin",
                false,
                perm,
                resource,
                None,
                1,
            )
        };
        assert!(!check(&conn, &admin, "label.runtime", "label:docs").unwrap());
        bind(&owner, "iam.admin", "*").unwrap();
        for perm in ["label.runtime", "*"] {
            assert!(bind(&admin, perm, "*").is_err());
        }
        for scope in [
            "label:",
            "label:*",
            "label:bad name",
            "bot:worker",
            "global",
            "docs",
        ] {
            assert!(bind(&owner, "label.runtime", scope).is_err(), "{scope}");
        }
        assert!(bind(&owner, "bot.runtime", "label:docs").is_err());
        bind(&owner, "label.runtime", "label:docs").unwrap();
        assert!(check(&conn, &admin, "label.runtime", "label:docs").unwrap());
        assert!(!check(&conn, &admin, "label.runtime", "label:other").unwrap());
    }

    #[test]
    fn roles_name_known_perms_only() {
        for (role, perms) in ROLES {
            for p in *perms {
                assert!(*p == "*" || PERMS.contains(p), "{role}: unknown perm {p}");
            }
        }
        let ops = role_perms(ROLE_OPS).unwrap();
        assert_eq!(ops, ["meta.read", "login_link.create"]);
        assert_eq!(role_perms(ROLE_STATS).unwrap(), ["meta.read", "stats.read"]);
        for r in [ROLE_BOT, ROLE_NODE, ROLE_OPS, ROLE_STATS] {
            assert!(!role_perms(r).unwrap().contains(&"iam.admin"), "{r}");
            assert!(!role_perms(r).unwrap().contains(&"bot.runtime"), "{r}");
            assert!(!role_perms(r).unwrap().contains(&LABEL_RUNTIME), "{r}");
        }
        assert!(!BOT_PERMS.iter().any(|p| p.starts_with("dispatcher.")));
        // Security config is the human's (store doc
        // harvis/docs/decisions/axe-principal-isolation.md §3.5); a bot's
        // `rule.rw` is for its own rules only (the owned-work gate).
        for p in [
            "login_link.create",
            "node.manage",
            "backup",
            "runtime.manage",
            "admission.manage",
            "repo.rw",
            "setup.rw",
            "pin.rw",
            "owner.identity",
        ] {
            assert!(!BOT_PERMS.contains(&p), "bots hold {p}");
        }
    }

    #[test]
    fn seeded_owner_and_ops_have_their_roles() {
        let conn = db();
        let owner = Ctx {
            principal: OWNER.into(),
            role_override: None,
            task: None,
        };
        assert!(check(&conn, &owner, "iam.admin", "*").unwrap());
        let ops = Ctx {
            principal: OPS.into(),
            role_override: None,
            task: None,
        };
        assert!(check(&conn, &ops, "login_link.create", "*").unwrap());
        assert!(!check(&conn, &ops, "task.rw", "*").unwrap());
        let narrowed = Ctx {
            principal: OWNER.into(),
            role_override: Some(ROLE_OPS.into()),
            task: None,
        };
        assert!(!check(&conn, &narrowed, "iam.admin", "*").unwrap());
    }

    /// [`key_access`] lists exactly what [`check`] allows: each perm on
    /// `*`, and on a bot only where `*` does not already allow it.
    fn assert_matches_check(conn: &Connection, t: &Token, bots: &[&str]) -> KeyAccess {
        let a = key_access(conn, t).unwrap();
        let ctx = Ctx {
            principal: t.principal.clone(),
            role_override: t.role_override.clone(),
            task: None,
        };
        let has = |p: &str, r: &str| a.perms.iter().any(|k| k.perm == p && k.resource == r);
        for p in PERMS {
            let all = check(conn, &ctx, p, "*").unwrap();
            assert_eq!(has(p, "*"), all, "{} {p} on *", t.principal);
            for b in bots {
                let on = check(conn, &ctx, p, b).unwrap();
                assert_eq!(has(p, b), on && !all, "{} {p} on {b}", t.principal);
            }
        }
        a
    }

    fn token(conn: &Connection, principal: &str, role: Option<&str>) -> Token {
        mint(
            conn,
            &NewToken {
                principal: principal.into(),
                kind: API_KEY.into(),
                role_override: role.map(str::to_string),
                ..Default::default()
            },
            &By::system(),
            1_000,
        )
        .unwrap()
        .0
    }

    #[test]
    fn key_access_is_what_check_allows() {
        let conn = db();
        let now = 1_000;
        for p in ["bot:cos", "bot:ops2", "node:hlab"] {
            ensure_principal(&conn, p, now).unwrap();
        }
        let owner = Ctx {
            principal: OWNER.into(),
            ..Default::default()
        };
        grant(
            &conn,
            &owner,
            &By::system(),
            "bot:cos",
            false,
            "bot.reach",
            "bot:ops2",
            None,
            now,
        )
        .unwrap();
        let bots = ["bot:cos", "bot:ops2", "bot:other"];

        let a = assert_matches_check(&conn, &token(&conn, OWNER, None), &bots);
        assert_eq!((a.mode.as_str(), a.perms.len()), ("owner", PERMS.len()));
        assert!(a.removed.is_empty());

        let a = assert_matches_check(&conn, &token(&conn, "bot:cos", None), &bots);
        assert_eq!(a.mode, "principal");
        assert!(a
            .perms
            .iter()
            .any(|k| k.perm == "bot.reach" && k.resource == "bot:ops2"));
        assert!(!a.perms.iter().any(|k| k.perm == "iam.admin"));

        let a = assert_matches_check(&conn, &token(&conn, "node:hlab", None), &bots);
        assert_eq!(a.mode, "principal");
        assert!(a
            .perms
            .iter()
            .any(|k| k.perm == "dispatcher.claim" && k.resource == "*"));

        let mut session = token(&conn, OWNER, Some(ROLE_OPS));
        session.kind = SESSION.into();
        let a = assert_matches_check(&conn, &session, &bots);
        assert_eq!(a.mode, "narrowed");
        assert_eq!(a.role.as_deref(), Some(ROLE_OPS));
        let kept: Vec<&str> = a.perms.iter().map(|k| k.perm.as_str()).collect();
        assert_eq!(kept, ["meta.read", "login_link.create"]);
        // What the override removes: the rest of the owner's.
        assert_eq!(a.removed.len(), PERMS.len() - 2);
        assert!(a
            .removed
            .iter()
            .all(|k| k.resource == "*" && !kept.contains(&k.perm.as_str())));
        // A stats key: the owner narrowed to reads of stats and meta.
        let a = assert_matches_check(&conn, &token(&conn, OWNER, Some(ROLE_STATS)), &bots);
        assert_eq!(a.mode, "narrowed");
        let kept: Vec<&str> = a.perms.iter().map(|k| k.perm.as_str()).collect();
        assert_eq!(kept, ["meta.read", "stats.read"]);
        assert_eq!(a.removed.len(), PERMS.len() - 2);
        // Narrowing a bot's key keeps only what both allow.
        let a = assert_matches_check(&conn, &token(&conn, "bot:cos", Some(ROLE_OPS)), &bots);
        let kept: Vec<&str> = a.perms.iter().map(|k| k.perm.as_str()).collect();
        assert_eq!(kept, ["meta.read"]);
        assert!(a
            .removed
            .iter()
            .any(|k| k.perm == "bot.reach" && k.resource == "bot:ops2"));
    }

    #[test]
    fn a_login_link_redeems_once_into_a_session() {
        let conn = db();
        let now = 1_000_000;
        let (link, secret) = mint(
            &conn,
            &NewToken {
                principal: OWNER.into(),
                kind: LOGIN_LINK.into(),
                role_override: Some(ROLE_OPS.into()),
                ttl: Some(600),
                ..Default::default()
            },
            &By::system(),
            now,
        )
        .unwrap();
        assert_eq!(link.kind, LOGIN_LINK);
        assert!(
            resolve(&conn, &secret, now).unwrap().is_none(),
            "a link is not a bearer"
        );
        let (session, s) = redeem_login(&conn, &secret, 3600, now + 1)
            .unwrap()
            .unwrap();
        assert_eq!(session.role_override.as_deref(), Some(ROLE_OPS));
        assert!(
            redeem_login(&conn, &secret, 3600, now + 2)
                .unwrap()
                .is_none(),
            "once"
        );
        let r = resolve(&conn, &s, now + 2).unwrap().unwrap();
        assert_eq!(r.principal, OWNER);
        assert!(resolve(&conn, &s, now + 3602).unwrap().is_none(), "expired");
        let (_, late) = mint(
            &conn,
            &NewToken {
                principal: OWNER.into(),
                kind: LOGIN_LINK.into(),
                ttl: Some(60),
                ..Default::default()
            },
            &By::system(),
            now,
        )
        .unwrap();
        assert!(redeem_login(&conn, &late, 3600, now + 61)
            .unwrap()
            .is_none());
    }

    #[test]
    fn a_pairing_code_redeems_once_into_an_owner_key() {
        let conn = db();
        let now = 1_000_000;
        let by = By {
            token_id: None,
            actor: OWNER.into(),
        };
        let (code, secret) = mint_pairing(&conn, &by, now).unwrap();
        assert_eq!(code.kind, PAIRING);
        assert!(secret.starts_with("axe_p_") && looks_like_token(&secret));
        assert!(
            resolve(&conn, &secret, now).unwrap().is_none(),
            "a code is not a bearer"
        );
        assert!(
            redeem_login(&conn, &secret, 3600, now).unwrap().is_none(),
            "nor a login link"
        );
        let (key, k) = redeem_pairing(&conn, &secret, Some("Axe Desktop (mac)\n"), now + 1)
            .unwrap()
            .unwrap();
        assert_eq!(key.kind, API_KEY);
        assert_eq!(key.principal, OWNER);
        assert_eq!(key.role_override, None);
        assert_eq!(key.expires_at, None);
        assert_eq!(key.label.as_deref(), Some("Axe Desktop (mac)"));
        let r = resolve(&conn, &k, now + 2).unwrap().unwrap();
        assert_eq!(r.principal, OWNER);
        assert!(
            redeem_pairing(&conn, &secret, None, now + 2)
                .unwrap()
                .is_none(),
            "once"
        );
        let events: Vec<String> = conn
            .prepare("SELECT kind FROM iam_events ORDER BY id")
            .unwrap()
            .query_map([], |r| r.get(0))
            .unwrap()
            .collect::<rusqlite::Result<_>>()
            .unwrap();
        assert_eq!(events, ["pair_mint", "token_mint", "pair_redeem"]);
        // Expired: 10 minutes, then nothing.
        let (_, late) = mint_pairing(&conn, &by, now).unwrap();
        assert!(redeem_pairing(&conn, &late, None, now + PAIRING_TTL)
            .unwrap()
            .is_none());
        // Unknown, or a key of another kind.
        assert!(redeem_pairing(&conn, &k, None, now).unwrap().is_none());
        assert!(redeem_pairing(&conn, "nope", None, now).unwrap().is_none());
        // Refusals are audited, only the newest kept; other rows stay.
        let count = |refused: bool| -> i64 {
            conn.query_row(
                "SELECT count(*) FROM iam_events WHERE (kind='pair_refuse')=?1",
                [refused],
                |r| r.get(0),
            )
            .unwrap()
        };
        let others = count(false);
        for i in 0..PAIR_REFUSALS + 5 {
            record_pair_refusal(&conn, now + i).unwrap();
        }
        assert_eq!((count(true), count(false)), (PAIR_REFUSALS, others));
    }

    #[test]
    fn revoked_tokens_stop_resolving() {
        let conn = db();
        let (t, s) = mint(
            &conn,
            &NewToken {
                principal: OWNER.into(),
                kind: API_KEY.into(),
                label: Some("laptop".into()),
                ..Default::default()
            },
            &By::system(),
            10,
        )
        .unwrap();
        assert!(resolve(&conn, &s, 11).unwrap().is_some());
        revoke(&conn, t.id, &By::system(), Some("lost"), 12).unwrap();
        assert!(resolve(&conn, &s, 13).unwrap().is_none());
        assert!(list(&conn, false, None, 13).unwrap().is_empty());
        assert_eq!(list(&conn, true, None, 13).unwrap().len(), 1);
        let kinds: Vec<String> = conn
            .prepare("SELECT kind FROM iam_events ORDER BY id")
            .unwrap()
            .query_map([], |r| r.get(0))
            .unwrap()
            .collect::<rusqlite::Result<_>>()
            .unwrap();
        assert_eq!(kinds, ["token_mint", "token_revoke"]);
    }

    #[test]
    fn the_node_key_is_one_live_key() {
        let conn = db();
        let a = bootstrap_node_key(&conn, 1).unwrap();
        let b = bootstrap_node_key(&conn, 2).unwrap();
        assert!(resolve(&conn, &a, 3).unwrap().is_none());
        let r = resolve(&conn, &b, 3).unwrap().unwrap();
        assert_eq!(r.principal, NODE_DEFAULT);
        let ctx = r.ctx();
        assert!(check(&conn, &ctx, "dispatcher.claim", "*").unwrap());
        assert!(!check(&conn, &ctx, "iam.admin", "*").unwrap());
    }

    #[test]
    fn bindings_name_bots_task_runs_nodes_ops_or_the_group() {
        let conn = db();
        let owner = Ctx {
            principal: OWNER.into(),
            ..Ctx::default()
        };
        let by = By::system();
        for p in ["bot:a", AGENT, "node:x", OPS, LOCAL_BOTS] {
            assert!(grant(&conn, &owner, &by, p, false, "bot.reach", "bot:b", None, 1).unwrap());
        }
        // An orchestrator's ops gets `node.manage` alone, not `iam.admin`.
        let ops = Ctx {
            principal: OPS.into(),
            ..Ctx::default()
        };
        assert!(!check(&conn, &ops, "node.manage", "*").unwrap());
        assert!(grant(&conn, &owner, &by, OPS, false, "node.manage", "*", None, 1).unwrap());
        assert!(check(&conn, &ops, "node.manage", "*").unwrap());
        assert!(check(&conn, &ops, "login_link.create", "*").unwrap());
        assert!(!check(&conn, &ops, "iam.admin", "*").unwrap());
        assert!(!check(&conn, &ops, "backup", "*").unwrap());
        for p in [OWNER, "human", "bot:", "bot:a b", "group:other"] {
            assert!(
                grant(&conn, &owner, &by, p, false, "bot.reach", "bot:b", None, 1).is_err(),
                "{p}"
            );
        }
        ensure_principal(&conn, "bot:c", 1).unwrap();
        let bot = Ctx {
            principal: "bot:c".into(),
            ..Ctx::default()
        };
        assert!(check(&conn, &bot, "bot.reach", "bot:b").unwrap(), "group");
        assert!(
            !check(&conn, &bot, "bot.self", "bot:b").unwrap(),
            "reach is not control"
        );
        assert!(check(&conn, &bot, "bot.self", "bot:c").unwrap(), "its own");
        let reach: Vec<String> = reach_of(&conn, "b")
            .unwrap()
            .into_iter()
            .map(|b| b.principal)
            .collect();
        assert_eq!(reach, [OWNER, "bot:a", AGENT, "node:x", OPS, LOCAL_BOTS]);
    }

    #[test]
    fn the_ops_file_is_made_once_and_private() {
        use std::os::unix::fs::PermissionsExt as _;
        let dir = tempfile::tempdir().unwrap();
        let p = dir.path().join("ops.token");
        let a = ops_token(&p).unwrap();
        assert_eq!(ops_token(&p).unwrap(), a);
        let mode = std::fs::metadata(&p).unwrap().permissions().mode() & 0o777;
        assert_eq!(mode, 0o600);
    }
}
