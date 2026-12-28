//! The server's front on tokio (store doc
//! harvis/docs/decisions/axe-tokio-server.md, P1): a multi-thread runtime
//! built inside [`super::run`], an async accept loop with a connection cap
//! (`[server] max_connections`, 503 + `Retry-After` over it), Hyper 1
//! HTTP/1.1 with a 30 s head timeout and keep-alive for clients that ask
//! for it ([`keep_alive`]), and an Axum 0.8 router.
//! `/healthz` and `/metrics` are Axum routes; every other request falls
//! back to the synchronous [`serve`] on a blocking thread: the API on a
//! pool capped at [`BLOCKING_THREADS`] (503 after a 5 s wait for a slot),
//! long polls and other waits on another party on a thread of their own
//! ([`waits`]).
//!
//! Transfers (P5): a blob, a signed link, the backup, a doc export or a
//! Telegram attachment leaves the handler as a tail that [`pump`] sends a
//! chunk at a time, reading each on a blocking thread only once the
//! response has room; a blob upload's body is spooled the same way
//! ([`spool`]). A client that reads or sends slowly holds no thread.
//!
//! Event streams (`GET /api/stream`) run on the runtime itself ([`events`]):
//! no thread per client.
//!
//! Tunnels (P3): every request is classified by its `Host` on its own, so
//! one kept-alive connection may carry portal and tunnel requests in turn.
//! A tunnel host's requests and the node's dial-back go to the tunnel
//! service ([`tunnel_proxy`]), everything else to the router. Upgrades
//! (a tunnelled WebSocket, the dial-back) leave Hyper for the tunnel
//! service's splice; a tunnelled WebSocket keeps its connection's slot
//! ([`Held`]), the dial-back's leaves the cap, as before tokio.
//!
//! The node's control WebSocket (P4) is upgraded the same way on any
//! portal connection and runs on the runtime ([`node_link`]); it keeps its
//! connection's slot. So does a chat WebSocket (P6, [`chat_hub`]).
use axe_core::telemetry::names::StreamKind;
use std::convert::Infallible;
use std::future::Future;
use std::io::{Read, Write};
use std::net::SocketAddr;
use std::pin::Pin;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::task::{Context as TaskContext, Poll};
use std::time::{Duration, Instant};

use anyhow::{Context, Result};
use axum::body::Body;
use axum::extract::State as Shared;
use axum::routing::any;
use axum::Router;
use bytes::Bytes;
use futures_util::StreamExt;
use http_body::Frame;
use http_body_util::BodyExt;
use hyper::server::conn::http1;
use hyper_util::rt::{TokioIo, TokioTimer};
use tokio::net::{TcpListener, TcpStream};
use tokio::runtime::Handle;
use tokio::sync::{mpsc, oneshot, watch, OwnedSemaphorePermit, Semaphore};

use crate::blob;
use crate::hosts::HostKind;

use super::{access, chat_hub, node_link, tunnel_proxy, tunnel_sessions};
use super::{
    allowed, bearer_credential, body_limit, error, error_response, gate, parse_target,
    private_read, protocol_gate, serve, signed_in, write_head, write_response, Request, State,
    ANON_BODY_TIMEOUT, IO_TIMEOUT, KEEPALIVE, MAX_ANON_BODY_BYTES, MAX_HEADER_BYTES,
};

/// Threads of the blocking pool, and requests that may run on it at once.
const BLOCKING_THREADS: usize = 64;
/// Pending connections the kernel queues before the accept loop takes them.
const BACKLOG: i32 = 1024;
/// How long a request waits for a blocking-pool slot before its 503.
const BLOCKING_WAIT: Duration = Duration::from_secs(5);
/// How long a stopping server waits for open connections to finish.
const DRAIN: Duration = Duration::from_secs(5);
/// The runtime canary's period (`axe_runtime_lag_seconds`).
const TICK: Duration = Duration::from_millis(100);
/// Response bytes a handler buffers before it hands them to Hyper.
const CHUNK: usize = 64 * 1024;
/// Chunks in flight between a handler and Hyper.
const CHUNKS: usize = 4;
/// Most header lines a request may have.
const MAX_HEADERS: usize = 256;

/// Builds the runtime (`[server] workers` threads, else one per core) and
/// serves `listener` on it until `st.stop`; then drains open connections
/// for up to [`DRAIN`].
pub(super) fn run(
    st: Arc<State>,
    listener: std::net::TcpListener,
    ready: Option<std::sync::mpsc::Sender<SocketAddr>>,
    workers: Option<usize>,
) -> Result<()> {
    let local = listener.local_addr()?;
    listener.set_nonblocking(true)?;
    // std listens with a backlog of 128: a burst of more connects (200
    // tunnel GETs at once, task 3263) overflows it and a dropped SYN costs
    // its client a 1 s retransmit. Listen again with tokio's 1024.
    socket2::SockRef::from(&listener).listen(BACKLOG)?;
    let mut builder = tokio::runtime::Builder::new_multi_thread();
    builder
        .enable_all()
        .thread_name("axe-runtime")
        .max_blocking_threads(BLOCKING_THREADS);
    if let Some(n) = workers {
        builder.worker_threads(n);
    }
    let rt = builder.build().context("start the async runtime")?;
    let result = rt.block_on(async move {
        let listener = TcpListener::from_std(listener)?;
        if let Some(ready) = ready {
            let _ = ready.send(local);
        }
        accept(st, listener).await
    });
    // Blocking work already started is never waited for past this: a
    // stream's thread notices the stop flag on its own.
    rt.shutdown_timeout(Duration::from_secs(1));
    result
}

/// What every request handler shares.
#[derive(Clone)]
struct Ctx {
    st: Arc<State>,
    /// Slots of the blocking pool ([`blocking`]).
    pool: Arc<Semaphore>,
    /// Turns `true` once the server stops (event streams end then).
    stop: watch::Receiver<bool>,
}

async fn accept(st: Arc<State>, listener: TcpListener) -> Result<()> {
    let (stop_tx, stop_rx) = watch::channel(false);
    tokio::spawn(canary(Arc::clone(&st), stop_tx));
    let cap = st.max_connections;
    let conns = Arc::new(Semaphore::new(cap));
    let ctx = Ctx {
        st: Arc::clone(&st),
        pool: Arc::new(Semaphore::new(BLOCKING_THREADS)),
        stop: stop_rx.clone(),
    };
    let app = router(ctx);
    let mut stop = stop_rx.clone();
    loop {
        let (stream, _) = tokio::select! {
            _ = stopped(&mut stop) => break,
            accepted = listener.accept() => match accepted {
                Ok(c) => c,
                Err(e) => {
                    // Out of descriptors and the like: back off, never exit.
                    axe_core::warn!("axe server: accept: {e}");
                    tokio::time::sleep(Duration::from_millis(50)).await;
                    continue;
                }
            },
        };
        let Ok(permit) = Arc::clone(&conns).try_acquire_owned() else {
            st.metrics.connection_rejected();
            reject_busy(stream);
            continue;
        };
        let open = Open::new(&st);
        tokio::spawn(connection(
            Arc::clone(&st),
            app.clone(),
            stream,
            (open, permit),
            stop_rx.clone(),
        ));
    }
    drop(listener);
    let all = u32::try_from(cap).unwrap_or(u32::MAX);
    if tokio::time::timeout(DRAIN, conns.acquire_many(all))
        .await
        .is_err()
    {
        axe_core::info!(
            "axe server: stopped with {} connections still open",
            st.connections.load(Ordering::SeqCst)
        );
    }
    Ok(())
}

/// Returns once the server stops (the watch holds no borrow after).
pub(super) async fn stopped(stop: &mut watch::Receiver<bool>) {
    let _ = stop.wait_for(|s| *s).await;
}

/// One open connection, in `axe_connections` while it lives.
struct Open(Arc<State>);

