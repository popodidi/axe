//! Who calls an operation, and what its change is.
use axe_core::db::Actor;
use axe_core::iam;

/// What a write changes: shared content any bot may write, owned work that
/// only its owner (or the human) changes, or security config.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Class {
    Collaboration,
    Work,
    Security,
}

/// The owned item a [`Class::Work`] operation changes. Only the nouns the
/// service layer serves; the server's `access::Work` holds the rest.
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
    /// A service by name, or under a bot's legacy route.
    Service { bot: Option<String>, name: String },
    /// A tunnel by id.
    Tunnel(String),
    /// A new tunnel: its body's `owner`.
    NewTunnel,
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
    /// The credential, for audit records.
    pub by: iam::By,
    /// The actor a write records when its body names `given` (the
    /// credential's principal for a `tokens` credential).
    pub actor_of: fn(Option<String>) -> String,
    /// A node's own credential: it runs work and never approves it.
    pub node: bool,
    /// Whether the caller acts as the owner (an owner API key, a portal
    /// session, or an open server): may remove any doc comment or reply.
    pub owner: bool,
    /// A browser portal session (cookie, no bearer token): doc comments
    /// record `owner` as their author.
    pub portal_session: bool,
}

impl Caller {
    /// A caller no check applies to (tests, an open server).
    pub fn unchecked() -> Caller {
        Caller {
            checked: None,
            bot: None,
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
        }
    }

    /// The writer a body's `actor` and `session` name, under this caller.
    pub fn actor(&self, actor: Option<String>, session: Option<String>) -> Actor {
        Actor {
            name: (self.actor_of)(actor),
            session: session.filter(|s| !s.is_empty()),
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
