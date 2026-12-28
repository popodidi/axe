//! `axe tunnel tcp`: the owner's end of TCP sessions
//! (`GET /api/tunnels/dial?protocol=tcp`), one per connection, on stdin and
//! stdout or on a port of this machine's loopback.
use std::io::Write;
use std::net::{Ipv4Addr, Shutdown, TcpListener};
use std::os::unix::net::UnixStream;
use std::time::Duration;

use anyhow::{Context, Result};
use axe_node::tunnel::{dial_server, relay, Local, Refused, Side};

use crate::client::Client;

/// The server pings a quiet session every 30 s: with nothing for this long
/// the connection is lost.
const LOST: Duration = Duration::from_secs(90);

/// The port to reach, and through which node.
pub struct Target {
    name: String,
    path: String,
}

impl Target {
    pub fn new(target: &str, node: Option<&str>) -> Result<Target> {
        let url = crate::tunnel::parse_target(target)?;
        let name = url.trim_start_matches("http://").to_string();
        let mut path = format!("/api/tunnels/dial?protocol=tcp&target={name}");
        if let Some(n) = node {
            path.push_str(&format!("&node={}", crate::node_bind::parse(n)?));
        }
        Ok(Target { name, path })
    }
}

/// Carries `local` to the target until either side ends.
fn join(c: &Client, to: &Target, local: impl Local) -> Result<()> {
    let ws = dial_server(c, c.base(), &to.path).map_err(|e| {
        match e.downcast_ref::<Refused>().map(|r| r.status) {
            Some(404) => anyhow::anyhow!("this axe server is too old for TCP tunnels: upgrade it"),
            Some(401) => anyhow::anyhow!("{e}: {}", crate::client::API_KEY_HINT),
            _ => e,
        }
    })?;
    match relay(local, ws, LOST, Side::Client)? {
        Some(why) => anyhow::bail!("{why}"),
        None => Ok(()),
    }
}

/// One connection on stdin and stdout. Nothing else is written to stdout.
pub fn stdio(c: &Client, to: &Target) -> Result<()> {
    let (near, far) = UnixStream::pair()?;
    let mut input = far.try_clone()?;
    std::thread::spawn(move || {
        let _ = std::io::copy(&mut std::io::stdin().lock(), &mut input);
        let _ = input.shutdown(Shutdown::Write);
    });
    let output = std::thread::spawn(move || {
        let mut far = far;
        let mut out = std::io::stdout().lock();
        let mut buf = [0; 16 * 1024];
        // Flushed as it comes: stdout holds back a line without its end.
        while let Ok(n @ 1..) = std::io::Read::read(&mut far, &mut buf) {
            if out.write_all(&buf[..n]).and_then(|()| out.flush()).is_err() {
                break;
            }
        }
        // Nobody reads any more: the session ends.
        let _ = far.shutdown(Shutdown::Both);
    });
    let end = join(c, to, near);
    // The last bytes still go out.
    let _ = output.join();
    end
}

/// Forwards each connection to `port` of this machine's loopback, until the
/// command is stopped. One that fails says why and leaves the others.
pub fn listen(c: &Client, to: &Target, port: u16) -> Result<()> {
    let listener = TcpListener::bind((Ipv4Addr::LOCALHOST, port))
        .with_context(|| format!("cannot listen on 127.0.0.1:{port}"))?;
    println!("{} -> {}", listener.local_addr()?, to.name);
    std::io::stdout().flush()?;
    std::thread::scope(|s| loop {
        let conn = match listener.accept() {
            Ok((conn, _)) => conn,
            Err(e) => {
                eprintln!("axe: cannot take a connection: {e}");
                std::thread::sleep(Duration::from_secs(1));
                continue;
            }
        };
        s.spawn(move || {
            let _ = conn.set_nodelay(true);
            if let Err(e) = join(c, to, conn) {
                eprintln!("axe: {e:#}");
            }
        });
    })
}
