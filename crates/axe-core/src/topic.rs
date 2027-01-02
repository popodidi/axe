//! What a committed change touched, so a waiter wakes only for its own
//! changes (store doc harvis/docs/decisions/axe-server-cpu-scaling.md,
//! option A). Every Telegram board loop used to rerun its board pass on
//! every change (task 3138); now each waits on its bot's [`Topic`]s.
//!
//! The set is the per-topic fan-out the tokio plan reuses
//! (harvis/docs/decisions/axe-tokio-server.md section 2.4): a write names
//! its [`Topics`] once, and [`Notifier`] (threads, `Condvar`) or a later
//! async hub delivers it. A write that names none touches everything
//! ([`Topics::all`]), so an unclassified write costs a wasted wake, never a
//! stale board; a missed topic is bounded by the waiter's own resync.
use std::collections::{BTreeMap, HashMap};
use std::sync::{Condvar, Mutex};
use std::time::Duration;

/// One part of the stored state a waiter may care about.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub enum Topic {
    /// Bot row `id`'s messages, board items and views, wakes, events, runs
    /// and settings.
    Bot(i64),
    /// What the bot list shows: create, rename, edit, archive, unarchive,
    /// pause, resume, remove, and a run's start and end.
    Bots,
    /// Tasks: state, escalation, approval, labels, notes, runs.
    Tasks,
    /// Goals: edits, membership and goal events.
    Goals,
    /// Run activity lines (`activity`, `bot_activity` node operations): no
    /// board shows them.
    Activity,
    /// The node's runtimes as its admission reports list them.
    Runtimes,
    /// What the node list shows: connection, admission, versions, live runs,
    /// drain and STT. A report that changes none of it is silent.
    Node,
    /// CPU, memory and other host samples (the node charts).
    NodeSamples,
    /// Store documents and comments.
    Docs,
    /// Stored blobs.
    Blobs,
    /// Sealed forms: create, submit, expire, deliver.
    Forms,
    /// Long-running bot services.
    Services,
    /// Tunnels: open, close, expire, traffic.
    Tunnels,
    /// Chat messages, threads and read cursors (also pushed on the chat WS).
    Chats,
    /// The owner's pins.
    Pins,
    /// The owner's Inbox: the notification log, and what its things are now.
    Inbox,
}

impl std::fmt::Display for Topic {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Topic::Bot(id) => write!(f, "bot:{id}"),
            Topic::Bots => f.write_str("bots"),
            Topic::Tasks => f.write_str("tasks"),
            Topic::Goals => f.write_str("goals"),
            Topic::Activity => f.write_str("activity"),
            Topic::Runtimes => f.write_str("runtimes"),
            Topic::Node => f.write_str("node"),
            Topic::NodeSamples => f.write_str("node_samples"),
            Topic::Docs => f.write_str("docs"),
            Topic::Blobs => f.write_str("blobs"),
            Topic::Forms => f.write_str("forms"),
            Topic::Services => f.write_str("services"),
            Topic::Tunnels => f.write_str("tunnels"),
            Topic::Chats => f.write_str("chats"),
            Topic::Pins => f.write_str("pins"),
            Topic::Inbox => f.write_str("inbox"),
        }
    }
}

/// The topics of one change, or every topic.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct Topics {
    all: bool,
    set: Vec<Topic>,
}

