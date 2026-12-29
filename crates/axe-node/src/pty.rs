//! A login shell on a pseudo-terminal of this machine, and the byte stream
//! that carries it (`axe pty --stdio`, which Axe Desktop's Terminal widget
//! runs for a local shell, and a node for an `axe shell`).
//!
//! The stream is frames both ways: one byte for the kind (0 terminal bytes,
//! 1 JSON control), the payload's length (u32, big endian) and the payload.
//! What is typed and shown is only ever in the frames: never in a log or an
//! error.
use std::fs::File;
use std::io::{self, Read, Write};
use std::os::fd::{AsFd, AsRawFd, FromRawFd, OwnedFd, RawFd};
use std::os::unix::process::{CommandExt, ExitStatusExt};
use std::path::Path;
use std::process::{Command, ExitStatus, Stdio};
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{mpsc, Arc};
use std::time::{Duration, Instant};

use axe_core::telemetry::child::{Child, Start};
use axe_core::telemetry::names::Program;
use serde::{Deserialize, Serialize};

const BYTES: u8 = 0;
const CONTROL: u8 = 1;
/// The most terminal bytes in one frame out.
const CHUNK: usize = 32 * 1024;
/// The longest frame taken in.
const MAX_FRAME: usize = 1024 * 1024;
/// The most typed bytes held for a program that does not read them.
const MAX_TYPED: usize = 512 * 1024;
/// How long a session's processes have to end after the hangup.
const HANGUP_GRACE: Duration = Duration::from_secs(1);
/// How long what a finished shell had written may take to read.
const DRAIN: Duration = Duration::from_secs(2);

/// To the shell.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum In {
    Resize {
        cols: u16,
        rows: u16,
    },
    /// To what runs in the foreground, as the keyboard would send it.
    Signal {
        signal: Signal,
    },
}

#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "UPPERCASE")]
pub enum Signal {
    Hup,
    Int,
    Quit,
    Term,
    Kill,
}

/// From the shell.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum Out {
    Ready,
    /// The last frame, after all output.
    Exit {
        #[serde(skip_serializing_if = "Option::is_none")]
        code: Option<i32>,
        #[serde(skip_serializing_if = "Option::is_none")]
        signal: Option<i32>,
    },
    Error {
        message: String,
    },
}

pub enum Frame {
    Bytes(Vec<u8>),
    Control(Vec<u8>),
}

/// The next frame; `None` at the end of the stream.
pub fn read_frame(r: &mut impl Read) -> io::Result<Option<Frame>> {
    let mut head = [0u8; 5];
    match r.read_exact(&mut head) {
        Err(e) if e.kind() == io::ErrorKind::UnexpectedEof => return Ok(None),
        other => other?,
    }
    let len = u32::from_be_bytes([head[1], head[2], head[3], head[4]]) as usize;
    if len > MAX_FRAME || head[0] > CONTROL {
        return Err(io::ErrorKind::InvalidData.into());
    }
    let mut payload = vec![0; len];
    r.read_exact(&mut payload)?;
    Ok(Some(match head[0] {
        BYTES => Frame::Bytes(payload),
        _ => Frame::Control(payload),
    }))
}

/// The first whole frame of `held`, taken; `None` while more is to come.
pub fn take_frame(held: &mut Vec<u8>) -> io::Result<Option<Frame>> {
    let mut rest = held.as_slice();
    match read_frame(&mut rest) {
        Ok(None) => Ok(None),
        Err(e) if e.kind() == io::ErrorKind::UnexpectedEof => Ok(None),
        Err(e) => Err(e),
        Ok(frame) => {
            let taken = held.len() - rest.len();
            held.drain(..taken);
            Ok(frame)
        }
    }
}

impl Frame {
    /// The frame as the stream carries it.
    pub fn encode(kind: fn(Vec<u8>) -> Frame, payload: &[u8]) -> Vec<u8> {
        let kind = match kind(Vec::new()) {
            Frame::Bytes(_) => BYTES,
            Frame::Control(_) => CONTROL,
        };
        let mut frame = Vec::with_capacity(5 + payload.len());
        frame.push(kind);
        frame.extend((payload.len() as u32).to_be_bytes());
        frame.extend(payload);
        frame
    }
}

fn write_frame(w: &mut impl Write, frame: &[u8]) -> io::Result<()> {
    w.write_all(frame)?;
    w.flush()
}

