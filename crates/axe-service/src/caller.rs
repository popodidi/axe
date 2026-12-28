//! Who calls an operation, and what its change is.
use axe_core::db::Actor;
use axe_core::iam;
use axe_core::telemetry::names::CallerKind;

/// What a write changes: shared content any bot may write, owned work that
/// only its owner (or the human) changes, or security config.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Class {
    Collaboration,
    Work,
    Security,
}

/// The owned item a [`Class::Work`] operation changes.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Work {
    /// A selection rule by id (`rules.owner`: a bot's, or the human's); an
    /// id that does not parse is the handler's 400.
    Rule(String),
    /// A new selection rule (the body's `rule`, when it parses): a bot adds
    /// one only for its own work (`rule::check_bot_rule`).
    NewRule(Option<axe_core::rule::NewRule>),
    /// A task by id (an id that does not parse, or no such task: the
    /// handler's 400 or 404).
    Task(String),
    /// A new task: its body's `owner`.
    NewTask,
    /// A goal by name; linked bots record progress on it and a bot joins
    /// or leaves it itself.
    Goal(String),
    /// A new goal: its body's `goal.owner`.
    NewGoal,
    /// A routine by id.
    Routine(String),
    /// A new routine: its body's `template.owner`.
    NewRoutine,
    /// A service by name.
    Service(String),
    /// A tunnel by id.
    Tunnel(String),
    /// A new tunnel: its body's `owner`.
    NewTunnel,
    /// A bot's own configuration, notes, board, schedules, subscriptions
    /// and wakes: its `bot:<name>` or `wake:<id>` resource check
    /// (`bot.self` -> `bot.control`, or `bot.runtime` for a runtime-only
    /// PATCH on another bot) is its owner check.
    Bot,
    /// A principal's subscriptions, notifications and delivery sinks: the
    /// body's `principal` (none: the caller's own).
    Principal,
}

/// Who calls, as the adapter resolved its credential.
#[derive(Clone)]
pub struct Caller {
    /// Whose permissions the call is checked against; `None`: not checked
    /// (an open server, the owner's own session or a credential an open
    /// server only attributes).
    pub checked: Option<iam::Ctx>,
    /// A bot or task run credential's context: its new work is its own
    /// ([`Caller::acts_as`]) and, when [`Caller::checked`], the owned-work
    /// gate applies to it.
    pub bot: Option<iam::Ctx>,
    /// The caller's IAM context for IAM writes and audit records (the
    /// credential's principal, or `owner` on an open server / owner session).
    pub iam_ctx: iam::Ctx,
    /// The credential, for audit records.
    pub by: iam::By,
    /// The actor a write records when its body names `given` (the
    /// credential's principal for a `tokens` credential).
    pub actor_of: fn(Option<String>) -> String,
    /// A node's own credential: it runs work and never approves it.
    pub node: bool,
    /// Whether the caller acts as the owner (an owner API key, a portal
    /// session, or an open server): may remove any doc comment or reply and
    /// mint Desktop pairing codes.
    pub owner: bool,
    /// A browser portal session (cookie, no bearer token): doc comments
    /// record `owner` as their author and portal writes record `owner`.
    pub portal_session: bool,
    /// The caller's own token id, if authenticated by a stored token or
    /// session (`token.list` marks `"current"`).
    pub token_id: Option<i64>,
    /// The caller's token kind (`iam::RUN`, `iam::API_KEY`, etc.), when
    /// authenticated by an enforced bearer token.
    pub token_kind: Option<String>,
    /// The caller's run id (`Token::run_id`), when authenticated by a run token.
    pub run_id: Option<i64>,
    /// The caller's context id (`Token::context_id`), when authenticated by a
    /// run token.
    pub context_id: Option<String>,
    /// Whether the server is open (`--no-auth`): chat and wake callers may
    /// self-declare their actor.
    pub open: bool,
    /// Whether the caller is the boot ops token (`ops` principal).
    pub ops: bool,
}

impl Caller {
    /// What kind of caller it is, for the local activity log.
    pub fn kind(&self) -> CallerKind {
        if self.node {
            CallerKind::Node
        } else if self.ops {
            CallerKind::Ops
        } else if self.run_id.is_some() {
            CallerKind::Run
        } else if self.bot.is_some() {
            CallerKind::Bot
        } else if self.owner {
            CallerKind::Owner
        } else {
            CallerKind::Other
        }
    }

    /// A caller no check applies to (tests, an open server).
    pub fn unchecked() -> Caller {
        Caller {
            checked: None,
            bot: None,
            iam_ctx: iam::Ctx {
                principal: iam::OWNER.into(),
                ..iam::Ctx::default()
            },
            by: iam::By {
                token_id: None,
                actor: iam::OWNER.into(),
            },
            actor_of: |given| {
                given
                    .filter(|a| !a.is_empty())
                    .unwrap_or_else(|| "human".into())
            },
            node: false,
            owner: true,
            portal_session: false,
            token_id: None,
            token_kind: None,
            run_id: None,
            context_id: None,
            open: true,
            ops: false,
        }
    }

