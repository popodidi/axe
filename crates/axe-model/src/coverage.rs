//! What a run of sequences really reached. Only what changed something
//! counts: a caller records a transition when the state moved, and an
//! allowed or refused guard when it was put to the test.
use std::collections::BTreeMap;
use std::fmt::Write;

/// What a suite says it must reach.
#[derive(Debug, Clone, Default)]
pub struct Declared {
    pub states: Vec<String>,
    /// `state --action--> state`.
    pub transitions: Vec<String>,
    /// Each must be both allowed and refused.
    pub guards: Vec<String>,
    pub faults: Vec<String>,
    pub joins: Vec<String>,
}

type Counts = BTreeMap<String, u64>;

#[derive(Debug, Clone, Default)]
pub struct Coverage {
    pub states: Counts,
    pub transitions: Counts,
    /// (allowed, refused).
    pub guards: BTreeMap<String, (u64, u64)>,
    pub faults: Counts,
    pub joins: Counts,
    /// Steps taken, and those of them that changed nothing.
    pub steps: u64,
    pub idle: u64,
    /// By kind of step: taken, and those that changed something.
    pub kinds: BTreeMap<String, (u64, u64)>,
    pub sequences: u64,
}

fn add(c: &mut Counts, name: impl Into<String>, n: u64) {
    *c.entry(name.into()).or_default() += n;
}

impl Coverage {
    /// `model` went from one state to another; nothing when it did not move.
    pub fn moved(&mut self, model: &str, from: &str, action: &str, to: &str) {
        if from != to {
            add(&mut self.states, format!("{model}: {from}"), 1);
            add(&mut self.states, format!("{model}: {to}"), 1);
            let t = format!("{model}: {from} --{action}--> {to}");
            add(&mut self.transitions, t, 1);
        }
    }

    pub fn guard(&mut self, name: impl Into<String>, allowed: bool) {
        let g = self.guards.entry(name.into()).or_default();
        match allowed {
            true => g.0 += 1,
            false => g.1 += 1,
        }
    }

    pub fn fault(&mut self, name: impl Into<String>) {
        add(&mut self.faults, name, 1);
    }

    pub fn join(&mut self, name: impl Into<String>) {
        add(&mut self.joins, name, 1);
    }

    /// A step of kind `kind` was taken; `changed`: it did something.
    pub fn step(&mut self, kind: &str, changed: bool) {
        self.steps += 1;
        self.idle += u64::from(!changed);
        let k = self.kinds.entry(kind.into()).or_default();
        k.0 += 1;
        k.1 += u64::from(changed);
    }

    pub fn merge(&mut self, o: &Coverage) {
        for (to, from) in [
            (&mut self.states, &o.states),
            (&mut self.transitions, &o.transitions),
            (&mut self.faults, &o.faults),
            (&mut self.joins, &o.joins),
        ] {
            for (k, n) in from {
                add(to, k.as_str(), *n);
            }
        }
        for (to, from) in [(&mut self.guards, &o.guards), (&mut self.kinds, &o.kinds)] {
            for (k, n) in from {
                let g = to.entry(k.clone()).or_default();
                *g = (g.0 + n.0, g.1 + n.1);
            }
        }
        self.steps += o.steps;
        self.idle += o.idle;
        self.sequences += o.sequences;
    }

    /// As text, for [`Coverage::read`] in another process.
    pub fn text(&self) -> String {
        let mut s = format!(
            "count\t{}\t{}\t{}\n",
            self.steps, self.idle, self.sequences
        );
        for (what, counts) in [
            ("state", &self.states),
            ("transition", &self.transitions),
            ("fault", &self.faults),
            ("join", &self.joins),
        ] {
            for (k, n) in counts {
                let _ = writeln!(s, "{what}\t{n}\t0\t{k}");
            }
        }
        for (what, counts) in [("guard", &self.guards), ("kind", &self.kinds)] {
            for (k, (a, b)) in counts {
                let _ = writeln!(s, "{what}\t{a}\t{b}\t{k}");
            }
        }
        s
    }

