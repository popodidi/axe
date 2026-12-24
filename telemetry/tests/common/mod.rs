//! Made-up batches: what a server, a node and Axe (macOS) would send in an
//! hour, from the public names and a seeded random number. No real activity
//! is in them, nor in the dictionary and the samples made from them.
use axe_telemetry::{Batch, Event, Level, Sender};
use serde_json::{json, Map, Value};

/// A small, repeatable random number generator (SplitMix64).
pub struct Random(pub u64);

impl Random {
    pub fn next(&mut self) -> u64 {
        self.0 = self.0.wrapping_add(0x9E37_79B9_7F4A_7C15);
        let mut z = self.0;
        z = (z ^ (z >> 30)).wrapping_mul(0xBF58_476D_1CE4_E5B9);
        z = (z ^ (z >> 27)).wrapping_mul(0x94D0_49BB_1331_11EB);
        z ^ (z >> 31)
    }

    pub fn below(&mut self, n: u64) -> u64 {
        self.next() % n.max(1)
    }

    pub fn share(&mut self) -> f64 {
        self.below(1 << 32) as f64 / (1u64 << 32) as f64
    }

    pub fn id(&mut self) -> [u8; 16] {
        let (a, b) = (self.next(), self.next());
        let mut out = [0; 16];
        out[..8].copy_from_slice(&a.to_le_bytes());
        out[8..].copy_from_slice(&b.to_le_bytes());
        out
    }

    /// A time in milliseconds around `typical`: mostly near it, some far off.
    fn ms(&mut self, typical: f64) -> f64 {
        typical * (4.0 * self.share() - 2.0).exp()
    }
}

/// Operations and routes nearly every install uses, and how often an hour.
const OPS: [(&str, u64, f64); 26] = [
    ("task.list", 90, 6.0),
    ("task.show", 60, 2.0),
    ("task.add", 3, 5.0),
    ("task.note", 12, 3.0),
    ("task.set", 6, 4.0),
    ("task.log", 10, 5.0),
    ("task.done", 2, 5.0),
    ("task.wait", 2, 4.0),
    ("bot.list", 40, 3.0),
    ("bot.show", 30, 2.0),
    ("bot.runs", 25, 6.0),
    ("bot.board", 14, 3.0),
    ("bot.wakes", 9, 2.0),
    ("bot.inbox", 8, 2.0),
    ("chat.list", 30, 5.0),
    ("chat.messages", 45, 7.0),
    ("chat.send", 6, 9.0),
    ("doc.list", 8, 12.0),
    ("doc.show", 9, 6.0),
    ("node.list", 60, 2.0),
    ("runtimes.list", 24, 2.0),
    ("service.list", 20, 2.0),
    ("routine.list", 12, 2.0),
    ("meta.version", 70, 0.1),
    ("stats.history", 12, 30.0),
    ("setup.show", 6, 4.0),
];
const ROUTES: [(&str, &str, u64, f64); 16] = [
    ("GET", "/api/tasks", 90, 7.0),
    ("GET", "/api/tasks/:id", 60, 3.0),
    ("POST", "/api/tasks/:id/action", 20, 5.0),
    ("GET", "/api/bots", 40, 4.0),
    ("GET", "/api/bots/:name", 30, 3.0),
    ("GET", "/api/bot-runs", 25, 7.0),
    ("GET", "/api/chats/:id/messages", 45, 8.0),
    ("GET", "/api/chats", 30, 6.0),
    ("GET", "/api/nodes", 60, 3.0),
    ("GET", "/api/version", 70, 0.2),
    ("POST", "/api/dispatcher/operation", 700, 2.0),
    ("POST", "/api/dispatcher/admission", 240, 3.0),
    ("GET", "/api/docs", 10, 14.0),
    ("GET", "/healthz", 360, 0.1),
    ("GET", "/api/runtimes", 24, 3.0),
    ("GET", "/ui", 12, 1.0),
];
const JOBS: [(&str, u64, f64); 7] = [
    ("scheduler", 3600, 0.6),
    ("node_watch", 240, 0.5),
    ("forms", 60, 0.2),
    ("doc_maintain", 12, 20.0),
    ("telegram_poll", 120, 25_000.0),
    ("telegram_notify", 720, 0.4),
    ("telegram_board", 60, 3.0),
];
const NODE_OPS: [(&str, u64, f64); 9] = [
    ("claim", 20, 4.0),
    ("bot_claim", 30, 5.0),
    ("started", 6, 3.0),
    ("activity", 220, 2.0),
    ("bot_activity", 300, 2.0),
    ("finish", 6, 6.0),
    ("bot_finish", 8, 6.0),
    ("prepare", 6, 5.0),
    ("run_token", 14, 3.0),
];
const PROGRAMS: [(&str, u64, f64); 5] = [
    ("git", 180, 14.0),
    ("task_run", 3, 600_000.0),
    ("bot_run", 6, 90_000.0),
    ("harness", 20, 300.0),
    ("axe", 6, 60.0),
];
const CHANNELS: [(&str, u64, f64); 12] = [
    ("hub-action", 60, 30.0),
    ("hub-subscribe", 40, 2.0),
    ("telemetry", 200, 0.1),
    ("theme", 3, 0.3),
    ("workspace-save", 25, 4.0),
    ("open-external", 2, 9.0),
    ("fetch-doc", 14, 40.0),
    ("fetch-task", 20, 35.0),
    ("search", 10, 60.0),
    ("run-log", 12, 50.0),
    ("status", 30, 0.4),
    ("notify", 4, 1.0),
];

