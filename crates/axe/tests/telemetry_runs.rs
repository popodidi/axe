//! Agent runs in the activity log (`axe-core` `telemetry/agent_run.rs`): what
//! is counted of a run and its answers, over a real database and the node's
//! own operations.
mod common;

use axe::bot::{self, NewBot};
use axe::db::{self, Actor, NewTask};
use axe::messaging::{self as chat, NewChat, Post};
use axe::remote;
use axe_core::telemetry::agent_run::{read, Kind, Seen};
use rusqlite::Connection;
use serde_json::{json, Value};

/// A bot, its chat with the owner, and a node.
struct Rig {
    _dir: tempfile::TempDir,
    c: Connection,
    generation: String,
    ops: u32,
    chat: i64,
    /// Milliseconds: what is claimed and sent goes by it.
    now: i64,
}

impl Rig {
    fn new() -> Rig {
        let dir = tempfile::tempdir().unwrap();
        let mut c = db::open(&dir.path().join("t.db")).unwrap();
        let now = remote::epoch_ms();
        let b = NewBot {
            name: "b".into(),
            agent: Some("fake".into()),
            identity: "I".into(),
            conduct: "C".into(),
            notes: String::new(),
            heartbeat: None,
            nudge_after: None,
            labels: vec![],
        };
        bot::create(&mut c, &Actor::new("human"), &b, now / 1000).unwrap();
        c.execute("DELETE FROM bot_wakes", []).unwrap();
        let new = NewChat {
            with: vec!["bot:b".into()],
            ..NewChat::default()
        };
        let chat = chat::create(&mut c, &chat::NoopSink, "owner", &new, now)
            .unwrap()
            .id;
        let reg = remote::register(&c, &json!({"id":"d1","generation":""})).unwrap();
        Rig {
            _dir: dir,
            generation: reg["generation"].as_str().unwrap().into(),
            c,
            ops: 0,
            chat,
            now,
        }
    }

    fn op(&mut self, op: &str, body: Value) -> Value {
        self.ops += 1;
        let v = json!({"dispatcher":"d1","generation":self.generation,
            "operation_id":format!("op-{}", self.ops),"op":op,"body":body});
        remote::operation(&self.c, &v).unwrap()
    }

    /// `who` sends `text`, `after` seconds from now on.
    fn say(&mut self, who: &str, text: &str, after: i64, run: Option<i64>) -> i64 {
        self.now += after * 1000;
        let p = Post {
            text: text.into(),
            client: "headless_cli".into(),
            ..Post::default()
        };
        let chain = run.map_or(chat::Chain::Latest, chat::Chain::Run);
        chat::post_from(
            &mut self.c,
            &chat::NoopSink,
            who,
            self.chat,
            &p,
            self.now,
            chain,
        )
        .unwrap()
        .id
    }

    /// The node takes what waits in `key` and starts it, two seconds from now.
    fn start(&mut self, key: &str, start: Value) -> i64 {
        self.now += 2000;
        let tx = self.c.transaction().unwrap();
        let claim = format!("bot:{}", self.now);
        let g = self.generation.clone();
        let c = bot::claim_context_ms(&tx, "b", Some(key), None, &claim, "d1", &g, self.now)
            .unwrap()
            .expect("something waits");
        tx.commit().unwrap();
        let mut event = json!({"run": c.run, "harness": "claude-code", "system_prompt_bytes": 65_000,
            "wakes": c.wakes.iter().map(|w| w.id).collect::<Vec<_>>()});
        for (k, v) in start.as_object().unwrap() {
            event[k] = v.clone();
        }
        let mode = c.mode.clone();
        self.op(
            "bot_started",
            json!({"run":c.run,"mode":mode,"session_id":"s","log":"/l","event":event}),
        );
        c.run
    }

    fn chat_run(&mut self) -> i64 {
        self.start(&format!("axe_chat:{}", self.chat), json!({}))
    }