impl Open {
    fn new(st: &Arc<State>) -> Open {
        st.connections.fetch_add(1, Ordering::SeqCst);
        Open(Arc::clone(st))
    }
}

impl Drop for Open {
    fn drop(&mut self) {
        self.0.connections.fetch_sub(1, Ordering::SeqCst);
    }
}

/// Answers a connection over the cap with a minimal 503 and closes it,
/// never waiting: the request bytes already received are read first so
/// that closing does not reset the connection before the client reads the
/// reply, which fits an empty send buffer.
fn reject_busy(stream: TcpStream) {
    const BUSY: &[u8] = b"HTTP/1.1 503 Service Unavailable\r\nRetry-After: 1\r\nContent-Type: text/plain; charset=utf-8\r\nContent-Length: 34\r\nConnection: close\r\n\r\nserver busy: too many connections\n";
    let mut buf = [0u8; 4096];
    for _ in 0..16 {
        match stream.try_read(&mut buf) {
            Ok(n) if n > 0 => {}
            _ => break,
        }
    }
    let _ = stream.try_write(BUSY);
    let _ = socket2::SockRef::from(&stream).shutdown(std::net::Shutdown::Write);
}

/// The runtime's canary: a tick every [`TICK`] that records how late it
/// fired (a blocked worker delays it) with the runtime's stable counters,
/// and turns `st.stop` into the `stop` signal.
async fn canary(st: Arc<State>, stop: watch::Sender<bool>) {
    let mut next = tokio::time::Instant::now() + TICK;
    loop {
        tokio::time::sleep_until(next).await;
        let lag = tokio::time::Instant::now().saturating_duration_since(next);
        let m = Handle::current().metrics();
        st.metrics.runtime_tick(
            lag,
            m.num_alive_tasks(),
            m.global_queue_depth(),
            m.num_workers(),
        );
        if st.stop.load(Ordering::SeqCst) {
            let _ = stop.send(true);
            return;
        }
        next = tokio::time::Instant::now() + TICK;
    }
}

/// A connection's slot (`axe_connections` and its cap permit), in each of
/// its requests' extensions: a tunnelled WebSocket, which outlives
/// Hyper's hold on the connection, keeps it.
#[derive(Clone)]
pub(super) struct Held {
    _slot: Arc<(Open, OwnedSemaphorePermit)>,
}

/// Serves one accepted connection on Hyper, which closes it gracefully once
/// the server stops.
async fn connection(
    st: Arc<State>,
    app: Router,
    stream: TcpStream,
    slot: (Open, OwnedSemaphorePermit),
    mut stop: watch::Receiver<bool>,
) {
    let tcp = Arc::new(stream);
    let peer = Peer(Arc::clone(&tcp), Arc::default());
    let sock = Sock::new(tcp, Arc::clone(&peer.1));
    let held = Held {
        _slot: Arc::new(slot),
    };
    let tunnels = stop.clone();
    let svc = hyper::service::service_fn(move |mut req: http::Request<hyper::body::Incoming>| {
        let close = !keep_alive(req.headers());
        req.extensions_mut().insert(peer.clone());
        req.extensions_mut().insert(held.clone());
        let app = app.clone();
        let st = Arc::clone(&st);
        let stop = tunnels.clone();
        async move {
            let refused = access::open_refusal(&st, req.method(), req.uri(), req.headers());
            let mut resp = if let Some(resp) = refused {
                let start = Instant::now();
                st.metrics
                    .observe("OTHER", "unknown", resp.status, start, 0.0);
                buffered(move |w| write_response(w, &resp, None)).await
            } else {
                match tunnel_proxy::route(&st, &req) {
                    Some(route) => tunnel_proxy::serve(st, req, route, stop).await,
                    None if node_link::is_link(&st, &req) => node_link::serve(st, req, stop).await,
                    None if chat_hub::is_chat(&st, &req) => chat_hub::serve(st, req, stop).await,
                    None if tunnel_sessions::is_dial(&st, &req) => {
                        tunnel_sessions::serve(st, req, stop).await
                    }
                    None => tower::ServiceExt::oneshot(app, req).await?,
                }
            };
            if close && resp.status() != http::StatusCode::SWITCHING_PROTOCOLS {
                resp.headers_mut().insert(
                    http::header::CONNECTION,
                    http::HeaderValue::from_static("close"),
                );
            }
            Ok::<_, Infallible>(resp)
        }
    });
    let conn = http1::Builder::new()
        .timer(TokioTimer::new())
        .header_read_timeout(IO_TIMEOUT)
        .keep_alive(true)
        // A client that sends its request and hangs up still has it served
        // to the end, as before tokio: its write lands, only the response
        // is lost. A stream to a client that left ends on its next write.
        .half_close(true)
        // Header names as the server always wrote them (`Content-Type`).
        .title_case_headers(true)
        .max_buf_size(MAX_HEADER_BYTES)
        .max_headers(MAX_HEADERS)
        .serve_connection(TokioIo::new(sock), svc)
        .with_upgrades();
    tokio::pin!(conn);
    tokio::select! {
        _ = conn.as_mut() => {}
        _ = stopped(&mut stop) => {
            conn.as_mut().graceful_shutdown();
            let _ = conn.await;
        }
    }
}

/// Whether the client asked to keep the connection (`Connection:
/// keep-alive`, as browsers send). Others get one response, then the
/// connection closes, as every response did before tokio: a client that
/// reads to the end of the stream keeps working.
fn keep_alive(headers: &http::HeaderMap) -> bool {
    headers
        .get_all(http::header::CONNECTION)
        .iter()
        .filter_map(|v| v.to_str().ok())
        .flat_map(|v| v.split(','))
        .any(|t| t.trim().eq_ignore_ascii_case("keep-alive"))
}

fn router(ctx: Ctx) -> Router {
    Router::new()
        .route("/healthz", any(healthz))
        .route("/metrics", any(metrics))
        .fallback(legacy)
        .with_state(ctx)
}

/// `GET /healthz`: answered on the runtime, so probes pass while the
/// blocking pool is busy. Anything else there is [`legacy`]'s.
async fn healthz(ctx: Shared<Ctx>, req: axum::extract::Request) -> axum::response::Response {
    if req.method() != http::Method::GET || !probe_host(&ctx.st, &req) {
        return legacy(ctx, req).await;
    }
    let start = Instant::now();
    // No await until the observation: one poll, one thread.
    let cpu = crate::metrics::thread_cpu_seconds();
    let cors = cors(&ctx.st, &req);
    let resp = super::ok(200, &serde_json::json!({ "ok": true })).expect("json");
    let used = (crate::metrics::thread_cpu_seconds() - cpu).max(0.0);
    ctx.st.metrics.observe("GET", "/healthz", 200, start, used);
    buffered(|w| write_response(w, &resp, cors.as_deref())).await
}

/// `GET /metrics` while `[metrics] enabled`: answered on the runtime, so a
/// scrape gets through while the blocking pool is busy.
async fn metrics(ctx: Shared<Ctx>, req: axum::extract::Request) -> axum::response::Response {
    if req.method() != http::Method::GET
        || !ctx.st.cfg.metrics.enabled
        || !probe_host(&ctx.st, &req)
    {
        return legacy(ctx, req).await;
    }
    let start = Instant::now();
    // No await until the observation: one poll, one thread.
    let cpu = crate::metrics::thread_cpu_seconds();
    let cors = cors(&ctx.st, &req);
    let st = &ctx.st;
    let mut body = st.metrics.render(
        st.connections.load(Ordering::SeqCst),
        st.tunnel_slots.in_flight() + st.session_slots.in_flight(),
    );
    body.push_str(&crate::metrics::Metrics::render_threads());
    body.push_str(&st.changes.hub.render());
    if let Some(g) = &st.telegram {
        body.push_str(&g.render_poll_age());
    }
    let used = (crate::metrics::thread_cpu_seconds() - cpu).max(0.0);
    st.metrics.observe("GET", "/metrics", 200, start, used);
    buffered(|w| {
        write_head(
            w,
            200,
            "text/plain; version=0.0.4; charset=utf-8",
            Some(body.len()),
            cors.as_deref(),
            "",
        )?;
        w.write_all(body.as_bytes())
    })
    .await
}

