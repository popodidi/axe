//! The server's front on tokio (store doc
//! harvis/docs/decisions/axe-tokio-server.md, P1): a multi-thread runtime
//! built inside [`super::run`], an async accept loop with a connection cap
//! (`[server] max_connections`, 503 + `Retry-After` over it), Hyper 1
//! HTTP/1.1 with keep-alive and a 30 s head timeout, and an Axum 0.8 router.
//! `/healthz` and `/metrics` are Axum routes; every other request falls
//! back to the synchronous [`serve`] on a blocking thread: the buffered API
//! on a pool capped at [`BLOCKING_THREADS`] (503 after a 5 s wait for a
//! slot), streams and long polls on a thread of their own.
//!
//! Bridged until their own ports: a connection that starts with a request
//! to a tunnel's host, the node's dial-back or its control WebSocket is
//! handed whole to [`handle`] on a thread of its own (P3, P4). The first
//! request's head is peeked, not read, so [`handle`] reads it as before.
//! Such a request later on a Hyper connection gets 421 ([`serve`]).
use std::convert::Infallible;
use std::io::{Read, Write};
use std::net::SocketAddr;
use std::pin::Pin;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::Arc;
use std::task::{Context as TaskContext, Poll};
use std::time::{Duration, Instant};

use anyhow::{Context, Result};
use axum::body::Body;
use axum::extract::State as Shared;
use axum::routing::any;
use axum::Router;
use bytes::Bytes;
use http_body::Frame;
use http_body_util::BodyExt;
use hyper::server::conn::http1;
use hyper_util::rt::{TokioIo, TokioTimer};
use tokio::net::{TcpListener, TcpStream};
use tokio::runtime::Handle;
use tokio::sync::{mpsc, watch, OwnedSemaphorePermit, Semaphore};

use super::{
    bearer_ok, body_limit, error, error_response, handle, needs_connection, parse_target,
    private_read, serve, write_head, write_response, Request, State, IO_TIMEOUT,
    MAX_HEADER_BYTES,
};

/// Threads of the blocking pool, and requests that may run on it at once.
const BLOCKING_THREADS: usize = 64;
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
}