    fn finish(&mut self, run: i64, code: i64, usage: Value) -> Seen {
        self.op(
            "bot_finish",
            json!({"run":run,"code":code,"reason":"exit","session_id":"s","usage":usage}),
        );
        // The end by the rig's clock, not the machine's.
        let end = bot::ts(self.now / 1000);
        self.c
            .execute("UPDATE bot_runs SET ended_at=?1 WHERE id=?2", (end, run))
            .unwrap();
        read(&self.c, Kind::Bot, run).unwrap()
    }
}

fn usage(model: &str, input: i64, output: i64) -> Value {
    json!({"session_id":"s","models":{model:{"input":10,"output":output,"cache_read":input - 10,
        "cache_write":0,"thinking":0,"cost":0.1}}})
}

fn names(s: &Seen) -> [&'static str; 5] {
    let outcome = s.outcome.name();
    [s.harness, s.model, s.trigger, s.session, outcome].map(|n| n.text())
}

#[test]
fn a_message_with_two_replies_has_a_first_and_a_last() {
    let mut r = Rig::new();
    r.say("owner", "how is it going?", 0, None);
    let run = r.chat_run();
    r.say("bot:b", "Looking.", 6, Some(run));
    r.say("bot:b", &"x".repeat(417), 31, Some(run));
    let s = r.finish(run, 0, usage("claude-opus-5-6[1m]", 150_000, 900));
    assert_eq!(
        names(&s),
        ["claude-code", "claude-opus-5-6", "chat", "fresh", "ok"]
    );
    assert_eq!(
        s.fields,
        [
            "ran_under_1m",
            "prompt_under_80kb",
            "first_reply_under_10s",
            "last_reply_under_45s",
            "reply_under_100_chars",
            "reply_under_600_chars",
            "input_under_200k",
            "output_under_1k",
        ]
    );
    // The session goes on: only this run's own tokens count.
    r.say("owner", "thanks, and now?", 5, None);
    let run = r.chat_run();
    r.say("bot:b", "Done.", 1, Some(run));
    let s = r.finish(run, 0, usage("claude-opus-5-6[1m]", 190_000, 1_300));
    assert_eq!(names(&s)[3], "resumed");
    assert!(s.fields.contains(&"input_under_50k"), "{s:?}");
    assert!(s.fields.contains(&"output_under_500"), "{s:?}");
}

#[test]
fn a_message_without_an_answer_is_counted_and_has_no_time() {
    let mut r = Rig::new();
    r.say("owner", "ok thanks", 0, None);
    let run = r.chat_run();
    r.now += 3000;
    let s = r.finish(run, 0, Value::Null);
    // No tokens reported: no model and no zeros.
    assert_eq!(names(&s), ["claude-code", "none", "chat", "fresh", "ok"]);
    assert_eq!(s.fields, ["ran_under_10s", "prompt_under_80kb", "no_reply"]);
}

#[test]
fn what_is_no_answer_does_not_count() {
    let mut r = Rig::new();
    // Two messages at once are one question, timed from the second.
    r.say("owner", "look at this", 0, None);
    r.say("owner", "and this", 40, None);
    let run = r.chat_run();
    r.say("bot:b", "Both seen.", 5, Some(run));
    // More than half an hour after the message: a report, not the answer.
    r.say("bot:b", "By the way, it is done.", 3600, Some(run));
    let s = r.finish(run, 0, Value::Null);
    assert_eq!(
        s.fields,
        [
            "ran_under_15m",
            "prompt_under_80kb",
            "first_reply_under_10s",
            "last_reply_under_10s",
            "reply_under_100_chars",
        ]
        .map(|f| if f == "ran_under_15m" {
            "ran_over_1h"
        } else {
            f
        })
    );
    // A message sent by a later run, and one the bot sent before this one.
    let run = {
        r.say("owner", "next?", 60, None);
        r.say("bot:b", "about something else", 1, Some(run));
        r.chat_run()
    };
    let s = r.finish(run, 0, Value::Null);
    r.say("bot:b", "a later run's", 5, Some(run + 1));
    assert!(s.fields.contains(&"no_reply"), "{s:?}");
    assert_eq!(read(&r.c, Kind::Bot, run).unwrap(), s);
}