/// A host probes answer on: any but the blob site (signed links only) and
/// an open tunnel's (the tunnelled app), as [`serve`] decides.
fn probe_host(st: &State, req: &axum::extract::Request) -> bool {
    let host = req
        .headers()
        .get(http::header::HOST)
        .and_then(|h| h.to_str().ok());
    match st.hosts.as_ref().map(|h| h.classify(host)) {
        Some(HostKind::Blob) => false,
        Some(HostKind::Tunnel(_)) => !st.tunnels_on,
        _ => true,
    }
}

/// The `Origin` a read may answer to (`[server] cors_origins`).
fn cors(st: &State, req: &axum::extract::Request) -> Option<String> {
    let origin = req
        .headers()
        .get(http::header::ORIGIN)
        .and_then(|o| o.to_str().ok());
    cors_of(st, origin)
}

fn cors_of(st: &State, origin: Option<&str>) -> Option<String> {
    origin
        .filter(|o| st.cfg.server.cors_origins.iter().any(|c| c == o))
        .map(str::to_string)
}

/// A response written by `write` (the server's own head and body format).
pub(super) async fn buffered(
    write: impl FnOnce(&mut dyn Write) -> std::io::Result<()>,
) -> axum::response::Response {
    let mut out = Vec::new();
    if write(&mut out).is_err() {
        return internal("could not write the response");
    }
    let (tx, rx) = mpsc::channel(1);
    let _ = tx.try_send(Bytes::from(out));
    drop(tx);
    respond(rx).await
}

/// Every other request: read into a [`Request`] and answered by [`serve`]
/// on a blocking thread, its response streamed back through [`respond`].
/// It runs as a task of its own, so a client that sends its request and
/// hangs up (Hyper then drops this future) still has it served to the end:
/// its write lands, only the response is lost.
async fn legacy(ctx: Shared<Ctx>, req: axum::extract::Request) -> axum::response::Response {
    tokio::spawn(answer(ctx, req))
        .await
        .unwrap_or_else(|_| internal("the request handler failed"))
}

async fn answer(Shared(ctx): Shared<Ctx>, req: axum::extract::Request) -> axum::response::Response {
    let start = Instant::now();
    let st = Arc::clone(&ctx.st);
    let (parts, body) = req.into_parts();
    let mut r = request_of(&parts);
    // Whether a stream is served here is a credential check: off the
    // runtime ([`checked`]), and only for the routes that stream.
    let mut here = false;
    if r.method == "GET"
        && (r.path == ["api", "stream"]
            || (r.path.len() == 5
                && r.path[0] == "api"
                && r.path[1] == "rc"
                && r.path[2] == "clients"
                && r.path[4] == "watch"))
    {
        (here, r) = match checked(&st, r, streams_here).await {
            Ok(v) => v,
            Err(_) => return internal("the request handler failed"),
        };
    }
    if here && r.path == ["api", "stream"] {
        let stop = access::stream_stop(&st, &r, ctx.stop.clone());
        let peer = parts.extensions.get::<Peer>().map(|p| Arc::clone(&p.0));
        st.metrics
            .observe("GET", crate::metrics::route(&r.path), 200, start, 0.0);
        let origin = r.headers.get("origin").map(String::as_str);
        return events(Arc::clone(&st), stop, peer, cors_of(&st, origin));
    }
    if here {
        let peer = parts.extensions.get::<Peer>().map(|p| Arc::clone(&p.0));
        let origin = r.headers.get("origin").map(String::as_str);
        let cors = cors_of(&st, origin);
        let stop = access::stream_stop(&st, &r, ctx.stop.clone());
        return rc_watch(st, r, stop, peer, cors, start).await;
    }
    let fail = |status: u16, msg: &str| {
        st.metrics.observe("OTHER", "unknown", status, start, 0.0);
        let resp = error(status, msg);
        buffered(move |w| write_response(w, &resp, None))
    };
    let length = match parts.headers.get(http::header::CONTENT_LENGTH) {
        None => None,
        Some(v) => match v.to_str().ok().and_then(|v| v.trim().parse::<usize>().ok()) {
            Some(n) => Some(n),
            None => return fail(400, "invalid content-length").await,
        },
    };
    // A blob upload's body is spooled after its checks ([`spool`]).
    let mut upload = None;
    match length {
        Some(len) if r.method == "POST" && r.path == ["api", "blobs"] => {
            r.streamed = Some(len as u64);
            upload = Some(body);
        }
        Some(len) => {
            // Only an authorized request may send more than the anonymous
            // limit, so only then is its credential looked up ([`checked`]).
            if len > body_limit(&r.method, &r.path, false) {
                let authorized;
                (authorized, r) =
                    match checked(&st, r, |st, r| bearer_credential(st, &r.headers)).await {
                        Ok(v) => v,
                        Err(_) => return internal("the request handler failed"),
                    };
                if len > body_limit(&r.method, &r.path, authorized) {
                    return fail(413, "request body too large").await;
                }
            }
            // Nothing past the anonymous limit is kept in memory for a
            // request with no credential.
            let large = len > MAX_ANON_BODY_BYTES;
            if large {
                let refused;
                (refused, r) = match checked(&st, r, anonymous_refusal).await {
                    Ok(v) => v,
                    Err(_) => return internal("the request handler failed"),
                };
                if let Some((status, why)) = refused {
                    let _ = tokio::time::timeout(ANON_BODY_TIMEOUT, discard(body)).await;
                    return fail(status, why).await;
                }
            }
            let mut read = std::pin::pin!(http_body_util::Limited::new(body, len).collect());
            let got = if large {
                read.await
            } else {
                match tokio::time::timeout(ANON_BODY_TIMEOUT, &mut read).await {
                    Ok(got) => got,
                    // A slow client: only one with a credential gets longer.
                    Err(_) => {
                        let known;
                        (known, r) = match checked(&st, r, signed_in).await {
                            Ok(v) => v,
                            Err(_) => return internal("the request handler failed"),
                        };
                        if !known {
                            return fail(408, "request body timed out").await;
                        }
                        read.await
                    }
                }
            };
            // The body may have taken long: the gate looks the credential up
            // again, so one revoked meanwhile is refused.
            r.auth = Default::default();
            match got {
                Ok(b) => r.body = b.to_bytes().to_vec(),
                _ => return fail(400, "truncated body").await,
            }
            if r.body.len() != len {
                return fail(400, "truncated body").await;
            }
        }
        None if parts.headers.contains_key(http::header::TRANSFER_ENCODING) => {
            return fail(411, "content-length required").await
        }
        None => {}
    }
    if let Some(matched) = rc_unary_op(&r) {
        let here;
        (here, r) = match checked(&st, r, streams_here).await {
            Ok(v) => v,
            Err(_) => return internal("the request handler failed"),
        };
        if here {
            let peer = parts.extensions.get::<Peer>().map(|p| Arc::clone(&p.0));
            let origin = r.headers.get("origin").map(String::as_str);
            let cors = cors_of(&st, origin);
            let stop = access::stream_stop(&st, &r, ctx.stop.clone());
            return rc_unary(st, r, matched, stop, peer, cors, start).await;
        }
    }
    let (tx, rx) = mpsc::channel(CHUNKS);
    let (accepted_tx, accepted) = oneshot::channel();
    let rt = Handle::current();
    let method = r.method.clone();
    let route = crate::metrics::route(&r.path);
    let job = {
        let st = Arc::clone(&st);
        move || {
            let mut w = ChannelWriter::new(tx, rt.clone());
            if let Err(e) = serve(&st, &r, &mut w, start) {
                if w.sent == 0 && w.buf.is_empty() {
                    let _ = write_response(&mut w, &error_response(&e), None);
                }
            }
            let _ = w.flush();
            // What the handler left: an upload to spool, or a body to send.
            match (w.upload, w.tail) {
                (Some(up), _) => {
                    let _ = accepted_tx.send((up, w.tx));
                }
                (None, Some(tail)) => {
                    rt.spawn(pump(st, w.tx, tail));
                }
                (None, None) => {}
            }
        }
    };
    if waits(&parts) {
        let spawned = std::thread::Builder::new()
            .name("axe-wait".into())
            .spawn(job);
        if spawned.is_err() {
            return busy(&st, start).await;
        }
    } else if blocking(&ctx, job).await.is_err() {
        return busy(&st, start).await;
    }
    if let Some(body) = upload {
        // The checks either accepted the upload or answered already.
        if let Ok((up, tx)) = accepted.await {
            let resp = super::blob_stored(&st, spool(&st, body, up).await);
            st.metrics.observe(&method, route, resp.status, start, 0.0);
            let mut out = Vec::new();
            if write_response(&mut out, &resp, None).is_ok() {
                let _ = tx.send(Bytes::from(out)).await;
            }
        }
    }
    respond(rx).await
}