pub fn write_bytes(w: &mut impl Write, bytes: &[u8]) -> io::Result<()> {
    write_frame(w, &Frame::encode(Frame::Bytes, bytes))
}

pub fn write_control(w: &mut impl Write, control: &impl Serialize) -> io::Result<()> {
    let control = serde_json::to_vec(control)?;
    write_frame(w, &Frame::encode(Frame::Control, &control))
}

fn check(rc: libc::c_int) -> io::Result<libc::c_int> {
    if rc == -1 {
        return Err(io::Error::last_os_error());
    }
    Ok(rc)
}

fn winsize(cols: u16, rows: u16) -> libc::winsize {
    libc::winsize {
        ws_row: rows.max(1),
        ws_col: cols.max(1),
        ws_xpixel: 0,
        ws_ypixel: 0,
    }
}

/// The user's shell: `$SHELL`, else the one of their account, else `/bin/sh`.
fn login_shell() -> String {
    let usable = |s: &String| Path::new(s).is_absolute() && Path::new(s).exists();
    std::env::var("SHELL")
        .ok()
        .filter(usable)
        .or_else(|| account_shell().filter(usable))
        .unwrap_or_else(|| "/bin/sh".into())
}

fn account_shell() -> Option<String> {
    let mut buf = vec![0 as libc::c_char; 16 * 1024];
    // SAFETY: passwd is plain data, filled by the call below.
    let mut pw: libc::passwd = unsafe { std::mem::zeroed() };
    let mut found = std::ptr::null_mut();
    // SAFETY: every pointer is valid for the call and `buf` outlives `pw`.
    unsafe {
        let rc = libc::getpwuid_r(
            libc::getuid(),
            &mut pw,
            buf.as_mut_ptr(),
            buf.len(),
            &mut found,
        );
        if rc != 0 || found.is_null() || pw.pw_shell.is_null() {
            return None;
        }
        let shell = std::ffi::CStr::from_ptr(pw.pw_shell);
        shell.to_str().ok().map(String::from)
    }
}

/// Every process id of this machine.
#[cfg(target_os = "linux")]
fn all_pids() -> Vec<libc::pid_t> {
    std::fs::read_dir("/proc")
        .into_iter()
        .flatten()
        .filter_map(|e| e.ok()?.file_name().to_str()?.parse().ok())
        .collect()
}

#[cfg(target_os = "macos")]
pub(crate) fn all_pids() -> Vec<libc::pid_t> {
    let mut pids: Vec<libc::pid_t> = vec![0; 32 * 1024];
    let bytes = std::mem::size_of_val(pids.as_slice()) as libc::c_int;
    // SAFETY: the buffer is `bytes` long.
    let n = unsafe { libc::proc_listallpids(pids.as_mut_ptr().cast(), bytes) };
    pids.truncate(n.max(0) as usize);
    pids
}

/// A login shell with a terminal of its own.
pub struct Pty {
    master: OwnedFd,
    /// The shell's process id, and so its session's.
    pid: libc::pid_t,
}