#[test]
fn a_scheduled_wake_asks_nothing() {
    let mut r = Rig::new();
    for (actor, want) in [("schedule:morning", "schedule"), ("human", "wake")] {
        r.now += 60_000;
        let now = r.now / 1000;
        let at = Actor::new(actor);
        bot::add_wake_in(
            &mut r.c,
            &at,
            "b",
            now,
            "go",
            None,
            None,
            Some("background"),
            now,
        )
        .unwrap();
        let run = r.start("background", json!({}));
        r.say("bot:b", "Good morning.", 1, Some(run));
        let s = r.finish(run, 0, usage("secret-tune", 2_000, 20));
        // A model that is not listed is never sent by its name.
        assert_eq!(names(&s)[1..3], ["other", want]);
        assert_eq!(
            s.fields,
            [
                "ran_under_10s",
                "prompt_under_80kb",
                "input_under_50k",
                "output_under_500"
            ]
        );
        r.c.execute("DELETE FROM run_usage_models", []).unwrap();
        r.c.execute("DELETE FROM run_usage", []).unwrap();
    }
}

/// The run gives the message back, so only the one that takes it again says
/// how long the person waited. An older node tells neither the agent tool nor
/// the prompt's size.
#[test]
fn a_failed_run_is_counted_and_its_message_goes_to_the_next() {
    let mut r = Rig::new();
    r.say("owner", "hello?", 0, None);
    let key = format!("axe_chat:{}", r.chat);
    let old =
        json!({"harness": null, "system_prompt_bytes": null, "use": "codex:gpt-6.2-sol:high"});
    let run = r.start(&key, old);
    let s = r.finish(run, 3, json!({"unknown": "no_result"}));
    assert_eq!(
        names(&s),
        ["codex", "gpt-6.2-sol", "chat", "fresh", "failed"]
    );
    assert_eq!(s.fields, ["ran_under_10s"]);
    r.now += 50_000;
    let run = r.chat_run();
    r.say("bot:b", "Here.", 1, Some(run));
    let s = r.finish(run, 0, Value::Null);
    assert!(s.fields.contains(&"first_reply_under_1m"), "{s:?}");
}

#[test]
fn a_task_run_has_its_end_and_no_answer() {
    let mut r = Rig::new();
    for (code, api_error, want) in [
        (json!(0), Value::Null, "ok"),
        (json!(1), Value::Null, "failed"),
        (json!(0), json!({"class":"outage"}), "failed"),
        (Value::Null, Value::Null, "killed"),
    ] {
        let new = NewTask {
            agent: None,
            title: "t",
            detail: "",
            state: "pending",
        };
        let task = common::add_task(&mut r.c, &Actor::new("human"), &new).unwrap();
        let g = r.generation.clone();
        let v = json!({"dispatcher":"d1","generation":g,"operation_id":format!("claim-{task}"),
            "op":"claim","body":common::dispatched(&r.c, "d1", "claim",
                json!({"task":task,"claim":format!("dispatch:{task}")}))});
        remote::operation(&r.c, &v).unwrap();
        let run = r.op(
            "prepare",
            json!({"task":task,"claim":format!("dispatch:{task}"),"agent":"fake","mode":"fresh",
                "session_id":null,"log":"/l","session":null,"label":null,
                "event":{"harness":"opencode","mode":"fresh"}}),
        );
        let run = run.as_i64().unwrap();
        r.op("started", json!({"run":run}));
        r.op(
            "finish",
            json!({"run":run,"code":code,"note":"session exited","resumed":false,
                "api_error":api_error,"event":{},"session":null,"session_id":null,
                "usage":usage("deepseek/deepseek-flash", 20_000, 700)}),
        );
        let s = read(&r.c, Kind::Task, run).unwrap();
        assert_eq!(
            names(&s),
            ["opencode", "deepseek-flash", "task", "fresh", want]
        );
        assert_eq!(s.fields[0], "ran_under_10s");
        r.c.execute("DELETE FROM run_usage_models", []).unwrap();
        r.c.execute("DELETE FROM run_usage", []).unwrap();
    }
}