/// Runs `f` on a blocking-pool thread, counted in `axe_blocking_in_flight`
/// while it runs: one short piece of a transfer (a chunk read or written).
async fn hop<T: Send + 'static>(
    st: &Arc<State>,
    f: impl FnOnce() -> T + Send + 'static,
) -> Result<T, tokio::task::JoinError> {
    let st = Arc::clone(st);
    tokio::task::spawn_blocking(move || {
        st.metrics.blocking_running(true);
        let out = f();
        st.metrics.blocking_running(false);
        out
    })
    .await
}

/// Sends `tail` as the rest of a response: each chunk is read on a
/// blocking thread only once the body has room for it, so a client that
/// stops reading holds a parked task, no thread. A client that takes no
/// chunk for the I/O timeout, or leaves, ends the response early (Hyper
/// then closes the connection), as a socket write would.
async fn pump(st: Arc<State>, tx: mpsc::Sender<Bytes>, tail: super::Tail) {
    let super::Tail {
        mut body,
        skip,
        mut len,
    } = tail;
    if skip > 0 {
        let skipped = hop(&st, move || {
            let n = std::io::copy(&mut (&mut body).take(skip), &mut std::io::sink());
            (body, n)
        })
        .await;
        match skipped {
            Ok((b, Ok(n))) if n == skip => body = b,
            Ok((_, Ok(n))) => {
                axe_core::warn!("axe server: body ended at byte {n} before {skip}");
                return;
            }
            Ok((_, Err(e))) => {
                axe_core::warn!("axe server: reading a response body: {e}");
                return;
            }
            Err(_) => return,
        }
    }
    while len > 0 {
        let Ok(Ok(room)) = tokio::time::timeout(IO_TIMEOUT, tx.reserve()).await else {
            return;
        };
        let want = len.min(CHUNK as u64) as usize;
        let read = hop(&st, move || {
            let mut buf = vec![0u8; want];
            let mut n = 0;
            while n < want {
                match body.read(&mut buf[n..]) {
                    Ok(0) => break,
                    Ok(k) => n += k,
                    Err(e) if e.kind() == std::io::ErrorKind::Interrupted => {}
                    Err(e) => return (body, Err(e)),
                }
            }
            buf.truncate(n);
            (body, Ok(buf))
        })
        .await;
        match read {
            Ok((b, Ok(chunk))) if !chunk.is_empty() => {
                body = b;
                len -= chunk.len() as u64;
                room.send(Bytes::from(chunk));
            }
            Ok((_, Ok(_))) => {
                axe_core::warn!("axe server: a response body ended {len} bytes short");
                return;
            }
            Ok((_, Err(e))) => {
                axe_core::warn!("axe server: reading a response body: {e}");
                return;
            }
            Err(_) => return,
        }
    }
}

/// Stores an upload's request body: each frame is awaited on the runtime
/// (at most the I/O timeout apart) and written on a blocking thread, so a
/// client that sends slowly holds no thread; then the blob is stored.
async fn spool(
    st: &Arc<State>,
    mut body: Body,
    mut up: blob::Upload,
) -> Result<(blob::Meta, bool)> {
    use anyhow::anyhow;
    while up.left() > 0 {
        let data = match tokio::time::timeout(IO_TIMEOUT, body.frame()).await {
            Ok(Some(Ok(f))) => match f.into_data() {
                Ok(d) if !d.is_empty() => d,
                _ => continue,
            },
            Ok(Some(Err(e))) => return Err(anyhow!(e)),
            // `finish` names how much arrived.
            Ok(None) => break,
            Err(_) => return Err(anyhow!("request body timed out")),
        };
        up = hop(st, move || up.write(&data).map(|()| up)).await??;
    }
    let s = Arc::clone(st);
    hop(st, move || s.blobs.finish(up)).await?
}

/// The refusal of a request with no credential whose body is over
/// [`MAX_ANON_BODY_BYTES`]: the gate's 401, or 413 on a route that needs no
/// credential. `None`: it has one.
fn anonymous_refusal(st: &State, r: &Request) -> Option<(u16, &'static str)> {
    if signed_in(st, r) {
        return None;
    }
    Some(match gate(st, r) {
        super::access::Gate::Ok => (413, "request body too large"),
        _ => (401, "unauthorized"),
    })
}

/// Reads a refused body to its end and keeps none of it: a client that is
/// still sending when the connection closes would miss the answer.
async fn discard(mut body: Body) {
    while let Some(Ok(_)) = body.frame().await {}
}

/// Runs `check` on `r` on a blocking thread and hands `r` back with its
/// answer. A credential check reads the DB and may write the token's last
/// use ([`super::access::resolve_token`]): while another writer holds the
/// database that waits on the write connection and SQLite's busy timeout,
/// seconds. On the runtime the wait would hold a worker, and with every
/// worker held nothing is served, `/healthz` included.
async fn checked<T: Send + 'static>(
    st: &Arc<State>,
    r: Request,
    check: fn(&State, &Request) -> T,
) -> Result<(T, Request), tokio::task::JoinError> {
    let s = Arc::clone(st);
    hop(st, move || (check(&s, &r), r)).await
}

/// Runs `job` on the blocking pool once a slot is free, waiting at most
/// [`BLOCKING_WAIT`] for one (`Err`: none came).
async fn blocking(ctx: &Ctx, job: impl FnOnce() + Send + 'static) -> Result<(), ()> {
    let asked = Instant::now();
    let permit =
        match tokio::time::timeout(BLOCKING_WAIT, Arc::clone(&ctx.pool).acquire_owned()).await {
            Ok(Ok(p)) => p,
            _ => {
                ctx.st.metrics.blocking_wait(asked.elapsed(), false);
                return Err(());
            }
        };
    ctx.st.metrics.blocking_wait(asked.elapsed(), true);
    let st = Arc::clone(&ctx.st);
    tokio::task::spawn_blocking(move || {
        /// The slot, held while `job` runs, and `axe_blocking_in_flight`.
        struct Running {
            st: Arc<State>,
            _permit: OwnedSemaphorePermit,
        }
        impl Drop for Running {
            fn drop(&mut self) {
                self.st.metrics.blocking_running(false);
            }
        }
        st.metrics.blocking_running(true);
        let _running = Running {
            st,
            _permit: permit,
        };
        job();
    });
    Ok(())
}

/// The 503 of a request that got no blocking slot in time.
async fn busy(st: &State, start: Instant) -> axum::response::Response {
    st.metrics.observe("OTHER", "unknown", 503, start, 0.0);
    let resp = error(503, "server busy: try again");
    buffered(move |w| {
        write_head(
            w,
            503,
            "application/json",
            Some(resp.body.len()),
            None,
            "Retry-After: 1\r\n",
        )?;
        w.write_all(&resp.body)
    })
    .await
}

