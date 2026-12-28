//! `axe shell` (`axe tunnel shell`): the owner's end of a shell on a node
//! (`GET /api/tunnels/dial?protocol=shell`), on this terminal.
use std::io::{self, IsTerminal, Read, Write};
use std::net::Shutdown;
use std::os::fd::AsRawFd;
use std::os::unix::net::UnixStream;
use std::sync::{Arc, Mutex};

use anyhow::{bail, Context, Result};
use axe_node::pty::{read_frame, write_bytes, write_control, Frame, In, Out};
use axe_node::tunnel::{relay, Side, LOST};
use signal_hook::consts::{SIGHUP, SIGINT, SIGTERM, SIGWINCH};

use crate::client::Client;

/// The size of the terminal on stdin.
fn size() -> (u16, u16) {
    // SAFETY: winsize is plain data, and the pointer is valid for the call.
    let size = unsafe {
        let mut size: libc::winsize = std::mem::zeroed();
        libc::ioctl(0, libc::TIOCGWINSZ as _, &mut size);
        size
    };
    match (size.ws_col, size.ws_row) {
        (0, _) | (_, 0) => (80, 24),
        size => size,
    }
}

/// The terminal passes every key on, until this is dropped.
struct Raw(libc::termios);

impl Raw {
    fn new() -> io::Result<Raw> {
        let fd = io::stdin().as_raw_fd();
        // SAFETY: termios is plain data, and the pointers are valid.
        unsafe {
            let mut old: libc::termios = std::mem::zeroed();
            if libc::tcgetattr(fd, &mut old) == -1 {
                return Err(io::Error::last_os_error());
            }
            let mut raw = old;
            libc::cfmakeraw(&mut raw);
            if libc::tcsetattr(fd, libc::TCSANOW, &raw) == -1 {
                return Err(io::Error::last_os_error());
            }
            Ok(Raw(old))
        }
    }
}

impl Drop for Raw {
    fn drop(&mut self) {
        // SAFETY: the settings this terminal had.
        unsafe { libc::tcsetattr(0, libc::TCSANOW, &self.0) };
    }
}

/// Opens a shell on `node` (none: the only one connected) and returns its
/// exit code. With `owner`, `axe` there acts as the owner while it is open.
pub fn run(c: &Client, node: Option<&str>, owner: bool) -> Result<i32> {
    if !(io::stdin().is_terminal() && io::stdout().is_terminal()) {
        bail!("axe shell needs a terminal");
    }
    // Before the size is read, so that no change of it is missed.
    let mut signals = signal_hook::iterator::Signals::new([SIGWINCH])?;
    let (cols, rows) = size();
    let mut path = format!("/api/tunnels/dial?protocol=shell&cols={cols}&rows={rows}");
    if let Some(n) = node {
        path.push_str(&format!("&node={}", crate::node_bind::parse(n)?));
    }
    if owner {
        path.push_str("&owner=1");
    }
    let ws = crate::tunnel_tcp::dial(c, &path)?;
    let (near, mut far) = UnixStream::pair()?;
    // From here on whatever stops this command first restores the terminal.
    for signal in [SIGHUP, SIGINT, SIGTERM] {
        signals.add_signal(signal)?;
    }
    let raw = Raw::new().context("cannot set up the terminal")?;
    let joined = std::thread::spawn(move || relay(near, ws, LOST, Side::Shell));

    // Keys and sizes each come from a thread of their own.
    let to = Arc::new(Mutex::new(far.try_clone()?));
    let keys = Arc::clone(&to);
    std::thread::spawn(move || {
        let mut buf = [0; 16 * 1024];
        while let Ok(n @ 1..) = io::stdin().lock().read(&mut buf) {
            let mut to = keys.lock().unwrap_or_else(|e| e.into_inner());
            if write_bytes(&mut *to, &buf[..n]).is_err() {
                return;
            }
        }
        // The terminal is gone.
        let to = keys.lock().unwrap_or_else(|e| e.into_inner());
        let _ = to.shutdown(Shutdown::Both);
    });
    let hangup = far.try_clone()?;
    std::thread::spawn(move || {
        for signal in signals.forever() {
            if signal != SIGWINCH {
                let _ = hangup.shutdown(Shutdown::Both);
                return;
            }
            let (cols, rows) = size();
            let mut to = to.lock().unwrap_or_else(|e| e.into_inner());
            let _ = write_control(&mut *to, &In::Resize { cols, rows });
        }
    });

    let mut exit = None;
    let mut why = None;
    let mut screen = io::stdout().lock();
    while let Ok(Some(frame)) = read_frame(&mut far) {
        match frame {
            Frame::Bytes(b) => {
                if screen.write_all(&b).and_then(|()| screen.flush()).is_err() {
                    break;
                }
            }
            Frame::Control(c) => match serde_json::from_slice(&c) {
                Ok(Out::Exit { code, signal }) => {
                    exit = code.or(signal.map(|s| 128 + s));
                }
                Ok(Out::Error { message }) => why = Some(message),
                Ok(Out::Ready) | Err(_) => {}
            },
        }
    }
    let _ = far.shutdown(Shutdown::Both);
    let cut = joined.join().ok().and_then(Result::ok).flatten();
    drop(raw);
    match (exit, why.or(cut)) {
        (Some(code), _) => Ok(code),
        (None, Some(why)) => bail!("{why}"),
        (None, None) => bail!("the shell was closed"),
    }
}