impl Topics {
    /// Every topic: a write that names none.
    pub fn all() -> Topics {
        Topics {
            all: true,
            set: Vec::new(),
        }
    }
    pub fn of(topics: impl IntoIterator<Item = Topic>) -> Topics {
        let mut t = Topics::default();
        for topic in topics {
            t.add(topic);
        }
        t
    }
    /// Bot row `id`'s topic.
    pub fn bot(id: i64) -> Topics {
        Topics::of([Topic::Bot(id)])
    }
    /// Bot `id`'s topic, or every topic when the id could not be found.
    pub fn bot_or_all<E>(id: Result<i64, E>) -> Topics {
        id.map_or_else(|_| Topics::all(), Topics::bot)
    }
    /// Bot `id`'s topic plus the list-level [`Topic::Bots`], or every topic
    /// when the id could not be found.
    pub fn bot_and_list<E>(id: Result<i64, E>) -> Topics {
        id.map_or_else(
            |_| Topics::all(),
            |id| Topics::of([Topic::Bot(id), Topic::Bots]),
        )
    }
    pub fn add(&mut self, t: Topic) {
        if !self.set.contains(&t) {
            self.set.push(t);
        }
    }
    pub fn with(mut self, t: Topic) -> Topics {
        self.add(t);
        self
    }
    pub fn iter(&self) -> impl Iterator<Item = &Topic> {
        self.set.iter()
    }
    /// No topic named: on the wire, every one ([`Topics::wire_names`]).
    pub fn is_empty(&self) -> bool {
        !self.all && self.set.is_empty()
    }
    /// Wire representation for change feeds: `["*"]` for [`Topics::all`]
    /// (or an empty set), else sorted unique display names.
    pub fn wire_names(&self) -> Vec<String> {
        if self.all || self.set.is_empty() {
            return vec!["*".to_string()];
        }
        let mut names: Vec<String> = self.set.iter().map(Topic::to_string).collect();
        names.sort();
        names.dedup();
        names
    }
    /// These topics for a client that does not know [`Topic::NodeSamples`]:
    /// it reads as [`Topic::Node`].
    pub fn samples_as_node(self) -> Topics {
        let mut t = Topics {
            all: self.all,
            set: Vec::new(),
        };
        for topic in self.set {
            t.add(match topic {
                Topic::NodeSamples => Topic::Node,
                other => other,
            });
        }
        t
    }
    /// Whether a change on `self` concerns a waiter on `other`.
    pub fn touches(&self, other: &Topics) -> bool {
        self.all || other.all || self.set.iter().any(|t| other.set.contains(t))
    }
}

impl std::fmt::Display for Topics {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        if self.all {
            return f.write_str("*");
        }
        let names: Vec<String> = self.set.iter().map(Topic::to_string).collect();
        f.write_str(&names.join(","))
    }
}

/// Change counters: one bumped by every change, and per topic the counter
/// value of its last change.
#[derive(Default, Debug)]
pub struct Seqs {
    seq: u64,
    /// The last change that named no topics ([`Topics::all`]).
    all_at: u64,
    at: HashMap<Topic, u64>,
}

impl Seqs {
    pub fn seq(&self) -> u64 {
        self.seq
    }
    /// Records a change on `topics`; returns the new counter.
    pub fn bump(&mut self, topics: &Topics) -> u64 {
        self.seq += 1;
        if topics.all {
            self.all_at = self.seq;
        }
        for t in &topics.set {
            self.at.insert(*t, self.seq);
        }
        self.seq
    }
    /// Whether a change after counter `seen` concerns a waiter on `topics`.
    pub fn changed_since(&self, seen: u64, topics: &Topics) -> bool {
        if topics.all {
            return self.seq > seen;
        }
        self.all_at > seen
            || topics
                .set
                .iter()
                .any(|t| self.at.get(t).is_some_and(|at| *at > seen))
    }
    /// Every topic that changed strictly after counter `seen`, or
    /// [`Topics::all`] if an unclassified change occurred after `seen`.
    pub fn topics_since(&self, seen: u64) -> Topics {
        if self.all_at > seen {
            return Topics::all();
        }
        let mut t = Topics::default();
        for (topic, &at) in &self.at {
            if at > seen {
                t.add(*topic);
            }
        }
        t
    }
    /// Current counter and the last change counter of every topic that has
    /// changed so far (plus `"*"` when an unclassified write occurred).
    /// When `node_samples` is false, [`Topic::NodeSamples`] folds into `"node"`.
    pub fn snapshot(&self, node_samples: bool) -> (u64, BTreeMap<String, u64>) {
        let mut out = BTreeMap::new();
        if self.all_at > 0 {
            out.insert("*".to_string(), self.all_at);
        }
        for (topic, &at) in &self.at {
            let key = if !node_samples && *topic == Topic::NodeSamples {
                "node".to_string()
            } else {
                topic.to_string()
            };
            let entry = out.entry(key).or_insert(0);
            if at > *entry {
                *entry = at;
            }
        }
        (self.seq, out)
    }
}