/// Requests whose handler waits on another party for long (a form's long
/// poll, the backup's snapshot, an attachment fetched from Telegram): they
/// run on a thread of their own instead of the capped pool. Never while a
/// client reads: their bodies go out as a [`super::Tail`].
fn waits(parts: &http::request::Parts) -> bool {
    let (path, _) = parse_target(parts.uri.path());
    let p: Vec<&str> = path.iter().map(String::as_str).collect();
    let polls = parts.uri.query().is_some_and(|q| {
        q.split('&')
            .any(|kv| kv.starts_with("wait=") && kv != "wait=0")
    });
    matches!(p.as_slice(), ["api", "backup"])
        || (matches!(p.as_slice(), ["api", "forms", _]) && polls)
        || (path.len() >= 6 && private_read(&path) && path[4] == "file")
}

/// The [`Request`] of a Hyper request head (the body is read apart).
pub(super) fn request_of(parts: &http::request::Parts) -> Request {
    let target = parts
        .uri
        .path_and_query()
        .map_or("/", |p| p.as_str())
        .to_string();
    let (path, query) = parse_target(&target);
    let mut headers = std::collections::HashMap::new();
    let mut raw_headers = Vec::with_capacity(parts.headers.len());
    for (name, value) in &parts.headers {
        let value = String::from_utf8_lossy(value.as_bytes()).trim().to_string();
        // As read before: the last of a repeated header wins.
        headers.insert(name.as_str().to_string(), value.clone());
        raw_headers.push((name.as_str().to_string(), value));
    }
    Request {
        method: parts.method.as_str().to_string(),
        target,
        path,
        query,
        headers,
        raw_headers,
        body: Vec::new(),
        streamed: None,
        auth: Default::default(),
    }
}

/// A 500 with a JSON error.
fn internal(msg: &str) -> axum::response::Response {
    let body = serde_json::to_vec(&serde_json::json!({ "error": msg })).unwrap_or_default();
    http::Response::builder()
        .status(500)
        .header(http::header::CONTENT_TYPE, "application/json")
        .header(http::header::CACHE_CONTROL, "no-store")
        .body(Body::from(body))
        .expect("static response")
}

/// The response a handler writes to its [`ChannelWriter`]: its head (the
/// server's own `HTTP/1.1` format) parsed into Hyper's, then the rest of
/// the bytes streamed as the body. `Connection` is Hyper's to set.
async fn respond(mut rx: mpsc::Receiver<Bytes>) -> axum::response::Response {
    let mut head = Vec::new();
    let end = loop {
        match rx.recv().await {
            Some(chunk) => head.extend_from_slice(&chunk),
            None if head.is_empty() => return internal("no response"),
            None => {}
        }
        if let Some(i) = head.windows(4).position(|w| w == b"\r\n\r\n") {
            break i + 4;
        }
        if head.len() > MAX_HEADER_BYTES || rx.is_closed() && rx.is_empty() {
            return internal("malformed response");
        }
    };
    let mut lines = [httparse::EMPTY_HEADER; MAX_HEADERS];
    let mut parsed = httparse::Response::new(&mut lines);
    if !matches!(
        parsed.parse(&head[..end]),
        Ok(httparse::Status::Complete(_))
    ) {
        return internal("malformed response");
    }
    let mut resp = http::Response::builder().status(parsed.code.unwrap_or(500));
    for h in parsed.headers.iter() {
        if h.name.eq_ignore_ascii_case("connection") {
            continue;
        }
        resp = resp.header(h.name, h.value);
    }
    let rest = Bytes::from(head).slice(end..);
    resp.body(Body::new(ChannelBody {
        first: Some(rest),
        rx,
    }))
    .unwrap_or_else(|_| internal("malformed response"))
}

/// A response body fed by a handler's [`ChannelWriter`].
struct ChannelBody {
    first: Option<Bytes>,
    rx: mpsc::Receiver<Bytes>,
}

impl http_body::Body for ChannelBody {
    type Data = Bytes;
    type Error = Infallible;

    fn poll_frame(
        mut self: Pin<&mut Self>,
        cx: &mut TaskContext<'_>,
    ) -> Poll<Option<Result<Frame<Bytes>, Infallible>>> {
        if let Some(b) = self.first.take().filter(|b| !b.is_empty()) {
            return Poll::Ready(Some(Ok(Frame::data(b))));
        }
        self.rx
            .poll_recv(cx)
            .map(|chunk| chunk.map(|b| Ok(Frame::data(b))))
    }
}

/// What a blocking handler writes its response to: buffered up to [`CHUNK`]
/// and on each `flush`, then sent to [`respond`]. A send that finds no room
/// within the I/O timeout (the client stopped reading) or no receiver (the
/// client left) fails the write, as a socket write would.
struct ChannelWriter {
    tx: mpsc::Sender<Bytes>,
    rt: Handle,
    buf: Vec<u8>,
    sent: usize,
    tail: Option<super::Tail>,
    upload: Option<blob::Upload>,
}

impl ChannelWriter {
    fn new(tx: mpsc::Sender<Bytes>, rt: Handle) -> ChannelWriter {
        ChannelWriter {
            tx,
            rt,
            buf: Vec::new(),
            sent: 0,
            tail: None,
            upload: None,
        }
    }

    fn send(&mut self) -> std::io::Result<()> {
        if self.buf.is_empty() {
            return Ok(());
        }
        let chunk = Bytes::from(std::mem::take(&mut self.buf));
        self.sent += chunk.len();
        self.rt
            .block_on(self.tx.send_timeout(chunk, IO_TIMEOUT))
            .map_err(|_| std::io::Error::new(std::io::ErrorKind::BrokenPipe, "client gone"))
    }
}

impl super::Out for ChannelWriter {
    fn tail(&mut self, tail: super::Tail) {
        self.tail = Some(tail);
    }

    fn upload(&mut self, up: blob::Upload) {
        self.upload = Some(up);
    }
}

impl Write for ChannelWriter {
    fn write(&mut self, data: &[u8]) -> std::io::Result<usize> {
        self.buf.extend_from_slice(data);
        if self.buf.len() >= CHUNK {
            self.send()?;
        }
        Ok(data.len())
    }

    fn flush(&mut self) -> std::io::Result<()> {
        self.send()
    }
}

/// The socket of a connection Hyper serves, in each of its requests'
/// extensions: an event stream peeks at it to see its client leave.
#[derive(Clone)]
pub(super) struct Peer(pub(super) Arc<TcpStream>, Arc<AtomicBool>);

impl Peer {
    /// For a connection with an idle limit of its own (a terminal, a TCP
    /// session): its client may stop reading for a while, and small writes
    /// go out at once.
    pub(super) fn long_lived(&self) {
        self.1.store(true, Ordering::Relaxed);
        let _ = self.0.set_nodelay(true);
    }
}

/// Whether `GET /api/stream` is an event stream here: on the portal (or
/// any host with no `[server] domain`), from a client [`allowed`] to read
/// at a protocol level served. Anything else is [`serve`]'s answer (404 on
/// another host, 401, 426), as for any other route.
fn streams_here(st: &State, r: &Request) -> bool {
    let portal = st.hosts.as_ref().is_none_or(|h| {
        matches!(
            h.classify(r.headers.get("host").map(String::as_str)),
            HostKind::Portal
        )
    });
    portal && allowed(st, r) && protocol_gate(st.min_protocol, r).is_none()
}

