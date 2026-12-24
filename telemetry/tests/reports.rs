//! A problem report reads as it was written, and an automatic one has no
//! place for text, whatever somebody puts into it.
use axe_telemetry::report::{
    areas, code, is_code, line, problems, BadReport, Report, Sent, System, MAX_TEXT,
};
use serde_json::{json, Value};

/// What must never get through.
const MARK: &str = "sk-live-SECRET /Users/ann/plan.md";

fn person() -> Report {
    Report {
        id: *b"0123456789abcdef",
        at: 1_798_000_000,
        sent: Sent::Person,
        problem: "not_updating",
        area: "tasks",
        text: "The list stopped.".into(),
        system: Some(System {
            app: "desktop",
            version: [0, 18, 0],
            release: "release",
            os: "macos",
            os_version: "26.2".into(),
            arch: "arm64",
        }),
        activity: vec![
            json!({"at": 5, "event": "log_single", "level": "error", "line": 7, "process": "server"}),
        ],
        errors: vec!["stream closed at [path hidden]".into()],
        screenshot: Some(b"\x89PNG\r\n\x1a\n".to_vec()),
    }
}

#[test]
fn a_report_reads_as_it_was_written() {
    let r = person();
    assert_eq!(Report::read(&r.write().unwrap()), Ok(r));
}

#[test]
fn an_automatic_report_has_no_place_for_text() {
    let good = Report {
        sent: Sent::Automatic,
        text: String::new(),
        errors: vec![],
        screenshot: None,
        ..person()
    };
    assert_eq!(Report::read(&good.write().unwrap()), Ok(good.clone()));
    // Its own fields for text are refused.
    for (field, v) in [
        ("text", json!(MARK)),
        ("errors", json!([MARK])),
        ("screenshot", json!("iVBORw0KGgo=")),
    ] {
        let mut v2 = good.json();
        v2[field] = v;
        let got = Report::read(v2.to_string().as_bytes());
        assert!(
            matches!(got, Err(BadReport::Invalid(_))),
            "{field}: {got:?}"
        );
    }
    // And text in any other place is not in what is read.
    fn everywhere(v: &Value, out: &mut Vec<Value>, root: &Value, at: String) {
        let mut put = |at: &str, new: Value| {
            let mut r = root.clone();
            *r.pointer_mut(at).unwrap() = new;
            out.push(r);
        };
        put(&at, json!(MARK));
        match v {
            Value::Object(o) => {
                let mut more = o.clone();
                more.insert(MARK.into(), json!(MARK));
                more.insert("note".into(), json!({"deep": [MARK]}));
                put(&at, more.into());
                for (k, v) in o {
                    everywhere(v, out, root, format!("{at}/{k}"));
                }
            }
            Value::Array(a) => {
                put(&at, json!([MARK, {"event": MARK, "at": 1}]));
                for (i, v) in a.iter().enumerate() {
                    everywhere(v, out, root, format!("{at}/{i}"));
                }
            }
            _ => {}
        }
    }
    let mut hostile = Vec::new();
    everywhere(&good.json(), &mut hostile, &good.json(), String::new());
    assert!(hostile.len() > 20);
    for h in hostile {
        if let Ok(r) = Report::read(h.to_string().as_bytes()) {
            let kept = r.json().to_string();
            assert!(!kept.contains("SECRET") && !kept.contains("ann"), "{kept}");
        }
    }
}

#[test]
fn a_line_keeps_only_listed_names_and_numbers() {
    let got = line(&json!({
        "at": 5, "event": "log_single", "level": MARK, "code": MARK, "line": MARK,
        "process": MARK, "run": -1, "extra": 5, "build": 5,
    }));
    let want = json!({"at": 5, "event": "log_single", "level": "other", "code": "other"});
    assert_eq!(got, Some(want));
    assert_eq!(line(&json!({"at": 5, "event": MARK})), None);
    assert_eq!(line(&json!({"event": "log_single"})), None);
    assert_eq!(line(&json!(MARK)), None);
}

#[test]
fn what_breaks_the_rules_is_refused() {
    let bad = |change: fn(&mut Value)| {
        let mut v = person().json();
        change(&mut v);
        Report::read(v.to_string().as_bytes()).unwrap_err()
    };
    use BadReport::{Invalid, TooLarge};
    assert_eq!(bad(|v| v["id"] = json!("x")), Invalid("its id"));
    assert_eq!(bad(|v| v["sent"] = json!("root")), Invalid("who sent it"));
    assert_eq!(
        bad(|v| v["text"] = json!("x".repeat(MAX_TEXT + 1))),
        TooLarge
    );
    // No base64, and base64 of "<svg/>".
    for picture in ["<b>", "PHN2Zy8+"] {
        let mut v = person().json();
        v["screenshot"] = json!(picture);
        let got = Report::read(v.to_string().as_bytes());
        assert_eq!(got, Err(Invalid("its screenshot")), "{picture}");
    }
    assert_eq!(Report::read(b"[]"), Err(Invalid("not an object")));
    assert_eq!(Report::read(&[0xff]), Err(Invalid("not JSON")));
}

#[test]
fn codes_can_be_read_aloud() {
    for n in [0, 1 << 96, 77 << 100, u128::MAX] {
        let c = code(&n.to_be_bytes());
        assert!(is_code(&c), "{c}");
    }
    for bad in [
        "AX-7K2", "AX-7K2MM", "ax-7K2M", "AX-7K2O", "AX-7K2U", "AX-....", "",
    ] {
        assert!(!is_code(bad), "{bad}");
    }
}

#[test]
fn the_lists_have_other() {
    assert!(problems().contains(&"other") && areas().contains(&"other"));
}