pub struct Hour<'a> {
    pub random: &'a mut Random,
    pub level: Level,
    pub at: u64,
    pub session: u64,
    /// How busy it is: 1 is steady work.
    pub busy: f64,
    pub events: Vec<Event>,
}

impl Hour<'_> {
    fn add(&mut self, name: &str, at: u64, line: Value) {
        let Value::Object(line) = line else {
            unreachable!()
        };
        let e = Event::from_log(self.level, name, at, Some(self.session), &line);
        self.events
            .push(e.unwrap_or_else(|| panic!("no event {name}")));
    }

    /// One hour's total of `n` calls around `typical` milliseconds.
    fn total(&mut self, name: &str, mut line: Map<String, Value>, n: u64, typical: f64, cpu: bool) {
        let n = (n as f64 * self.busy * (0.4 + 1.2 * self.random.share())) as u64;
        if n == 0 {
            return;
        }
        let each = self.random.ms(typical).max(0.01);
        line.insert("count".into(), json!(n));
        line.insert("ms".into(), json!(each * n as f64));
        let most = each * (1.0 + 6.0 * self.random.share());
        line.insert("max_ms".into(), json!(most));
        if cpu {
            line.insert("cpu_ms".into(), json!(each * n as f64 * 0.6));
        }
        let bounds = [
            (1.0, "under_1ms"),
            (10.0, "under_10ms"),
            (100.0, "under_100ms"),
            (500.0, "under_500ms"),
        ];
        let of = |ms: f64| {
            let b = bounds.iter().find(|(b, _)| ms <= *b);
            b.map_or("over_500ms", |(_, f)| f)
        };
        let far = (n / 12).max(u64::from(of(most) != of(each))).min(n);
        line.insert(of(each).into(), json!(n - far));
        if far > 0 {
            let more = line.get(of(most)).and_then(Value::as_u64).unwrap_or(0);
            line.insert(of(most).into(), json!(more + far));
        }
        if most > 500.0 && name != "job" {
            let mut one = line.clone();
            one.insert("ms".into(), json!(most));
            let minute = self.random.below(60) * 60;
            let (at, single) = (self.at + minute, format!("{name}_single"));
            if !["call", "child_exit", "pane"].contains(&name) {
                self.add(&single, at, Value::Object(one));
            }
        }
        self.add(name, self.at, Value::Object(line));
    }

    fn some(&mut self, share: f64) -> bool {
        self.random.share() < share
    }

    fn process(&mut self) {
        let line = json!({"major": 0, "minor": 18, "patch": self.random.below(3),
            "uptime_seconds": 3600, "cpu_ms": self.random.ms(9000.0),
            "memory_bytes_peak": 30_000_000 + self.random.below(90_000_000)});
        self.add("process", self.at, line);
    }

    fn warnings(&mut self) {
        let files = [
            "axe-core/client.rs",
            "axe-node/dispatch.rs",
            "axe-telegram/telegram.rs",
            "axe-server/server.rs",
        ];
        for _ in 0..self.random.below(3) {
            let code = files[self.random.below(4) as usize];
            let line = json!({"level": "warn", "code": code,
                "line": 40 + self.random.below(3000), "count": 1 + self.random.below(9)});
            self.add("log", self.at, line);
        }
    }

    pub fn server(&mut self) {
        for (op, n, ms) in OPS {
            for caller in ["owner", "bot", "run"] {
                if self.some(0.5) {
                    let line = map(json!({"op": op, "caller": caller, "outcome": "ok"}));
                    self.total("op", line, n / 2, ms, true);
                }
            }
        }
        for (method, route, n, ms) in ROUTES {
            if self.some(0.8) {
                let line = map(json!({"method": method, "route": route, "status": 200}));
                self.total("http", line, n, ms, true);
            }
        }
        for connection in ["write", "read"] {
            let line = map(json!({"connection": connection}));
            self.total("db_wait", line, 40_000, 0.01, false);
        }
        for (job, n, ms) in JOBS {
            if self.some(0.9) {
                let line = map(json!({"job": job, "outcome": "ok"}));
                self.total("job", line, n, ms, true);
            }
        }
        for stream in ["changes", "chat", "node_link"] {
            let n = self.random.below(9);
            let line = json!({"stream": stream, "opened": n, "closed": n,
                "peak_open": 1 + self.random.below(4), "ms": self.random.ms(4e5), "max_ms": self.random.ms(2e5)});
            self.add("stream", self.at, line);
        }
        self.warnings();
        self.process();
    }

    pub fn node(&mut self) {
        for (op, n, ms) in NODE_OPS {
            if self.some(0.8) {
                let line = map(
                    json!({"method": "POST", "route": "/api/dispatcher/operation",
                    "node_op": op, "outcome": "ok"}),
                );
                self.total("call", line, n, ms, false);
            }
        }
        for (method, route, n, ms) in [ROUTES[11], ROUTES[1], ROUTES[12]] {
            let line = map(
                json!({"method": method, "route": route, "node_op": "none", "outcome": "ok"}),
            );
            self.total("call", line, n, ms, false);
        }
        for (program, n, ms) in PROGRAMS {
            if self.some(0.7) {
                let n = (n as f64 * self.busy).ceil();
                self.add(
                    "child_start",
                    self.at,
                    json!({"program": program, "count": n as u64}),
                );
                let line = map(json!({"program": program, "outcome": "ok"}));
                self.total("child_exit", line, n as u64, ms, false);
            }
        }
        let mut machine = map(json!({"samples": 240}));
        for (field, typical) in [
            ("cpu_percent", 8.0),
            ("memory_percent", 40.0),
            ("disk_percent", 55.0),
            ("load", 0.7),
            ("received_bytes_per_second", 9000.0),
            ("sent_bytes_per_second", 4000.0),
        ] {
            let v = self.random.ms(typical);
            machine.insert(field.into(), json!(v));
            machine.insert(format!("{field}_peak"), json!(v * 1.8));
        }
        self.add("machine", self.at, Value::Object(machine));
        self.warnings();
        self.process();
    }

    pub fn desktop(&mut self) {
        for (channel, n, ms) in CHANNELS {
            if self.some(0.8) {
                let line = map(json!({"channel": channel, "outcome": "ok"}));
                self.total("ipc", line, n, ms, false);
            }
        }
        for action in ["sendMessage", "markRead", "openThread", "loadOlderMessages"] {
            if self.some(0.7) {
                let line = map(json!({"action": action, "outcome": "ok"}));
                self.total("hub_action", line, 12, 30.0, false);
            }
        }
        for control in [
            "sidebar-chat",
            "composer-send",
            "canvas-tab",
            "unknown",
            "settings",
            "cmdk-item",
        ] {
            for stage in ["received", "pointer_down", "pointer_up", "click"] {
                let line = json!({"stage": stage, "view": "app", "app_active": true,
                    "window_focused": true, "control": control, "count": 1 + self.random.below(20)});
                self.add("press", self.at, line);
            }
        }
        for shortcut in ["search", "new_tab", "close_pane"] {
            let line =
                json!({"shortcut": shortcut, "view": "app", "count": 1 + self.random.below(9)});
            self.add("shortcut", self.at, line);
        }
        for change in ["app_active", "app_inactive", "focus", "blur"] {
            let n = 1 + self.random.below(12);
            self.add("window", self.at, json!({"change": change, "count": n}));
        }
        for pane in ["chat", "task", "doc", "browser", "pulse"] {
            for change in ["opened", "closed", "shown", "hidden"] {
                if self.some(0.5) {
                    let line = map(json!({"pane": pane, "change": change}));
                    self.total("pane", line, 5, 40_000.0, false);
                }
            }
        }
        for (name, line, ms) in [
            ("freeze", json!({"freeze": "busy"}), 160.0),
            ("slow_input", json!({"input": "pointer"}), 260.0),
        ] {
            self.total(name, map(line), 4, ms, false);
        }
        self.process();
    }
}