/// `GET /api/stream`, server-sent events: a `change` event (data
/// `{"seq":N,"topics":[...]}`) on every committed change, a `: keepalive`
/// comment after [`KEEPALIVE`] with none; clients refetch what they display.
/// It awaits the change `watch` on the runtime, so an idle client costs its
/// connection's buffers and no thread, and a slow one skips counters
/// instead of queueing them (preserving every changed topic since its last
/// seen counter via [`Signal::topics_since`]). It ends when the server
/// stops, or as soon as the client closes its side ([`gone`]); Hyper, which
/// half-closes, would only notice at the next keepalive write that fails.
fn events(
    st: Arc<State>,
    stop: watch::Receiver<bool>,
    peer: Option<Arc<TcpStream>>,
    cors: Option<String>,
) -> axum::response::Response {
    let open = axe_core::telemetry::stream(StreamKind::Changes);
    let mut changes = st.changes.subscribe();
    let seen = *changes.borrow_and_update();
    let first = Bytes::from(format!(
        "retry: 3000\n\nevent: change\ndata: {{\"seq\":{seen},\"topics\":[]}}\n\n"
    ));
    let left: Pin<Box<dyn Future<Output = ()> + Send>> = Box::pin(gone(peer));
    let rest = futures_util::stream::unfold(
        (st, changes, seen, left, open),
        move |(st, mut changes, mut seen, mut left, open)| {
            let mut stop = stop.clone();
            async move {
                loop {
                    let frame = tokio::select! {
                        _ = &mut left => return None,
                        _ = stopped(&mut stop) => return None,
                        changed = changes.changed() => {
                            changed.ok()?;
                            let seq = *changes.borrow_and_update();
                            if seq == seen {
                                continue;
                            }
                            let wire = st.changes.topics_since(seen).wire_names();
                            seen = seq;
                            let data = serde_json::json!({ "seq": seq, "topics": wire });
                            Bytes::from(format!("event: change\ndata: {data}\n\n"))
                        }
                        _ = tokio::time::sleep(KEEPALIVE) => Bytes::from_static(b": keepalive\n\n"),
                    };
                    return Some((Ok::<_, Infallible>(frame), (st, changes, seen, left, open)));
                }
            }
        },
    );
    let body = futures_util::stream::iter([Ok(first)]).chain(rest);
    let mut resp = http::Response::builder()
        .status(200)
        .header(http::header::CONTENT_TYPE, "text/event-stream")
        .header(http::header::CACHE_CONTROL, "no-store");
    if let Some(origin) = cors {
        resp = resp
            .header(http::header::ACCESS_CONTROL_ALLOW_ORIGIN, origin)
            .header(http::header::VARY, "Origin");
    }
    resp.body(Body::from_stream(body))
        .unwrap_or_else(|_| internal("malformed response"))
}

fn rc_sse_frame(body: &serde_json::Value) -> Bytes {
    let name = body["type"].as_str().unwrap_or("event");
    Bytes::from(format!("event: {name}\ndata: {body}\n\n"))
}

fn rc_unary_op(r: &Request) -> Option<(&'static axe_service::Op, Vec<(String, String)>)> {
    let p: Vec<&str> = r.path.iter().map(String::as_str).collect();
    let (op, params) = axe_service::route(&r.method, &p)?;
    if !matches!(
        op.id,
        "rc.show" | "rc.set" | "rc.do" | "rc.run" | "rc.ask" | "rc.end"
    ) {
        return None;
    }
    let owned = params
        .into_iter()
        .map(|(k, v)| (k.to_string(), v.to_string()))
        .collect();
    Some((op, owned))
}

fn rc_json_response(
    st: &State,
    method: &str,
    path: &[String],
    status: u16,
    start: Instant,
    cors: Option<String>,
    body: &serde_json::Value,
) -> axum::response::Response {
    st.metrics
        .observe(method, crate::metrics::route(path), status, start, 0.0);
    let bytes = serde_json::to_vec(body).unwrap_or_default();
    let mut resp = http::Response::builder()
        .status(status)
        .header(http::header::CONTENT_TYPE, "application/json")
        .header(http::header::CACHE_CONTROL, "no-store");
    if let Some(origin) = cors {
        resp = resp
            .header(http::header::ACCESS_CONTROL_ALLOW_ORIGIN, origin)
            .header(http::header::VARY, "Origin");
    }
    resp.body(Body::from(bytes))
        .unwrap_or_else(|_| internal("malformed response"))
}

fn rc_http_error(
    st: &State,
    method: &str,
    path: &[String],
    start: Instant,
    cors: Option<String>,
    err: axe_service::ServiceError,
) -> axum::response::Response {
    rc_json_response(st, method, path, err.status, start, cors, &err.body())
}