    /// Whether the caller is an `axe shell --owner` session ([`iam::SHELL`]).
    pub fn owner_shell(&self) -> bool {
        self.token_kind.as_deref() == Some(iam::SHELL)
    }

    /// The writer a body's `actor` and `session` name, under this caller. An
    /// `axe shell --owner` session always writes as itself.
    pub fn actor(&self, actor: Option<String>, session: Option<String>) -> Actor {
        let session = match self.owner_shell() {
            true => self.context_id.clone(),
            false => session,
        };
        Actor {
            name: (self.actor_of)(actor),
            session: session.filter(|s| !s.is_empty()),
        }
    }

    /// The writer for a portal-writable op: `owner` from a browser session,
    /// else [`Caller::actor`].
    pub fn writer(&self, actor: Option<String>, session: Option<String>) -> Actor {
        if self.portal_session {
            Actor::new("owner")
        } else {
            self.actor(actor, session)
        }
    }

    /// The chat principal of the caller: a token's own principal (a task run
    /// acts as its task's owner bot); `owner` for a session; on an open server
    /// the body's `actor` or query's `as`.
    pub fn chat_principal(
        &self,
        conn: &axe_core::Connection,
        actor: Option<&str>,
        as_query: Option<&str>,
    ) -> Result<String, crate::ServiceError> {
        let given = actor
            .map(str::to_string)
            .or_else(|| as_query.map(str::to_string));
        if self.ops {
            return Err(crate::ServiceError::forbidden(
                "the ops token may not use axe_chat",
            ));
        }
        if self.open {
            return Ok(axe_core::messaging::principal_of(&(self.actor_of)(given)));
        }
        if self.portal_session {
            return Ok(iam::OWNER.into());
        }
        let p = &self.iam_ctx.principal;
        if p == iam::OWNER || p.starts_with("bot:") {
            return Ok(axe_core::messaging::principal_of(p));
        }
        if p == iam::AGENT {
            if let Some(bot) = iam::acts_as(conn, &self.iam_ctx)? {
                return Ok(bot);
            }
        }
        Err(crate::ServiceError::forbidden(format!(
            "{p} may not use axe_chat (owner and bots only)"
        )))
    }

    /// The hop chain of a chat post by this caller.
    pub fn chat_chain(&self) -> axe_core::messaging::Chain {
        if self.open || self.portal_session || self.ops {
            return axe_core::messaging::Chain::Latest;
        }
        match self.run_id {
            Some(run)
                if !self
                    .context_id
                    .as_deref()
                    .is_some_and(|c| c.starts_with("task:")) =>
            {
                axe_core::messaging::Chain::Run(run)
            }
            _ => axe_core::messaging::Chain::Fresh,
        }
    }

    /// Whether this caller may read bot runs (`GET /api/bot-runs/{id}`).
    pub fn reads_bot_runs(&self, conn: &axe_core::Connection) -> anyhow::Result<bool> {
        match &self.checked {
            Some(ctx) => iam::check(conn, ctx, crate::bot_ops::RUN_SHOW.perm, "*"),
            None => Ok(true),
        }
    }

    /// Whether this caller may take bot `bot`'s inbox (`inbox --take`).
    pub fn take_ok(&self, bot: &str, run: Option<i64>) -> Result<(), crate::ServiceError> {
        let Some(ctx) = &self.checked else {
            return Ok(());
        };
        if self.ops || self.portal_session {
            return Ok(());
        }
        let own = ctx.principal.strip_prefix("bot:") == Some(bot);
        if !own || self.token_kind.as_deref() != Some(iam::RUN) {
            return Err(crate::ServiceError::forbidden(format!(
                "{} may not take bot {bot}'s inbox: only {bot}'s own run token takes it",
                ctx.principal
            )));
        }
        match run {
            Some(r) if self.run_id != Some(r) => Err(crate::ServiceError::forbidden(format!(
                "this run token is run {}'s, not run {r}'s",
                self.run_id.unwrap_or_default()
            ))),
            _ => Ok(()),
        }
    }

    /// The bot a bot or task run credential acts for (`iam::acts_as`): the
    /// owner its new work gets. `None` for any other caller.
    pub fn acts_as(&self, conn: &axe_core::Connection) -> anyhow::Result<Option<String>> {
        match &self.bot {
            Some(ctx) => iam::acts_as(conn, ctx),
            None => Ok(None),
        }
    }

    /// Whether the owned-work gate applies: a bot or task run credential
    /// on a server that checks credentials.
    pub fn owned_work_gated(&self) -> bool {
        self.checked.is_some() && self.bot.is_some()
    }
}