async fn accept(st: Arc<State>, listener: TcpListener) -> Result<()> {
    let (stop_tx, stop_rx) = watch::channel(false);
    tokio::spawn(canary(Arc::clone(&st), stop_tx));
    let cap = st.max_connections;
    let conns = Arc::new(Semaphore::new(cap));
    let ctx = Ctx {
        st: Arc::clone(&st),
        pool: Arc::new(Semaphore::new(BLOCKING_THREADS)),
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
async fn stopped(stop: &mut watch::Receiver<bool>) {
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
    if let Ok(s) = stream.into_std() {
        let _ = s.shutdown(std::net::Shutdown::Write);
    }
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

/// Serves one accepted connection: bridged whole to [`handle`] when its
/// first request [`needs_connection`], else on Hyper, which closes it
/// gracefully once the server stops.
async fn connection(
    st: Arc<State>,
    app: Router,
    stream: TcpStream,
    slot: (Open, OwnedSemaphorePermit),
    mut stop: watch::Receiver<bool>,
) {
    match first_request(&st, &stream).await {
        None => return,
        Some(true) => return bridge(st, stream, slot),
        Some(false) => {}
    }
    let idle = Arc::new(Idle::default());
    let svc = {
        let idle = Arc::clone(&idle);
        hyper::service::service_fn(move |req: http::Request<hyper::body::Incoming>| {
            let busy = Busy::new(&idle);
            let app = app.clone();
            async move {
                let resp = tower::ServiceExt::oneshot(app, req).await?;
                Ok::<_, Infallible>(resp.map(|body| Body::new(Tracked { body, _busy: busy })))
            }
        })
    };
    let conn = http1::Builder::new()
        .timer(TokioTimer::new())
        .header_read_timeout(IO_TIMEOUT)
        .keep_alive(true)
        // Header names as the server always wrote them (`Content-Type`).
        .title_case_headers(true)
        .max_buf_size(MAX_HEADER_BYTES)
        .max_headers(MAX_HEADERS)
        .serve_connection(
            TokioIo::new(Watched {
                io: stream,
                idle: Arc::clone(&idle),
            }),
            svc,
        );
    tokio::pin!(conn);
    let mut tick = tokio::time::interval(KEEPALIVE_IDLE / 4);
    loop {
        tokio::select! {
            _ = conn.as_mut() => break,
            _ = stopped(&mut stop) => {
                conn.as_mut().graceful_shutdown();
                let _ = conn.as_mut().await;
                break;
            }
            _ = tick.tick() => {
                if idle.since().is_some_and(|t| t.elapsed() >= KEEPALIVE_IDLE) {
                    conn.as_mut().graceful_shutdown();
                    let _ = conn.as_mut().await;
                    break;
                }
            }
        }
    }
    drop(slot);
}

/// How long a kept-alive connection may wait between requests: long enough
/// for a page's burst of requests, short enough that a client reading to
/// the end of the stream (as the server closed every connection before
/// tokio) is not held for long. A request's head, once begun, has Hyper's
/// head timeout instead.
const KEEPALIVE_IDLE: Duration = Duration::from_secs(1);

/// When a connection last went idle: no response in progress and no byte
/// of a next request read since.
#[derive(Default)]
struct Idle {
    busy: AtomicUsize,
    since: std::sync::Mutex<Option<Instant>>,
}

impl Idle {
    fn since(&self) -> Option<Instant> {
        *self.since.lock().unwrap_or_else(|e| e.into_inner())
    }

    fn set(&self, since: Option<Instant>) {
        *self.since.lock().unwrap_or_else(|e| e.into_inner()) = since;
    }
}

/// A request in progress on its connection, until its response body ends
/// (or is dropped with the connection).
struct Busy(Arc<Idle>);

impl Busy {
    fn new(idle: &Arc<Idle>) -> Busy {
        idle.busy.fetch_add(1, Ordering::SeqCst);
        idle.set(None);
        Busy(Arc::clone(idle))
    }
}

impl Drop for Busy {
    fn drop(&mut self) {
        if self.0.busy.fetch_sub(1, Ordering::SeqCst) == 1 {
            self.0.set(Some(Instant::now()));
        }
    }
}

/// A response body that keeps its request [`Busy`] while it is sent.
struct Tracked {
    body: Body,
    _busy: Busy,
}

impl http_body::Body for Tracked {
    type Data = Bytes;
    type Error = axum::Error;

    fn poll_frame(
        mut self: Pin<&mut Self>,
        cx: &mut TaskContext<'_>,
    ) -> Poll<Option<Result<Frame<Bytes>, axum::Error>>> {
        Pin::new(&mut self.body).poll_frame(cx)
    }

    fn is_end_stream(&self) -> bool {
        self.body.is_end_stream()
    }

    fn size_hint(&self) -> http_body::SizeHint {
        self.body.size_hint()
    }
}

/// A connection's socket that marks it not idle when a byte arrives.
struct Watched {
    io: TcpStream,
    idle: Arc<Idle>,
}

impl tokio::io::AsyncRead for Watched {
    fn poll_read(
        mut self: Pin<&mut Self>,
        cx: &mut TaskContext<'_>,
        buf: &mut tokio::io::ReadBuf<'_>,
    ) -> Poll<std::io::Result<()>> {
        let before = buf.filled().len();
        let r = Pin::new(&mut self.io).poll_read(cx, buf);
        if buf.filled().len() > before {
            self.idle.set(None);
        }
        r
    }
}

impl tokio::io::AsyncWrite for Watched {
    fn poll_write(
        mut self: Pin<&mut Self>,
        cx: &mut TaskContext<'_>,
        data: &[u8],
    ) -> Poll<std::io::Result<usize>> {
        Pin::new(&mut self.io).poll_write(cx, data)
    }

    fn poll_flush(mut self: Pin<&mut Self>, cx: &mut TaskContext<'_>) -> Poll<std::io::Result<()>> {
        Pin::new(&mut self.io).poll_flush(cx)
    }

    fn poll_shutdown(
        mut self: Pin<&mut Self>,
        cx: &mut TaskContext<'_>,
    ) -> Poll<std::io::Result<()>> {
        Pin::new(&mut self.io).poll_shutdown(cx)
    }
}

/// Peeks at the connection's first request head: `Some(true)` when it
/// [`needs_connection`], `Some(false)` for Hyper (which also answers a
/// malformed or oversized head), `None` when the peer closed or sent no
/// complete head within the head timeout.
async fn first_request(st: &State, stream: &TcpStream) -> Option<bool> {
    let deadline = tokio::time::Instant::now() + IO_TIMEOUT;
    let mut buf = vec![0u8; MAX_HEADER_BYTES];
    let (mut seen, mut pause) = (0, Duration::from_millis(1));
    loop {
        let n = tokio::time::timeout_at(deadline, stream.peek(&mut buf))
            .await
            .ok()?
            .ok()?;
        if n == 0 {
            return None;
        }
        let mut headers = [httparse::EMPTY_HEADER; MAX_HEADERS];
        let mut head = httparse::Request::new(&mut headers);
        match head.parse(&buf[..n]) {
            Ok(httparse::Status::Complete(_)) => return Some(bridged(st, &head)),
            Ok(httparse::Status::Partial) if n < buf.len() => {}
            _ => return Some(false),
        }
        // Peeking again returns at once: wait for more bytes to arrive.
        if n == seen {
            tokio::time::sleep(pause).await;
            pause = (pause * 2).min(Duration::from_millis(50));
        } else {
            (seen, pause) = (n, Duration::from_millis(1));
        }
        if tokio::time::Instant::now() >= deadline {
            return None;
        }
    }
}

/// Whether a parsed first head [`needs_connection`].
fn bridged(st: &State, head: &httparse::Request) -> bool {
    let (path, _) = parse_target(head.path.unwrap_or("/"));
    let host = head
        .headers
        .iter()
        .find(|h| h.name.eq_ignore_ascii_case("host"))
        .map(|h| String::from_utf8_lossy(h.value).trim().to_string());
    let req = Request {
        method: head.method.unwrap_or("GET").to_string(),
        target: String::new(),
        path,
        query: Default::default(),
        headers: host.map(|h| ("host".to_string(), h)).into_iter().collect(),
        raw_headers: Vec::new(),
        body: Vec::new(),
        streamed: None,
    };
    needs_connection(st, &req)
}

/// Hands a connection to [`handle`] on a thread of its own.
fn bridge(st: Arc<State>, stream: TcpStream, slot: (Open, OwnedSemaphorePermit)) {
    let Ok(stream) = stream.into_std() else {
        return;
    };
    let spawned = std::thread::Builder::new()
        .name("axe-bridge".into())
        .spawn(move || {
            let _ = handle(&st, stream);
            drop(slot);
        });
    if let Err(e) = spawned {
        axe_core::warn!("axe server: no thread for a connection: {e}");
    }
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
    if req.method() != http::Method::GET {
        return legacy(ctx, req).await;
    }
    let start = Instant::now();
    let cors = cors(&ctx.st, &req);
    let resp = super::ok(200, &serde_json::json!({ "ok": true })).expect("json");
    ctx.st.metrics.observe("GET", "/healthz", 200, start);
    buffered(|w| write_response(w, &resp, cors.as_deref())).await
}

/// `GET /metrics` while `[metrics] enabled`: answered on the runtime, so a
/// scrape gets through while the blocking pool is busy.
async fn metrics(ctx: Shared<Ctx>, req: axum::extract::Request) -> axum::response::Response {
    if req.method() != http::Method::GET || !ctx.st.cfg.metrics.enabled {
        return legacy(ctx, req).await;
    }
    let start = Instant::now();
    let cors = cors(&ctx.st, &req);
    let st = &ctx.st;
    let mut body = st.metrics.render(
        st.connections.load(Ordering::SeqCst),
        st.tunnel_slots.in_flight(),
    );
    body.push_str(&crate::metrics::Metrics::render_threads());
    st.metrics.observe("GET", "/metrics", 200, start);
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

/// The `Origin` a read may answer to (`[server] cors_origins`).
fn cors(st: &State, req: &axum::extract::Request) -> Option<String> {
    req.headers()
        .get(http::header::ORIGIN)
        .and_then(|o| o.to_str().ok())
        .filter(|o| st.cfg.server.cors_origins.iter().any(|c| c == o))
        .map(str::to_string)
}

/// A response written by `write` (the server's own head and body format).
async fn buffered(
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
async fn legacy(
    Shared(ctx): Shared<Ctx>,
    req: axum::extract::Request,
) -> axum::response::Response {
    let start = Instant::now();
    let st = Arc::clone(&ctx.st);
    let (parts, body) = req.into_parts();
    let mut r = request_of(&parts);
    let fail = |status: u16, msg: &str| {
        st.metrics.observe("OTHER", "unknown", status, start);
        let resp = error(status, msg);
        buffered(move |w| write_response(w, &resp, None))
    };
    let mut reader: Box<dyn Read + Send> = Box::new(std::io::empty());
    if !needs_connection(&st, &r) {
        let length = match parts.headers.get(http::header::CONTENT_LENGTH) {
            None => None,
            Some(v) => match v.to_str().ok().and_then(|v| v.trim().parse::<usize>().ok()) {
                Some(n) => Some(n),
                None => return fail(400, "invalid content-length").await,
            },
        };
        match length {
            Some(len) if r.method == "POST" && r.path == ["api", "blobs"] => {
                r.streamed = Some(len as u64);
                reader = Box::new(BodyReader::new(body));
            }
            Some(len) => {
                let authorized = bearer_ok(&r.headers, st.auth_token());
                if len > body_limit(&r.method, &r.path, authorized) {
                    return fail(413, "request body too large").await;
                }
                match http_body_util::Limited::new(body, len).collect().await {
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
    }
    let (tx, rx) = mpsc::channel(CHUNKS);
    let rt = Handle::current();
    let job = {
        let st = Arc::clone(&st);
        move || {
            let mut w = ChannelWriter::new(tx, rt);
            if let Err(e) = serve(&st, &r, &mut reader, &mut w, start) {
                if w.sent == 0 && w.buf.is_empty() {
                    let _ = write_response(&mut w, &error_response(&e), None);
                }
            }
            let _ = w.flush();
        }
    };
    if streams(&parts) {
        let spawned = std::thread::Builder::new()
            .name("axe-bridge".into())
            .spawn(job);
        if spawned.is_err() {
            return busy(&st, start).await;
        }
    } else if blocking(&ctx, job).await.is_err() {
        return busy(&st, start).await;
    }
    respond(rx).await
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
    st.metrics.observe("OTHER", "unknown", 503, start);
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

/// Requests that hold their thread for long (event streams, blob and file
/// transfers, a form's long poll, the backup): they run on a thread of
/// their own instead of the capped pool, as before tokio (P2, P5 port them).
fn streams(parts: &http::request::Parts) -> bool {
    let (path, _) = parse_target(parts.uri.path());
    let p: Vec<&str> = path.iter().map(String::as_str).collect();
    let waits = parts.uri.query().is_some_and(|q| {
        q.split('&')
            .any(|kv| kv.starts_with("wait=") && kv != "wait=0")
    });
    matches!(
        p.as_slice(),
        ["api", "stream"]
            | ["api", "blobs", ..]
            | ["api", "backup"]
            | ["api", "docs", "file"]
            | ["b", ..]
    ) || (matches!(p.as_slice(), ["api", "forms", _]) && waits)
        || (path.len() >= 6 && private_read(&path) && path[4] == "file")
}

/// The [`Request`] of a Hyper request head (the body is read apart).
fn request_of(parts: &http::request::Parts) -> Request {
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
    if !matches!(parsed.parse(&head[..end]), Ok(httparse::Status::Complete(_))) {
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
}

impl ChannelWriter {
    fn new(tx: mpsc::Sender<Bytes>, rt: Handle) -> ChannelWriter {
        ChannelWriter {
            tx,
            rt,
            buf: Vec::new(),
            sent: 0,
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

/// A request body read by a blocking handler (a streamed blob upload),
/// each read waiting at most the I/O timeout.
struct BodyReader {
    body: Body,
    rt: Handle,
    buf: Bytes,
    done: bool,
}

impl BodyReader {
    fn new(body: Body) -> BodyReader {
        BodyReader {
            body,
            rt: Handle::current(),
            buf: Bytes::new(),
            done: false,
        }
    }
}

impl Read for BodyReader {
    fn read(&mut self, out: &mut [u8]) -> std::io::Result<usize> {
        use std::io::{Error, ErrorKind};
        while self.buf.is_empty() {
            if self.done {
                return Ok(0);
            }
            // The timer is made inside the runtime (this is not its thread).
            let body = &mut self.body;
            let frame = self
                .rt
                .block_on(async { tokio::time::timeout(IO_TIMEOUT, body.frame()).await });
            match frame {
                Ok(Some(Ok(f))) => {
                    if let Ok(data) = f.into_data() {
                        self.buf = data;
                    }
                }
                Ok(Some(Err(e))) => return Err(Error::other(e)),
                Ok(None) => self.done = true,
                Err(_) => return Err(Error::new(ErrorKind::TimedOut, "request body timed out")),
            }
        }
        let n = out.len().min(self.buf.len());
        out[..n].copy_from_slice(&self.buf[..n]);
        self.buf = self.buf.slice(n..);
        Ok(n)
    }
}