/// Async unary remote-control relay (`rc.show`, `rc.set`, `rc.do`, `rc.run`, `rc.ask`,
/// `rc.end`).
/// Runs on Tokio without holding a blocking-pool thread while waiting on
/// consent or Desktop UI execution, and sends `rc_cancel { rid }` immediately
/// if the HTTP client disconnects (`gone(peer)`), the server stops, or the
/// bounded wait expires.
async fn rc_unary(
    st: Arc<State>,
    req: Request,
    matched: (&'static axe_service::Op, Vec<(String, String)>),
    mut stop: watch::Receiver<bool>,
    peer: Option<Arc<TcpStream>>,
    cors: Option<String>,
    start: Instant,
) -> axum::response::Response {
    use axe_service::ops::rc as rc_op;
    let (op, params) = matched;
    let method = req.method.clone();
    let path_for_metrics = req.path.clone();
    let fail = |e: axe_service::ServiceError, cors: Option<String>| {
        rc_http_error(&st, &method, &path_for_metrics, start, cors, e)
    };
    let param = |k: &str| {
        params
            .iter()
            .find(|(n, _)| n == k)
            .map(|(_, v)| v.clone())
            .unwrap_or_default()
    };
    let timeout = match rc_op::parse_timeout(
        req.query.get("timeout_ms").map(String::as_str),
        op.id.strip_prefix("rc.").unwrap_or_default(),
    ) {
        Ok(t) => t,
        Err(e) => return fail(e, cors),
    };
    let target = param("client");
    let (verb, action_path, body_val, if_rev, reason) = match op.id {
        "rc.show" => {
            let mut body = serde_json::json!({});
            if let Some(paths_raw) = req.query.get("paths") {
                let paths: Vec<&str> = paths_raw.split(',').filter(|s| !s.is_empty()).collect();
                body["paths"] = serde_json::json!(paths);
            }
            let reason = match rc_op::parse_reason(req.query.get("reason").map(String::as_str)) {
                Ok(r) => r,
                Err(e) => return fail(e, cors),
            };
            ("show", None, body, None, reason)
        }
        "rc.set" => {
            let parsed: serde_json::Value = match serde_json::from_slice(&req.body) {
                Ok(v) => v,
                Err(e) => {
                    return fail(
                        axe_service::ServiceError::bad_request(format!("invalid json: {e}")),
                        cors,
                    );
                }
            };
            let state = parsed
                .get("state")
                .cloned()
                .unwrap_or(serde_json::Value::Null);
            if !state.as_object().is_some_and(|o| !o.is_empty()) {
                return fail(
                    axe_service::ServiceError::bad_request(
                        "give `state`: an object of path -> value (`axe rc set companion.form=side`)",
                    ),
                    cors,
                );
            }
            let if_rev = match rc_op::parse_if_rev(parsed.get("if_rev")) {
                Ok(r) => r,
                Err(e) => return fail(e, cors),
            };
            let reason = match rc_op::parse_reason_val(parsed.get("reason")) {
                Ok(r) => r,
                Err(e) => return fail(e, cors),
            };
            ("set", None, state, if_rev, reason)
        }
        "rc.do" => {
            let parsed: serde_json::Value = if req.body.is_empty() {
                serde_json::json!({})
            } else {
                match serde_json::from_slice(&req.body) {
                    Ok(v) => v,
                    Err(e) => {
                        return fail(
                            axe_service::ServiceError::bad_request(format!("invalid json: {e}")),
                            cors,
                        );
                    }
                }
            };
            let args = match parsed.get("args") {
                None | Some(serde_json::Value::Null) => serde_json::json!({}),
                Some(v @ serde_json::Value::Object(_)) => v.clone(),
                Some(_) => {
                    return fail(
                        axe_service::ServiceError::bad_request("`args` is an object"),
                        cors,
                    );
                }
            };
            let if_rev = match rc_op::parse_if_rev(parsed.get("if_rev")) {
                Ok(r) => r,
                Err(e) => return fail(e, cors),
            };
            let reason = match rc_op::parse_reason_val(parsed.get("reason")) {
                Ok(r) => r,
                Err(e) => return fail(e, cors),
            };
            ("do", Some(param("action")), args, if_rev, reason)
        }
        "rc.run" | "rc.ask" => {
            let parsed: serde_json::Value = match serde_json::from_slice(&req.body) {
                Ok(v) => v,
                Err(e) => {
                    return fail(
                        axe_service::ServiceError::bad_request(format!("invalid json: {e}")),
                        cors,
                    );
                }
            };
            let (verb, body) = match op.id {
                "rc.ask" => ("ask", rc_op::parse_ask(&parsed)),
                _ => ("run", rc_op::parse_steps(&parsed)),
            };
            let body = match body {
                Ok(b) => b,
                Err(e) => return fail(e, cors),
            };
            let reason = match rc_op::parse_reason_val(parsed.get("reason")) {
                Ok(r) => r,
                Err(e) => return fail(e, cors),
            };
            (verb, None, body, None, reason)
        }
        "rc.end" => ("end", None, serde_json::json!({}), None, None),
        _ => return internal("unexpected rc route"),
    };
    let consent_timeout = if verb == "end" {
        Duration::ZERO
    } else {
        match rc_op::parse_consent_timeout(req.query.get("consent_timeout_ms").map(String::as_str))
        {
            Ok(t) => t,
            Err(e) => return fail(e, cors),
        }
    };
    let st_auth = Arc::clone(&st);
    let perm = op.perm;
    let actor =
        match tokio::task::spawn_blocking(move || super::rc_auth(&st_auth, &req, perm)).await {
            Ok(Ok(a)) => a,
            Ok(Err(e)) => return fail(e, cors),
            Err(_) => return internal("auth task failed"),
        };
    let is_bot = actor["kind"].as_str() == Some("bot");
    let mut rc_req = serde_json::json!({
        "verb": verb,
        "actor": actor,
        "body": body_val,
        "timeout_ms": timeout.as_millis() as u64,
    });
    if is_bot && verb != "end" {
        rc_req["consent_timeout_ms"] = serde_json::json!(consent_timeout.as_millis() as u64);
    }
    if let Some(ap) = action_path {
        rc_req["path"] = serde_json::json!(ap);
    }
    if let Some(r) = if_rev {
        rc_req["if_rev"] = serde_json::json!(r);
    }
    if let Some(r) = reason {
        rc_req["reason"] = serde_json::json!(r);
    }
    let overall = rc_op::overall(verb, is_bot, consent_timeout, timeout);
    let asked = (verb == "ask").then(|| (rc_req["actor"].clone(), rc_req["body"].clone()));
    let answer = match st.rc.start_request(&target, rc_req) {
        Err(e) => Err(e),
        Ok(mut pending) => {
            let mut left: Pin<Box<dyn Future<Output = ()> + Send>> = Box::pin(gone(peer));
            tokio::select! {
                _ = &mut left => {
                    return fail(axe_service::ServiceError::new(499, "client closed"), cors);
                }
                _ = stopped(&mut stop) => {
                    return fail(axe_service::ServiceError::new(503, "server stopping"), cors);
                }
                res = pending.recv() => match res {
                    Some(r) => {
                        pending.finish();
                        match r["ok"].as_bool() {
                            Some(true) => {
                                Ok(r.get("body").cloned().unwrap_or(serde_json::Value::Null))
                            }
                            _ => Err(rc_op::client_error(&r["error"])),
                        }
                    }
                    None => pending.give_up().ok_or_else(|| {
                        super::rc_hub::offline(&format!("rc client {target} disconnected"))
                    }),
                },
                _ = tokio::time::sleep(overall) => pending.give_up().ok_or_else(|| {
                    rc_op::rc_error(
                        408,
                        "rc_timeout".into(),
                        &format!("no answer from rc client {target} in {} ms", overall.as_millis()),
                        Some("retry, or give a longer --timeout"),
                    )
                }),
            }
        }
    };
    // The request is over: no press in the window counts from here on.
    let answer = match asked {
        None => answer,
        Some((actor, ask)) => {
            let host = Arc::clone(&st);
            let settled = tokio::task::spawn_blocking(move || {
                rc_op::settle_ask(host.as_ref(), &actor, &ask, answer)
            });
            match settled.await {
                Ok(a) => a,
                Err(_) => return internal("posting the question failed"),
            }
        }
    };
    match answer {
        Ok(body) => rc_json_response(&st, &method, &path_for_metrics, 200, start, cors, &body),
        Err(e) => fail(e, cors),
    }
}

fn rc_watch_error(
    st: &State,
    path: &[String],
    start: Instant,
    cors: Option<String>,
    err: axe_service::ServiceError,
) -> axum::response::Response {
    rc_http_error(st, "GET", path, start, cors, err)
}

/// `GET /api/rc/clients/{client}/watch`, server-sent events relayed from
/// one connected rc client: waits for the initial `snapshot` (or a client
/// `error` such as `rc_denied` / `rc_unknown` before sending 200 headers),
/// then forwards `rc_event` frames by `sid`, ending with `offline` when the
/// client disconnects or `error` (`rc_slow`) if this consumer falls behind.
async fn rc_watch(
    st: Arc<State>,
    req: Request,
    mut stop: watch::Receiver<bool>,
    peer: Option<Arc<TcpStream>>,
    cors: Option<String>,
    start: Instant,
) -> axum::response::Response {
    let timeout = match axe_service::ops::rc::parse_timeout(
        req.query.get("timeout_ms").map(String::as_str),
        "watch",
    ) {
        Ok(t) => t,
        Err(e) => return rc_watch_error(&st, &req.path, start, cors, e),
    };
    let consent_timeout = match axe_service::ops::rc::parse_consent_timeout(
        req.query.get("consent_timeout_ms").map(String::as_str),
    ) {
        Ok(t) => t,
        Err(e) => return rc_watch_error(&st, &req.path, start, cors, e),
    };
    let paths: Vec<String> = req
        .query
        .get("paths")
        .map(|p| {
            p.split(',')
                .filter(|s| !s.is_empty())
                .map(str::to_string)
                .collect()
        })
        .unwrap_or_default();
    let reason =
        match axe_service::ops::rc::parse_reason(req.query.get("reason").map(String::as_str)) {
            Ok(r) => r,
            Err(e) => return rc_watch_error(&st, &req.path, start, cors, e),
        };
    let target = req.path[3].clone();
    let path_for_metrics = req.path.clone();
    let st_auth = Arc::clone(&st);
    let actor = match tokio::task::spawn_blocking(move || super::rc_auth(&st_auth, &req, "rc.read"))
        .await
    {
        Ok(Ok(a)) => a,
        Ok(Err(e)) => return rc_watch_error(&st, &path_for_metrics, start, cors, e),
        Err(_) => return internal("auth task failed"),
    };
    let is_bot = actor["kind"].as_str() == Some("bot");
    let consent_ms = is_bot.then_some(consent_timeout.as_millis() as u64);
    let overall = if is_bot {
        consent_timeout + timeout
    } else {
        timeout
    };
    let mut watch = match st.rc.watch(
        &target,
        actor,
        paths,
        reason,
        consent_ms,
        timeout.as_millis() as u64,
    ) {
        Ok(w) => w,
        Err(e) => return rc_watch_error(&st, &path_for_metrics, start, cors, e),
    };
    let mut left: Pin<Box<dyn Future<Output = ()> + Send>> = Box::pin(gone(peer));
    let first = tokio::select! {
        _ = &mut left => {
            return rc_watch_error(
                &st,
                &path_for_metrics,
                start,
                cors,
                axe_service::ServiceError::new(499, "client closed"),
            );
        }
        _ = stopped(&mut stop) => {
            return rc_watch_error(
                &st,
                &path_for_metrics,
                start,
                cors,
                axe_service::ServiceError::new(503, "server stopping"),
            );
        }
        ev = watch.recv() => match ev {
            Some(v) => v,
            None => {
                watch.finish();
                let e = axe_service::ops::rc::rc_error(
                    409,
                    "rc_offline".into(),
                    &format!("rc client {target} disconnected"),
                    Some("open Axe Desktop on that machine, then retry"),
                );
                return rc_watch_error(&st, &path_for_metrics, start, cors, e);
            }
        },
        _ = tokio::time::sleep(overall) => {
            let e = axe_service::ops::rc::rc_error(
                408,
                "rc_timeout".into(),
                &format!("no answer from rc client {target} in {} ms", overall.as_millis()),
                Some("retry, or give a longer --timeout"),
            );
            return rc_watch_error(&st, &path_for_metrics, start, cors, e);
        }
    };
    if first["type"].as_str() == Some("error") {
        watch.finish();
        return rc_watch_error(
            &st,
            &path_for_metrics,
            start,
            cors,
            axe_service::ops::rc::client_error(&first["error"]),
        );
    }
    st.metrics.observe(
        "GET",
        crate::metrics::route(&path_for_metrics),
        200,
        start,
        0.0,
    );
    let open = axe_core::telemetry::stream(StreamKind::RemoteControl);
    let first_frame = rc_sse_frame(&first);
    let rest = futures_util::stream::unfold(
        (watch, left, false, target, open),
        move |(mut watch, mut left, done, target, open)| {
            let mut stop = stop.clone();
            async move {
                if done {
                    return None;
                }
                let (frame, finished) = tokio::select! {
                    _ = &mut left => return None,
                    _ = stopped(&mut stop) => return None,
                    ev = watch.recv() => match ev {
                        Some(body) => {
                            let terminal = body["type"].as_str() == Some("error");
                            if terminal {
                                watch.finish();
                            }
                            (rc_sse_frame(&body), terminal)
                        }
                        None => {
                            watch.finish();
                            let body = if watch.was_lagged() {
                                serde_json::json!({
                                    "type": "error",
                                    "code": "rc_slow",
                                    "message": "watch consumer fell behind",
                                })
                            } else {
                                serde_json::json!({
                                    "type": "offline",
                                    "code": "rc_offline",
                                    "message": format!("rc client {target} disconnected"),
                                })
                            };
                            (rc_sse_frame(&body), true)
                        }
                    },
                    _ = tokio::time::sleep(KEEPALIVE) => {
                        (Bytes::from_static(b": keepalive\n\n"), false)
                    }
                };
                Some((
                    Ok::<_, Infallible>(frame),
                    (watch, left, finished, target, open),
                ))
            }
        },
    );
    let body = futures_util::stream::iter([Ok(first_frame)]).chain(rest);
    let mut resp = http::Response::builder()
        .status(200)
        .header(http::header::CONTENT_TYPE, "text/event-stream")
        .header(http::header::CACHE_CONTROL, "no-store");
    if let Some(origin) = cors {
        resp = resp
            .header(http::header::ACCESS_CONTROL_ALLOW_ORIGIN, origin)
            .header(http::header::VARY, "Origin");
    }
    resp.body(Body::from_stream(body))
        .unwrap_or_else(|_| internal("malformed response"))
}

/// Returns once the client at `peer` has closed its side or reset the
/// connection. Bytes it sends instead (a pipelined request) are left for
/// Hyper, and this never returns: the stream then ends on a failed write.
async fn gone(peer: Option<Arc<TcpStream>>) {
    if let Some(peer) = peer {
        let mut b = [0u8; 1];
        if !matches!(peer.peek(&mut b).await, Ok(n) if n > 0) {
            return;
        }
    }
    std::future::pending::<()>().await
}

/// A connection's socket, shared with its event streams ([`Peer`]). It
/// reads and writes as the socket would, except that a write that makes no
/// progress for [`IO_TIMEOUT`] (a client that stopped reading) fails, as
/// the socket's write timeout did before tokio.
struct Sock {
    tcp: Arc<TcpStream>,
    /// When a write that has made no progress since fails.
    stalled: Option<Pin<Box<tokio::time::Sleep>>>,
    /// No such limit ([`Peer::long_lived`]).
    patient: Arc<AtomicBool>,
}

impl Sock {
    fn new(tcp: Arc<TcpStream>, patient: Arc<AtomicBool>) -> Sock {
        Sock {
            tcp,
            stalled: None,
            patient,
        }
    }

    /// One write attempt with `write`; `Pending` until the socket takes
    /// bytes or the stall timer fires.
    fn poll_write_with(
        &mut self,
        cx: &mut TaskContext<'_>,
        write: impl Fn(&TcpStream) -> std::io::Result<usize>,
    ) -> Poll<std::io::Result<usize>> {
        use std::io::{Error, ErrorKind};
        loop {
            match self.tcp.poll_write_ready(cx) {
                Poll::Ready(Ok(())) => match write(&self.tcp) {
                    Ok(n) => {
                        self.stalled = None;
                        return Poll::Ready(Ok(n));
                    }
                    Err(e) if e.kind() == ErrorKind::WouldBlock => continue,
                    Err(e) => return Poll::Ready(Err(e)),
                },
                Poll::Ready(Err(e)) => return Poll::Ready(Err(e)),
                Poll::Pending if self.patient.load(Ordering::Relaxed) => return Poll::Pending,
                Poll::Pending => {
                    let timer = self
                        .stalled
                        .get_or_insert_with(|| Box::pin(tokio::time::sleep(IO_TIMEOUT)));
                    if timer.as_mut().poll(cx).is_ready() {
                        return Poll::Ready(Err(Error::new(
                            ErrorKind::TimedOut,
                            "client stopped reading",
                        )));
                    }
                    return Poll::Pending;
                }
            }
        }
    }
}

impl tokio::io::AsyncRead for Sock {
    fn poll_read(
        self: Pin<&mut Self>,
        cx: &mut TaskContext<'_>,
        buf: &mut tokio::io::ReadBuf<'_>,
    ) -> Poll<std::io::Result<()>> {
        loop {
            std::task::ready!(self.tcp.poll_read_ready(cx))?;
            match self.tcp.try_read_buf(buf) {
                Ok(_) => return Poll::Ready(Ok(())),
                Err(e) if e.kind() == std::io::ErrorKind::WouldBlock => {}
                Err(e) => return Poll::Ready(Err(e)),
            }
        }
    }
}

impl tokio::io::AsyncWrite for Sock {
    fn poll_write(
        self: Pin<&mut Self>,
        cx: &mut TaskContext<'_>,
        buf: &[u8],
    ) -> Poll<std::io::Result<usize>> {
        self.get_mut().poll_write_with(cx, |t| t.try_write(buf))
    }

    fn poll_write_vectored(
        self: Pin<&mut Self>,
        cx: &mut TaskContext<'_>,
        bufs: &[std::io::IoSlice<'_>],
    ) -> Poll<std::io::Result<usize>> {
        self.get_mut()
            .poll_write_with(cx, |t| t.try_write_vectored(bufs))
    }

    fn is_write_vectored(&self) -> bool {
        true
    }

    fn poll_flush(self: Pin<&mut Self>, _: &mut TaskContext<'_>) -> Poll<std::io::Result<()>> {
        Poll::Ready(Ok(()))
    }

    fn poll_shutdown(self: Pin<&mut Self>, _: &mut TaskContext<'_>) -> Poll<std::io::Result<()>> {
        Poll::Ready(socket2::SockRef::from(&*self.tcp).shutdown(std::net::Shutdown::Write))
    }
}