/// [`Seqs`] behind a lock, with waiters on a `Condvar`: the server's change
/// signal. SSE streams wait on any change; each Telegram board loop on its
/// bot's topics.
#[derive(Default)]
pub struct Notifier {
    seqs: Mutex<Seqs>,
    cv: Condvar,
}

impl Notifier {
    pub fn current(&self) -> u64 {
        self.lock().seq
    }
    /// Current counter and per-topic last change counters ([`Seqs::snapshot`]).
    pub fn snapshot(&self, node_samples: bool) -> (u64, BTreeMap<String, u64>) {
        self.lock().snapshot(node_samples)
    }
    /// Records a committed change on `topics` and wakes the waiters;
    /// returns the new counter.
    pub fn bump(&self, topics: &Topics) -> u64 {
        let seq = self.lock().bump(topics);
        self.cv.notify_all();
        seq
    }
    /// Every topic that changed strictly after counter `seen`, or
    /// [`Topics::all`] if an unclassified change occurred after `seen`.
    pub fn topics_since(&self, seen: u64) -> Topics {
        self.lock().topics_since(seen)
    }
    /// Waits until a change on `topics` comes after counter `seen`, or
    /// `timeout` elapses; returns the counter.
    pub fn wait(&self, seen: u64, topics: &Topics, timeout: Duration) -> u64 {
        let guard = self.lock();
        let (guard, _) = self
            .cv
            .wait_timeout_while(guard, timeout, |s| !s.changed_since(seen, topics))
            .unwrap_or_else(|e| e.into_inner());
        guard.seq
    }
    fn lock(&self) -> std::sync::MutexGuard<'_, Seqs> {
        self.seqs.lock().unwrap_or_else(|e| e.into_inner())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::Arc;
    use std::time::Instant;

    fn board(bot: i64) -> Topics {
        Topics::of([Topic::Bot(bot), Topic::Tasks, Topic::Goals, Topic::Runtimes])
    }

    #[test]
    fn a_waiter_sees_only_changes_on_its_topics() {
        let mut s = Seqs::default();
        let seen = s.seq();
        s.bump(&Topics::of([Topic::Activity]));
        s.bump(&Topics::bot(2));
        s.bump(&Topics::of([Topic::Node]));
        assert!(!s.changed_since(seen, &board(1)));
        assert!(s.changed_since(seen, &board(2)));
        // An SSE client waits on everything.
        assert!(s.changed_since(seen, &Topics::all()));
        let seen = s.seq();
        s.bump(&Topics::of([Topic::Tasks]));
        assert!(s.changed_since(seen, &board(1)));
        // A write that names no topics wakes every waiter.
        let seen = s.seq();
        s.bump(&Topics::all());
        assert!(s.changed_since(seen, &board(1)));
        assert!(!s.changed_since(s.seq(), &board(1)));
    }

    #[test]
    fn touches_and_display() {
        assert!(Topics::bot(1).touches(&board(1)));
        assert!(!Topics::bot(2).touches(&board(1)));
        assert!(Topics::all().touches(&board(1)));
        assert_eq!(board(3).to_string(), "bot:3,tasks,goals,runtimes");
        assert_eq!(Topics::all().to_string(), "*");
        assert_eq!(Topics::bot_or_all::<()>(Err(())), Topics::all());
        assert_eq!(Topics::of([Topic::Tasks, Topic::Tasks]).iter().count(), 1);
    }

