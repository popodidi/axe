//! [`crate::app`] for a test in another language: compiled to WebAssembly,
//! with one function that takes a question and gives an answer, both JSON.
//!
//! `begin`, then `next` until it is `over`, with what the app did and shows
//! in between (`saw`). A sequence that failed runs again without some of its
//! steps (`failed`, `repeat`), so the test can cut it down.
//!
//! `stage` and `act` are the server alone ([`crate::stage`]).
use crate::app::{App, Program, Step};
use crate::coverage::Coverage;
use crate::explore::Rng;
use crate::json::{list, map, Json};
use crate::stage::Stage;
use std::cell::RefCell;

#[derive(Default)]
struct Runner {
    app: Option<App>,
    rng: Option<Rng>,
    begun: bool,
    /// Steps to choose, or to take again.
    left: u64,
    again: Vec<Step>,
    took: Vec<Step>,
    failed: Vec<Step>,
    program: Option<Program>,
    version: String,
    reached: Coverage,
    stage: Option<Stage>,
}

thread_local! {
    static RUNNER: RefCell<Runner> = RefCell::default();
    static OUT: RefCell<String> = RefCell::default();
}

impl Runner {
    fn start(&mut self) {
        self.app = Some(App::new(self.program.unwrap(), &self.version));
        self.took.clear();
        self.begun = false;
    }

    fn next(&mut self) -> Result<Json, String> {
        let app = self.app.as_mut().unwrap();
        let told = |step: String, what: Vec<Json>| map([("step", step.into()), ("do", list(what))]);
        if !self.begun {
            self.begun = true;
            return Ok(told("begin".into(), app.begin()));
        }
        if let Some(s) = app.follow() {
            return Ok(told(format!("  {s}"), app.take(&s)?));
        }
        if app.looks_settled() {
            return Ok(told("  at rest".into(), vec![]));
        }
        let step = match &mut self.rng {
            Some(rng) if self.left > 0 => {
                self.left -= 1;
                Some(app.choose(rng))
            }
            Some(_) => None,
            None => {
                let next = self.again.iter().position(|s| app.can(s));
                next.map(|i| self.again.drain(..=i).next_back().unwrap())
            }
        };
        if let Some(s) = step {
            self.took.push(s.clone());
            return Ok(told(s.to_string(), app.take(&s)?));
        }
        self.again.clear();
        match app.calm()? {
            Some(s) => Ok(told(format!("then {s}"), app.take(&s)?)),
            None => {
                self.reached.merge(&app.cov);
                self.reached.sequences += 1;
                Ok(map([("over", true.into())]))
            }
        }
    }

    fn answer(&mut self, q: &Json) -> Result<Json, String> {
        let num = |k: &str| q[k].num().unwrap_or_default() as u64;
        match q["ask"].str().unwrap_or_default() {
            "begin" => {
                let seed = num("seed")
                    .wrapping_mul(1_000_003)
                    .wrapping_add(num("case"));
                let mut rng = Rng(seed);
                let edge = rng.below(2) == 0;
                let program = match q["program"].str() {
                    Some("phone") => Program::Phone,
                    _ if edge => Program::Edge,
                    _ => Program::Release,
                };
                self.program = Some(program);
                self.version = q["version"].str().unwrap_or_default().into();
                self.left = num("steps") / 2 + rng.below(num("steps") / 2 + 1);
                self.rng = Some(rng);
                self.start();
                Ok(edge.into())
            }
            "next" => self.next(),
            "saw" => {
                let app = self.app.as_mut().unwrap();
                app.saw(q["did"].list(), &q["shows"], &q["out"])
                    .map(|()| Json::Null)
            }
            // The steps of the sequence that failed.
            "failed" => {
                self.failed = std::mem::take(&mut self.took);
                Ok(list(self.failed.iter().map(Step::to_string)))
            }
            "repeat" => {
                let keep = q["keep"].list().iter().filter_map(Json::num);
                self.again = keep.map(|i| self.failed[i as usize].clone()).collect();
                self.rng = None;
                self.start();
                Ok(Json::Null)
            }
            "report" => {
                let d = crate::app::declared(self.program.unwrap());
                Ok(map([
                    (
                        "text",
                        self.reached
                            .report(q["title"].str().unwrap_or_default(), &d)
                            .into(),
                    ),
                    ("missing", list(self.reached.missing(&d))),
                ]))
            }
            // A server for a test that says itself what happens.
            "stage" => {
                let version = q["version"].str().unwrap_or_default();
                self.stage = Some(Stage::new(num("begin") as i64, version));
                Ok(Json::Null)
            }
            "act" => self.stage.as_mut().ok_or("no stage")?.answer(q),
            other => Err(format!("no such question: {other}")),
        }
    }
}

fn say(out: String) -> *const u8 {
    OUT.with(|o| {
        *o.borrow_mut() = out;
        o.borrow().as_ptr()
    })
}

/// Room for a question of `n` bytes.
#[no_mangle]
pub extern "C" fn room(n: usize) -> *mut u8 {
    Box::into_raw(vec![0u8; n].into_boxed_slice()).cast()
}

/// Where the answer begins; [`length`] is how long it is.
///
/// # Safety
/// `at` and `n` are the room for the question, filled and used once.
#[no_mangle]
pub unsafe extern "C" fn ask(at: *mut u8, n: usize) -> *const u8 {
    static HOOK: std::sync::Once = std::sync::Once::new();
    HOOK.call_once(|| std::panic::set_hook(Box::new(|why| _ = say(why.to_string()))));
    let text = Box::from_raw(std::ptr::slice_from_raw_parts_mut(at, n));
    let q = std::str::from_utf8(&text).map_err(|e| e.to_string());
    let q = q.and_then(Json::parse).expect("a question");
    let a = RUNNER.with(|r| r.borrow_mut().answer(&q));
    say(match a {
        Ok(a) => map([("ok", a)]).to_string(),
        Err(why) => map([("why", why.into())]).to_string(),
    })
}

#[no_mangle]
pub extern "C" fn length() -> usize {
    OUT.with(|o| o.borrow().len())
}

/// Where the last answer begins: why it stopped, when it did.
#[no_mangle]
pub extern "C" fn last() -> *const u8 {
    OUT.with(|o| o.borrow().as_ptr())
}
