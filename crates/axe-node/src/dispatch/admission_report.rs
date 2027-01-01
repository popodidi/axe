//! Non-blocking admission reporter for the node loop.
//!
//! `POST /api/dispatcher/admission` runs on a dedicated background thread so a
//! silent network outage never stalls the dispatcher or service supervision
//! loop. Pending reports coalesce to the latest snapshot (preserving any
//! unsent node sample), consecutive failures back off quietly, and replies
//! update `server_drain` and `stt_model` as soon as they arrive.

use std::sync::{Arc, Condvar, Mutex};
use std::thread::JoinHandle;
use std::time::{Duration, Instant};

use serde_json::Value;

use crate::client::Client;
use crate::node_link::{set_drain, ServerDrain};
use crate::stt::Stt;

/// Per-attempt timeout for `POST /api/dispatcher/admission`.
const ADMISSION_TIMEOUT: Duration = Duration::from_secs(15);

/// Shortest and longest retry backoff after consecutive failed reports.
const MIN_BACKOFF_SECS: u64 = 2;
const MAX_BACKOFF_SECS: u64 = 15;

/// Snapshot of the reporter's state, read by the dispatcher loop to decide
/// whether to retry or defer during an outage.
#[derive(Debug, Clone, Copy)]
pub(super) struct Status {
    pub last_ok: Option<bool>,
    pub in_flight: bool,
    pub has_pending: bool,
    pub retry_after: Option<Instant>,
}

#[derive(Default)]
struct Shared {
    pending: Option<Value>,
    closed: bool,
    queued_gen: u64,
    done_gen: u64,
    in_flight: bool,
    last_ok: Option<bool>,
    fail_streak: u32,
    retry_after: Option<Instant>,
}

/// Background worker that sends `POST /api/dispatcher/admission` off the main
/// dispatcher loop.
pub(super) struct AdmissionReporter {
    shared: Arc<(Mutex<Shared>, Condvar)>,
    handle: Option<JoinHandle<()>>,
}

impl AdmissionReporter {
    pub(super) fn new(client: Client, server_drain: Arc<Mutex<ServerDrain>>, stt: Stt) -> Self {
        Self::with_timeout(client, server_drain, stt, ADMISSION_TIMEOUT)
    }

    fn with_timeout(
        client: Client,
        server_drain: Arc<Mutex<ServerDrain>>,
        stt: Stt,
        timeout: Duration,
    ) -> Self {
        let shared = Arc::new((Mutex::new(Shared::default()), Condvar::new()));
        let bg = Arc::clone(&shared);
        let handle = std::thread::Builder::new()
            .name("admission-report".into())
            .spawn(move || worker(bg, client, server_drain, stt, timeout))
            .expect("spawn admission-report thread");
        AdmissionReporter {
            shared,
            handle: Some(handle),
        }
    }

    /// Returns the worker's current status without blocking.
    pub(super) fn status(&self) -> Status {
        let s = self.shared.0.lock().unwrap();
        Status {
            last_ok: s.last_ok,
            in_flight: s.in_flight,
            has_pending: s.pending.is_some(),
            retry_after: s.retry_after,
        }
    }

    /// Queues `body` for sending, coalescing over any unsent pending report
    /// while preserving an unsent `"sample"` field.
    pub(super) fn submit(&self, mut body: Value) {
        let (lock, cvar) = &*self.shared;
        let mut s = lock.lock().unwrap();
        if s.closed {
            return;
        }
        if body.get("sample").is_none() {
            if let Some(sample) = s.pending.as_ref().and_then(|p| p.get("sample")).cloned() {
                if let Some(obj) = body.as_object_mut() {
                    obj.insert("sample".into(), sample);
                }
            }
        }
        s.pending = Some(body);
        s.queued_gen = s.queued_gen.wrapping_add(1);
        cvar.notify_one();
    }

    /// Waits up to `limit` for all queued reports to finish sending and apply
    /// their replies (`server_drain`, `stt_model`).
    pub(super) fn flush(&self, limit: Duration) {
        let target = {
            let s = self.shared.0.lock().unwrap();
            if s.closed || (!s.in_flight && s.pending.is_none()) {
                return;
            }
            s.queued_gen
        };
        let end = Instant::now() + limit;
        loop {
            {
                let s = self.shared.0.lock().unwrap();
                if s.closed
                    || (!s.in_flight
                        && s.pending.is_none()
                        && s.done_gen.wrapping_sub(target) < u64::MAX / 2)
                {
                    return;
                }
            }
            if Instant::now() >= end {
                return;
            }
            std::thread::sleep(Duration::from_millis(10));
        }
    }