    /// Reads [`Coverage::text`]; `None` when it is not one.
    pub fn read(text: &str) -> Option<Coverage> {
        let mut c = Coverage::default();
        for line in text.lines() {
            let f: Vec<&str> = line.splitn(4, '\t').collect();
            let [what, a, b, name] = f[..] else {
                return None;
            };
            let (a, b) = (a.parse().ok()?, b.parse().ok()?);
            match what {
                "count" => (c.steps, c.idle, c.sequences) = (a, b, name.parse().ok()?),
                "state" => add(&mut c.states, name, a),
                "transition" => add(&mut c.transitions, name, a),
                "fault" => add(&mut c.faults, name, a),
                "join" => add(&mut c.joins, name, a),
                "guard" => _ = c.guards.insert(name.into(), (a, b)),
                "kind" => _ = c.kinds.insert(name.into(), (a, b)),
                _ => return None,
            }
        }
        Some(c)
    }

    /// What was declared and not reached, one line each.
    pub fn missing(&self, d: &Declared) -> Vec<String> {
        let mut out = Vec::new();
        for (what, want, got) in [
            ("state", &d.states, &self.states),
            ("transition", &d.transitions, &self.transitions),
            ("fault", &d.faults, &self.faults),
            ("join", &d.joins, &self.joins),
        ] {
            let absent = want.iter().filter(|w| !got.contains_key(*w));
            out.extend(absent.map(|w| format!("{what} {w}")));
        }
        for g in &d.guards {
            let (allowed, refused) = self.guards.get(g).copied().unwrap_or_default();
            if allowed == 0 {
                out.push(format!("guard {g}: never allowed"));
            }
            if refused == 0 {
                out.push(format!("guard {g}: never refused"));
            }
        }
        out
    }

    /// What was reached and is not declared: the list may have fallen behind.
    pub fn undeclared(&self, d: &Declared) -> Vec<String> {
        let mut out = Vec::new();
        for (what, want, got) in [
            ("state", &d.states, &self.states),
            ("transition", &d.transitions, &self.transitions),
            ("fault", &d.faults, &self.faults),
            ("join", &d.joins, &self.joins),
        ] {
            let more = got.keys().filter(|k| !want.contains(k));
            out.extend(more.map(|k| format!("{what} {k}")));
        }
        let guards = self.guards.keys().filter(|k| !d.guards.contains(k));
        out.extend(guards.map(|k| format!("guard {k}")));
        out
    }

    /// The report, in Markdown.
    pub fn report(&self, title: &str, d: &Declared) -> String {
        let mut s = format!(
            "## {title}\n\n{} sequences, {} steps, {} of them changed nothing.\n",
            self.sequences, self.steps, self.idle
        );
        let missing = self.missing(d);
        let _ = match missing.is_empty() {
            true => writeln!(s, "\nEverything declared was reached."),
            false => writeln!(s, "\nNot reached:\n\n- {}", missing.join("\n- ")),
        };
        let more = self.undeclared(d);
        if !more.is_empty() {
            let _ = writeln!(s, "\nReached, not declared:\n\n- {}", more.join("\n- "));
        }
        for (what, counts) in [
            ("States", &self.states),
            ("Transitions", &self.transitions),
            ("Faults", &self.faults),
            ("Joins", &self.joins),
        ] {
            let _ = writeln!(s, "\n| {what} | times |\n|---|---:|");
            for (k, n) in counts {
                let _ = writeln!(s, "| {k} | {n} |");
            }
        }
        for (what, a, b, counts) in [
            ("Guards", "allowed", "refused", &self.guards),
            ("Steps", "taken", "changed something", &self.kinds),
        ] {
            let _ = writeln!(s, "\n| {what} | {a} | {b} |\n|---|---:|---:|");
            for (k, (x, y)) in counts {
                let _ = writeln!(s, "| {k} | {x} | {y} |");
            }
        }
        s
    }
}