fn map(v: Value) -> Map<String, Value> {
    let Value::Object(m) = v else { unreachable!() };
    m
}

pub fn sender(app: &'static str) -> Sender {
    let os = if app == "desktop" { "macos" } else { "linux" };
    Sender {
        app,
        version: [0, 18, 0],
        release: "release",
        os,
        arch: if os == "macos" { "arm64" } else { "x86_64" },
    }
}

/// One hour of `app`.
pub fn usage(random: &mut Random, app: &'static str, busy: f64) -> Batch {
    let hour = 499_000 + random.below(4000) as u32;
    let level = Level::Usage {
        install_id: random.id(),
        hour,
    };
    let session = random.next();
    let (id, at) = (random.id(), u64::from(hour) * 3600);
    let mut h = Hour {
        random,
        level,
        at,
        session,
        busy,
        events: Vec::new(),
    };
    match app {
        "server" => h.server(),
        "node" => h.node(),
        _ => h.desktop(),
    }
    Batch {
        id,
        level,
        sender: sender(app),
        lost_batches: 0,
        lost_events: 0,
        events: h.events,
        not_known: 0,
    }
}

/// A day's version check, sometimes with a crash.
pub fn basic(random: &mut Random, app: &'static str) -> Batch {
    let day = 20_800 + random.below(200) as u32;
    let level = Level::Basic { day };
    let ages = [
        "under_1_week",
        "under_4_weeks",
        "under_3_months",
        "over_3_months",
    ];
    let check = json!({"first_ever": random.below(20) == 0, "first_this_week": random.below(7) == 0,
        "first_this_month": random.below(30) == 0, "install_age": ages[random.below(4) as usize],
        "starts": random.below(4), "crashes": random.below(20) / 19, "usage_on": random.below(5) == 0});
    let at = u64::from(day) * 86_400;
    let event = |name, line| Event::from_log(level, name, at, None, &map(line)).unwrap();
    let mut events = vec![event("version_check", check)];
    if random.below(5) == 0 {
        let crash = json!({"reason": "panic", "code": "axe-node/dispatch.rs",
            "line": 1 + random.below(2000), "uptime_seconds": random.ms(5000.0)});
        events.push(event("crash", crash));
    }
    Batch {
        id: random.id(),
        level,
        sender: sender(app),
        lost_batches: 0,
        lost_events: 0,
        events,
        not_known: 0,
    }
}