impl Pty {
    /// Starts the user's shell in their home. The handle beside it is for
    /// [`Pty::serve`], which waits for the shell. With `owner` it keeps this
    /// process's `AXE_TOKEN`, made for this one shell, and else no token.
    pub fn open(cols: u16, rows: u16, owner: bool) -> io::Result<(Pty, Child)> {
        let (mut master, mut slave): (RawFd, RawFd) = (-1, -1);
        let mut size = winsize(cols, rows);
        // SAFETY: valid pointers; the name and the settings are left out.
        let (master, slave) = unsafe {
            check(libc::openpty(
                &mut master,
                &mut slave,
                std::ptr::null_mut(),
                std::ptr::null_mut(),
                &raw mut size,
            ))?;
            (OwnedFd::from_raw_fd(master), OwnedFd::from_raw_fd(slave))
        };
        for fd in [&master, &slave] {
            // SAFETY: an open descriptor of ours.
            check(unsafe { libc::fcntl(fd.as_raw_fd(), libc::F_SETFD, libc::FD_CLOEXEC) })?;
        }

        let shell = login_shell();
        let name = Path::new(&shell).file_name().unwrap_or_default();
        let mut cmd = Command::new(&shell);
        // A leading dash makes it a login shell, which reads the user's PATH:
        // an app started from the Finder has only the system's.
        cmd.arg0(format!("-{}", name.to_string_lossy()))
            .stdin(Stdio::from(slave.try_clone()?))
            .stdout(Stdio::from(slave.try_clone()?))
            .stderr(Stdio::from(slave))
            .env("TERM", "xterm-256color")
            .env("COLORTERM", "truecolor")
            .env("TERM_PROGRAM", "axe")
            .env_remove("TERM_PROGRAM_VERSION");
        if let Some(home) = dirs::home_dir().filter(|h| h.is_dir()) {
            cmd.current_dir(home);
        }
        for (key, _) in std::env::vars_os() {
            let k = key.to_string_lossy();
            let token = k.starts_with("AXE_TOKEN") || k.starts_with("AXE_OPS_TOKEN");
            if token && !(owner && k == "AXE_TOKEN") {
                cmd.env_remove(&key);
            }
        }
        // An app started from the Finder has no language: without UTF-8 a
        // shell breaks anything but ASCII.
        if ["LC_ALL", "LC_CTYPE", "LANG"]
            .iter()
            .all(|k| std::env::var_os(k).is_none_or(|v| v.is_empty()))
        {
            let utf8 = if cfg!(target_os = "macos") {
                "en_US.UTF-8"
            } else {
                "C.UTF-8"
            };
            cmd.env("LANG", utf8);
        }
        // SAFETY: only async-signal-safe calls between fork and exec.
        unsafe {
            cmd.pre_exec(|| {
                check(libc::setsid())?;
                check(libc::ioctl(0, libc::TIOCSCTTY as _, 0))?;
                Ok(())
            });
        }
        let child = cmd.spawn_as(Program::Shell)?;
        let pid = child.id() as libc::pid_t;
        Ok((Pty { master, pid }, child))
    }

    pub fn resize(&self, cols: u16, rows: u16) {
        let size = winsize(cols, rows);
        // SAFETY: an open descriptor and a valid size.
        unsafe { libc::ioctl(self.master.as_raw_fd(), libc::TIOCSWINSZ as _, &size) };
    }

    pub fn signal(&self, signal: Signal) {
        let signal = match signal {
            Signal::Hup => libc::SIGHUP,
            Signal::Int => libc::SIGINT,
            Signal::Quit => libc::SIGQUIT,
            Signal::Term => libc::SIGTERM,
            Signal::Kill => libc::SIGKILL,
        };
        // SAFETY: a group of the shell's own terminal.
        unsafe {
            let group = libc::tcgetpgrp(self.master.as_raw_fd());
            if group > 0 {
                libc::killpg(group, signal);
            }
        }
    }

    /// The processes of the shell's session: its jobs too, in the background
    /// or not, and not what made a session of its own (a `tmux` server).
    fn members(&self) -> Vec<libc::pid_t> {
        all_pids()
            .into_iter()
            // SAFETY: only asks; a process that is gone is an error.
            .filter(|&p| p > 0 && unsafe { libc::getsid(p) } == self.pid)
            .collect()
    }

    /// Ends the session: a hangup, as a closed terminal window sends, then a
    /// kill for what is still there.
    pub fn end(&self) {
        for (signals, grace) in [
            (&[libc::SIGHUP, libc::SIGCONT][..], HANGUP_GRACE),
            (&[libc::SIGKILL][..], HANGUP_GRACE),
        ] {
            let until = Instant::now() + grace;
            let mut told = Vec::new();
            loop {
                let members = self.members();
                if members.is_empty() {
                    return;
                }
                for p in members {
                    if told.contains(&p) {
                        continue;
                    }
                    told.push(p);
                    for s in signals {
                        // SAFETY: a process of this session.
                        unsafe { libc::kill(p, *s) };
                    }
                }
                if Instant::now() >= until {
                    break;
                }
                std::thread::sleep(Duration::from_millis(20));
            }
        }
    }