    /// Signals the background thread to stop and joins it when idle (or if an
    /// in-flight request finishes within a brief window).
    pub(super) fn close(&mut self) {
        let (lock, cvar) = &*self.shared;
        {
            let mut s = lock.lock().unwrap();
            s.closed = true;
            s.pending = None;
            cvar.notify_all();
        }
        let Some(handle) = self.handle.take() else {
            return;
        };
        // Avoid stalling shutdown on an in-flight request to a silent server.
        let end = Instant::now() + Duration::from_millis(200);
        loop {
            if !self.shared.0.lock().unwrap().in_flight {
                let _ = handle.join();
                return;
            }
            if Instant::now() >= end {
                return;
            }
            std::thread::sleep(Duration::from_millis(10));
        }
    }
}

impl Drop for AdmissionReporter {
    fn drop(&mut self) {
        self.close();
    }
}

fn worker(
    shared: Arc<(Mutex<Shared>, Condvar)>,
    client: Client,
    server_drain: Arc<Mutex<ServerDrain>>,
    stt: Stt,
    timeout: Duration,
) {
    let (lock, cvar) = &*shared;
    let mut had_ok = false;
    let mut streak_warned = false;
    loop {
        let (body, gen) = {
            let mut s = lock.lock().unwrap();
            while s.pending.is_none() && !s.closed {
                s = cvar.wait(s).unwrap();
            }
            if s.closed {
                return;
            }
            let body = s.pending.take().unwrap();
            s.in_flight = true;
            (body, s.queued_gen)
        };

        let sent =
            client.send_timeout::<Value>("POST", "/api/dispatcher/admission", body, Some(timeout));

        // Apply reply state before advancing `done_gen` so `flush()` callers
        // observe updated drain and STT settings immediately. Skip side
        // effects if `close()` already detached this worker.
        if let Ok(v) = &sent {
            if !lock.lock().unwrap().closed {
                set_drain(&server_drain, ServerDrain::of(v));
                if let Some(m) = v.get("stt_model") {
                    stt.set_configured(m.as_str().map(String::from));
                }
            }
        }

        let mut s = lock.lock().unwrap();
        s.in_flight = false;
        s.done_gen = gen;
        match sent {
            Ok(_) => {
                had_ok = true;
                streak_warned = false;
                s.last_ok = Some(true);
                s.fail_streak = 0;
                s.retry_after = None;
            }
            Err(e) => {
                // Log the first failure of a streak only, so an unreachable
                // server cannot flood the journal.
                if had_ok && !streak_warned {
                    axe_core::warn!("axe node: admission report failed: {e:#}");
                    streak_warned = true;
                }
                s.last_ok = Some(false);
                s.fail_streak = s.fail_streak.saturating_add(1);
                let shift = (s.fail_streak - 1).min(3);
                let backoff = (MIN_BACKOFF_SECS << shift).min(MAX_BACKOFF_SECS);
                s.retry_after = Some(Instant::now() + Duration::from_secs(backoff));
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    use std::io::{Read, Write};
    use std::net::TcpListener;
    use std::sync::mpsc;

    fn read_http_body(stream: &mut std::net::TcpStream) -> Value {
        let mut buf = Vec::new();
        let mut tmp = [0u8; 4096];
        let mut header_end = None;
        let mut content_len = 0usize;
        loop {
            let n = stream.read(&mut tmp).unwrap();
            assert!(n > 0, "unexpected EOF");
            buf.extend_from_slice(&tmp[..n]);
            if header_end.is_none() {
                if let Some(pos) = buf.windows(4).position(|w| w == b"\r\n\r\n") {
                    header_end = Some(pos + 4);
                    let headers = String::from_utf8_lossy(&buf[..pos]);
                    for line in headers.lines() {
                        if let Some((k, v)) = line.split_once(':') {
                            if k.eq_ignore_ascii_case("content-length") {
                                content_len = v.trim().parse().unwrap();
                            }
                        }
                    }
                }
            }
            if let Some(end) = header_end {
                if buf.len() >= end + content_len {
                    return serde_json::from_slice(&buf[end..end + content_len]).unwrap();
                }
            }
        }
    }

    fn write_json_ok(stream: &mut std::net::TcpStream, body: &Value) {
        let bytes = serde_json::to_vec(body).unwrap();
        let resp = format!(
            "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
            bytes.len()
        );
        stream.write_all(resp.as_bytes()).unwrap();
        stream.write_all(&bytes).unwrap();
        stream.flush().unwrap();
    }

    #[test]
    fn delivers_drain_and_stt_model_and_coalesces_preserving_sample() {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let addr = listener.local_addr().unwrap();
        let (got_tx, got_rx) = mpsc::channel::<Value>();
        let (release_tx, release_rx) = mpsc::channel::<()>();

        let srv = std::thread::spawn(move || {
            // Request 1: hold until the test enqueues two coalesced updates.
            let (mut s1, _) = listener.accept().unwrap();
            let b1 = read_http_body(&mut s1);
            got_tx.send(b1).unwrap();
            release_rx.recv().unwrap();
            write_json_ok(
                &mut s1,
                &json!({
                    "ok": true,
                    "drain": {"draining": true, "stop_services": true},
                    "stt_model": "tiny"
                }),
            );

            // Request 2: coalesced report.
            let (mut s2, _) = listener.accept().unwrap();
            let b2 = read_http_body(&mut s2);
            got_tx.send(b2).unwrap();
            write_json_ok(
                &mut s2,
                &json!({
                    "ok": true,
                    "drain": {"draining": false, "stop_services": false},
                    "stt_model": "base"
                }),
            );
        });

        let client = Client::at(format!("http://{addr}"), "test".into()).anonymous();
        let drain = Arc::new(Mutex::new(ServerDrain::default()));
        let stt = Stt::new(None);
        let mut reporter = AdmissionReporter::with_timeout(
            client,
            Arc::clone(&drain),
            stt.clone(),
            Duration::from_secs(5),
        );

        reporter.submit(json!({"seq": 1}));
        let r1 = got_rx.recv_timeout(Duration::from_secs(5)).unwrap();
        assert_eq!(r1["seq"], 1);

        // While request 1 is in flight, enqueue a sample report then a newer
        // status report without a sample; they must coalesce and keep the sample.
        reporter.submit(json!({"seq": 2, "sample": {"cpu": 42}}));
        reporter.submit(json!({"seq": 3}));
        release_tx.send(()).unwrap();

        let r2 = got_rx.recv_timeout(Duration::from_secs(5)).unwrap();
        assert_eq!(r2["seq"], 3);
        assert_eq!(r2["sample"], json!({"cpu": 42}));

        reporter.flush(Duration::from_secs(5));
        assert_eq!(
            *drain.lock().unwrap(),
            ServerDrain {
                draining: false,
                stop_services: false
            }
        );
        assert_eq!(stt.report()["configured"], "base");
        assert_eq!(reporter.status().last_ok, Some(true));
        reporter.close();
        srv.join().unwrap();
    }

    #[test]
    fn silent_server_does_not_block_submit_or_close() {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let addr = listener.local_addr().unwrap();
        let (done_tx, done_rx) = mpsc::channel::<()>();

        // Accept TCP connection and stay silent until test finishes.
        let srv = std::thread::spawn(move || {
            let (_s, _) = listener.accept().unwrap();
            let _ = done_rx.recv();
        });

        let client = Client::at(format!("http://{addr}"), "test".into()).anonymous();
        let drain = Arc::new(Mutex::new(ServerDrain::default()));
        let stt = Stt::new(None);
        let mut reporter =
            AdmissionReporter::with_timeout(client, drain, stt, Duration::from_secs(10));

        let t0 = Instant::now();
        reporter.submit(json!({"seq": 1}));
        assert!(t0.elapsed() < Duration::from_millis(500));

        // Give the worker a moment to enter the blocking HTTP read.
        std::thread::sleep(Duration::from_millis(50));
        let t1 = Instant::now();
        reporter.close();
        assert!(
            t1.elapsed() < Duration::from_secs(2),
            "close blocked for {:?}",
            t1.elapsed()
        );

        let _ = done_tx.send(());
        srv.join().unwrap();
    }
}