    #[test]
    fn notifier_wakes_a_waiter_on_its_topic_and_times_out_otherwise() {
        let n = Arc::new(Notifier::default());
        let seen = n.current();
        let waiter = {
            let n = Arc::clone(&n);
            std::thread::spawn(move || {
                let t = Instant::now();
                n.wait(seen, &board(1), Duration::from_secs(10));
                t.elapsed()
            })
        };
        std::thread::sleep(Duration::from_millis(100));
        n.bump(&Topics::of([Topic::Activity]));
        n.bump(&Topics::bot(2));
        std::thread::sleep(Duration::from_millis(100));
        assert!(!waiter.is_finished());
        n.bump(&Topics::bot(1));
        assert!(waiter.join().unwrap() < Duration::from_secs(5));
        // No change on its topics: back at the timeout.
        let t = Instant::now();
        let seq = n.current();
        n.bump(&Topics::of([Topic::Activity]));
        n.wait(seq, &board(1), Duration::from_millis(200));
        assert!(t.elapsed() >= Duration::from_millis(200));
    }

    #[test]
    fn topics_since_coalesces_writes_and_handles_all() {
        let mut s = Seqs::default();
        let s0 = s.seq();
        s.bump(&Topics::of([Topic::Bots, Topic::Bot(7)]));
        let s1 = s.seq();
        assert_eq!(s.topics_since(s0).wire_names(), vec!["bot:7", "bots"]);
        s.bump(&Topics::of([Topic::Docs]));
        s.bump(&Topics::of([Topic::Forms, Topic::Tunnels]));
        let s3 = s.seq();
        // Skipping from s0 to s3 preserves every intermediate topic deterministically.
        assert_eq!(
            s.topics_since(s0).wire_names(),
            vec!["bot:7", "bots", "docs", "forms", "tunnels"]
        );
        assert_eq!(
            s.topics_since(s1).wire_names(),
            vec!["docs", "forms", "tunnels"]
        );
        // An unclassified write turns topics_since into ["*"].
        s.bump(&Topics::all());
        assert_eq!(s.topics_since(s3).wire_names(), vec!["*"]);
        assert_eq!(s.topics_since(s0).wire_names(), vec!["*"]);
        // New list topics display as expected.
        assert_eq!(
            Topics::of([
                Topic::Bots,
                Topic::Docs,
                Topic::Blobs,
                Topic::Forms,
                Topic::Services,
                Topic::Tunnels,
                Topic::Chats,
            ])
            .wire_names(),
            vec!["blobs", "bots", "chats", "docs", "forms", "services", "tunnels"]
        );
    }

    #[test]
    fn snapshot_returns_per_topic_seqs_and_folds_node_samples() {
        let mut s = Seqs::default();
        assert_eq!(s.snapshot(true), (0, BTreeMap::new()));
        let s1 = s.bump(&Topics::of([Topic::Tasks]));
        let s2 = s.bump(&Topics::of([Topic::NodeSamples]));
        let s3 = s.bump(&Topics::of([Topic::Bot(4), Topic::Bots]));
        let (seq, with_samples) = s.snapshot(true);
        assert_eq!(seq, s3);
        assert_eq!(with_samples.get("tasks"), Some(&s1));
        assert_eq!(with_samples.get("node_samples"), Some(&s2));
        assert_eq!(with_samples.get("node"), None);
        assert_eq!(with_samples.get("bot:4"), Some(&s3));
        assert_eq!(with_samples.get("bots"), Some(&s3));
        let (_, folded) = s.snapshot(false);
        assert_eq!(folded.get("node_samples"), None);
        assert_eq!(folded.get("node"), Some(&s2));
        let s4 = s.bump(&Topics::all());
        let (seq, after_all) = s.snapshot(true);
        assert_eq!(seq, s4);
        assert_eq!(after_all.get("*"), Some(&s4));
    }
}