    /// Carries the shell over `input` and `output` until it exits. The end of
    /// `input` ends the session, so nothing outlives whoever opened it.
    pub fn serve(
        self,
        mut child: Child,
        mut input: impl Read + AsRawFd + Send + 'static,
        output: &mut impl Write,
    ) -> io::Result<ExitStatus> {
        let mut screen = File::from(self.master.try_clone()?);
        let mut keyboard = File::from(self.master.try_clone()?);
        let pty = Arc::new(self);

        // Its own thread: a program that does not read its input would
        // otherwise hold up a resize, and the end.
        let (typed, to_type) = mpsc::channel::<Vec<u8>>();
        let held = Arc::new(AtomicUsize::new(0));
        let unread = held.clone();
        std::thread::spawn(move || {
            for bytes in to_type {
                if keyboard.write_all(&bytes).is_err() {
                    return;
                }
                unread.fetch_sub(bytes.len(), Ordering::SeqCst);
            }
        });
        let p = pty.clone();
        std::thread::spawn(move || {
            while let Ok(Some(frame)) = read_frame(&mut input) {
                match frame {
                    Frame::Bytes(b) => {
                        held.fetch_add(b.len(), Ordering::SeqCst);
                        if typed.send(b).is_err() {
                            // The keyboard is gone, and so its count.
                            held.store(0, Ordering::SeqCst);
                        }
                    }
                    Frame::Control(c) => match serde_json::from_slice(&c) {
                        Ok(In::Resize { cols, rows }) => p.resize(cols, rows),
                        Ok(In::Signal { signal }) => p.signal(signal),
                        Err(_) => {}
                    },
                }
                // Whoever types waits for the program, but may leave.
                while held.load(Ordering::SeqCst) > MAX_TYPED && !hung_up(&input) {
                    std::thread::sleep(Duration::from_millis(20));
                }
                if held.load(Ordering::SeqCst) > MAX_TYPED {
                    break;
                }
            }
            p.end();
        });

        let (exited, ended) = io::pipe()?;
        let p = pty.clone();
        let waiter = std::thread::spawn(move || {
            let status = child.wait();
            p.end();
            drop(ended);
            status
        });

        let mut buf = vec![0; CHUNK];
        // Once the shell is over: how long what it had written may take.
        let mut until: Option<Instant> = None;
        // Whoever reads this has gone: no error of the shell's.
        let mut reader_gone = write_control(output, &Out::Ready).is_err();
        while !until.is_some_and(|u| reader_gone || Instant::now() >= u) {
            let mut fds = [screen.as_raw_fd(), exited.as_raw_fd()].map(|fd| libc::pollfd {
                fd,
                events: libc::POLLIN,
                revents: 0,
            });
            // A process that left the session may hold the terminal open.
            let over = until.is_some();
            let (n, wait) = if over { (1, 200) } else { (2, -1) };
            // SAFETY: `n` valid entries.
            let ready = unsafe { libc::poll(fds.as_mut_ptr(), n, wait) };
            if ready == -1 {
                let e = io::Error::last_os_error();
                if e.kind() == io::ErrorKind::Interrupted {
                    continue;
                }
                return Err(e);
            }
            if fds[1].revents != 0 {
                until = Some(Instant::now() + DRAIN);
            }
            if fds[0].revents != 0 {
                match screen.read(&mut buf) {
                    Ok(n) if n > 0 => {
                        if !reader_gone && write_bytes(output, &buf[..n]).is_err() {
                            reader_gone = true;
                            pty.end();
                        }
                        continue;
                    }
                    Err(e) if e.kind() == io::ErrorKind::Interrupted => continue,
                    // Linux says EIO once nothing has the terminal open.
                    _ => break,
                }
            }
            if over {
                break;
            }
        }
        let status = waiter.join().map_err(|_| io::ErrorKind::Other)??;
        let exit = Out::Exit {
            code: status.code(),
            signal: status.signal(),
        };
        if !reader_gone {
            let _ = write_control(output, &exit);
        }
        Ok(status)
    }
}

/// Whether the other end of `input` is gone, with bytes left to read or not.
fn hung_up(input: &impl AsRawFd) -> bool {
    let mut fd = libc::pollfd {
        fd: input.as_raw_fd(),
        events: 0,
        revents: 0,
    };
    // SAFETY: one valid entry.
    unsafe { libc::poll(&mut fd, 1, 0) == 1 }
}

/// `axe pty --stdio`: the user's shell over this process's stdin and stdout.
pub fn serve_stdio(cols: u16, rows: u16, owner: bool) -> io::Result<()> {
    // Not `io::stdout()`: it looks for line ends in every write.
    let mut out = File::from(io::stdout().as_fd().try_clone_to_owned()?);
    let (pty, child) = match Pty::open(cols, rows, owner) {
        Ok(p) => p,
        Err(e) => {
            let message = e.to_string();
            return write_control(&mut out, &Out::Error { message });
        }
    };
    pty.serve(child, io::stdin(), &mut out).map(drop)
}
