//! Time that stands still until a test moves it, for the model suites
//! beside this file. Every way the standard library, SQLite and tokio read
//! the time, and nearly every way they wait for it, ends in one of the
//! functions below, which take the place of the C library's in this test
//! program:
//!
//! - [`set`]: the clock of one thread, for a sequence that runs on it alone;
//! - [`follow`]: one clock for the threads that take it up, moved by one of
//!   them. They wait as they always do;
//! - [`Shared`]: one clock for whole processes. A wait with a time limit
//!   lasts until that time comes on the shared clock, so while the clock
//!   stands still a process that waits really sleeps, and [`Shared::quiet`]
//!   can tell that nobody has anything left to do.
//!
//! A wait for another thread with a time limit (`Condvar::wait_timeout`,
//! `recv_timeout`, `park_timeout`) goes to the kernel by itself, with a
//! time read here, which the kernel's own clock does not reach: the limit
//! never comes. Nothing the suites look at may hang on one.
//!
//! In the process that moves the clock a sleep of some length is a real one. Its
//! threads share locks with the one that moves it: SQLite sleeps between two
//! tries at a lock of its files while it has the server's connection, and
//! nobody would end that sleep if the mover waits for that connection.
//!
//! All else in the test program keeps the real time.
use std::cell::Cell;
use std::collections::BTreeMap;
use std::fs::File;
use std::os::fd::RawFd;
use std::os::unix::fs::FileExt;
use std::path::{Path, PathBuf};
use std::sync::atomic::{
    AtomicBool, AtomicI64, AtomicPtr, AtomicU64, AtomicUsize, Ordering::SeqCst,
};

const SECOND: i64 = 1_000_000_000;
/// A sleep no longer than this, and a wait for a socket that is no longer
/// than [`EXACT`], is how a loop looks again at something: every
/// [`Shared::nudge`] ends it, no time passes. (Such a loop must go by the
/// clock, not by how often it slept.)
const SHORT: i64 = SECOND / 50;
/// A longer sleep up to this one ends just when it should, for the loops
/// that count their sleeps: [`Shared::pass`] stops there. Still longer ones
/// may end up to one pass late.
const EXACT: i64 = SECOND / 4;
/// How many threads can be in such a sleep at once.
const SLOTS: usize = 64;
/// How many machines can sleep, each by itself.
const MACHINES: usize = 2;

thread_local! {
    static OWN: Cell<Option<i64>> = const { Cell::new(None) };
    static FOLLOWS: Cell<Option<&'static AtomicI64>> = const { Cell::new(None) };
    /// This thread does not wait by the shared clock: it moves it.
    static REAL: Cell<bool> = const { Cell::new(false) };
}

/// Sets this thread's own clock (seconds since 1970); `None`: the real one.
pub fn set(to: Option<i64>) {
    OWN.set(to.map(|s| s * SECOND));
}

/// This thread reads `clock` (nanoseconds since 1970) from now on; `None`:
/// the real one.
pub fn follow(clock: Option<&'static AtomicI64>) {
    FOLLOWS.set(clock);
}

/// Its own time, set or followed.
fn own() -> Option<i64> {
    let follows = || FOLLOWS.try_with(Cell::get).ok().flatten();
    OWN.try_with(Cell::get)
        .ok()
        .flatten()
        .or_else(|| follows().map(|c| c.load(SeqCst)))
}

/// What the processes on one clock share: a mapped file.
#[repr(C)]
struct Page {
    now: AtomicI64,
    /// How often the waiting were woken. Those who wait since an even count
    /// watch the second pipe, the others the first.
    turn: AtomicU64,
    /// The pipes: (read, write) ends, the same numbers in every process.
    pipes: [[AtomicI64; 2]; 2],
    /// When the exact sleeps end; 0: none.
    ends: [AtomicI64; SLOTS],
    /// How long the machine of each process that joined was asleep: its
    /// monotonic clock did not count that.
    slept: [AtomicI64; MACHINES],
}

static PAGE: AtomicPtr<Page> = AtomicPtr::new(std::ptr::null_mut());
/// The machine this process is on ([`join`]).
static MACHINE: AtomicUsize = AtomicUsize::new(usize::MAX);
/// This process moves the shared clock.
static MOVES: AtomicBool = AtomicBool::new(false);
/// The real sleeps of its threads, who have something left to do: how many
/// last, and above that ([`BEGUN`]) how many began.
static SLEEPS: AtomicU64 = AtomicU64::new(0);
const BEGUN: u64 = 1 << 32;

fn page() -> Option<&'static Page> {
    // SAFETY: null, or a mapping that is never undone.
    unsafe { PAGE.load(SeqCst).as_ref() }
}

/// The shared clock, when this thread waits by it.
fn shared() -> Option<&'static Page> {
    page().filter(|_| !REAL.try_with(Cell::get).unwrap_or(true) && own().is_none())
}

fn now() -> Option<i64> {
    own().or_else(|| page().map(|p| p.now.load(SeqCst)))
}

/// What clock `id` lags behind, on this process's machine: the time it was
/// asleep, which `CLOCK_BOOTTIME` and the wall clock count.
fn lag(id: libc::clockid_t) -> i64 {
    let slept = page().and_then(|p| p.slept.get(MACHINE.load(SeqCst)));
    let slept = slept.filter(|_| id == libc::CLOCK_MONOTONIC && own().is_none());
    slept.map_or(0, |s| s.load(SeqCst))
}

/// Whoever moves the shared clock.
#[derive(Clone)]
pub struct Shared {
    page: &'static Page,
    /// Where it is kept.
    pub file: PathBuf,
}

impl Shared {
    /// Puts this process on a new clock kept in `file`, which starts at
    /// `begin`; the calling thread reads it too, but really waits
    /// where it waits. Processes it starts [`join`] the clock.
    pub fn create(file: &Path, begin: i64) -> Shared {
        let len = std::mem::size_of::<Page>() as u64;
        std::fs::File::create(file).unwrap().set_len(len).unwrap();
        REAL.set(true);
        MOVES.store(true, SeqCst);
        let page = map(file);
        for pipe in &page.pipes {
            let mut fds = [0 as RawFd; 2];
            // SAFETY: a place for two numbers. Inherited by the processes
            // this one starts; `join` ends that for theirs.
            assert_eq!(
                unsafe { libc::pipe2(fds.as_mut_ptr(), libc::O_NONBLOCK) },
                0
            );
            for (at, fd) in pipe.iter().zip(fds) {
                at.store(fd.into(), SeqCst);
            }
        }
        page.now.store(begin * SECOND, SeqCst);
        PAGE.store(std::ptr::from_ref(page).cast_mut(), SeqCst);
        Shared {
            page,
            file: file.into(),
        }
    }

    pub fn now(&self) -> i64 {
        self.page.now.load(SeqCst) / SECOND
    }

    /// Starts again at `to`, once no other process is on the clock.
    pub fn reset(&self, to: i64) {
        self.page.now.store(to * SECOND, SeqCst);
        let zero = |all: &[AtomicI64]| all.iter().for_each(|e| e.store(0, SeqCst));
        zero(&self.page.ends);
        zero(&self.page.slept);
    }

    /// `machine` was asleep for the last `secs` seconds.
    pub fn slept(&self, machine: usize, secs: i64) {
        self.page.slept[machine].fetch_add(secs * SECOND, SeqCst);
    }

    /// Lets time pass up to `end` (seconds), or until the first exact sleep
    /// is over; `false`: that came first. Whoever waited for a time that has
    /// come goes on.
    pub fn pass(&self, end: i64) -> bool {
        let end = end * SECOND;
        // One that is over and still here is of a process that died.
        let now = self.page.now.load(SeqCst);
        let ends = self.page.ends.iter().map(|e| {
            let at = e.load(SeqCst);
            if at <= now {
                e.store(0, SeqCst);
                return 0;
            }
            at
        });
        let next = ends.filter(|e| *e != 0).min().unwrap_or(end).min(end);
        self.page.now.store(next, SeqCst);
        self.nudge();
        next == end
    }

    /// Ends the short waits: every loop looks again.
    pub fn nudge(&self) {
        let turn = self.page.turn.load(SeqCst);
        let end = |pipe: u64, side: usize| {
            self.page.pipes[(pipe % 2) as usize][side].load(SeqCst) as RawFd
        };
        let mut b = [0u8; 8];
        // SAFETY: both pipes stay open as long as this process.
        unsafe {
            // The pipe of the next turn is empty again before that begins.
            while libc::read(end(turn, 0), b.as_mut_ptr().cast(), b.len()) > 0 {}
            self.page.turn.store(turn + 1, SeqCst);
            assert_eq!(libc::write(end(turn + 1, 1), b.as_ptr().cast(), 1), 1);
        }
    }

    /// Whether every thread of this process but the calling one, and of all
    /// processes under it, sleeps and did since the last look `before`.
    pub fn quiet(&self, threads: &mut Threads) -> bool {
        let sleeps = SLEEPS.load(SeqCst);
        sleeps.is_multiple_of(BEGUN) && threads.asleep() && SLEEPS.load(SeqCst) == sleeps
    }
}

/// Puts this process, on machine number `machine`, on the clock kept in
/// `file` ([`Shared::create`]).
pub fn join(file: &Path, machine: usize) {
    let page = map(file);
    MACHINE.store(machine, SeqCst);
    for fd in page.pipes.iter().flatten() {
        // SAFETY: a number of ours.
        unsafe { libc::fcntl(fd.load(SeqCst) as RawFd, libc::F_SETFD, libc::FD_CLOEXEC) };
    }
    PAGE.store(std::ptr::from_ref(page).cast_mut(), SeqCst);
}

fn map(file: &Path) -> &'static Page {
    use std::os::fd::AsRawFd;
    let f = std::fs::File::options()
        .read(true)
        .write(true)
        .open(file)
        .unwrap();
    // SAFETY: the file is as long as a page, and all in it is atomic.
    unsafe {
        let at = libc::mmap(
            std::ptr::null_mut(),
            std::mem::size_of::<Page>(),
            libc::PROT_READ | libc::PROT_WRITE,
            libc::MAP_SHARED,
            f.as_raw_fd(),
            0,
        );
        assert_ne!(at, libc::MAP_FAILED);
        &*at.cast::<Page>()
    }
}

/// Waits until `fd` has something (`true`) or `limit` passed on the shared
/// clock; a `short` wait ends at the next nudge too. As the kernel's timers,
/// it does not count the time its machine is asleep.
fn wait(p: &Page, fd: Option<RawFd>, limit: i64, short: bool) -> bool {
    let awake = || p.now.load(SeqCst) - lag(libc::CLOCK_MONOTONIC);
    let end = awake().saturating_add(limit);
    loop {
        let turn = p.turn.load(SeqCst);
        if awake() >= end {
            return false;
        }
        let woken = p.pipes[((turn + 1) % 2) as usize][0].load(SeqCst) as RawFd;
        let mut fds = [woken, fd.unwrap_or(-1)].map(|fd| libc::pollfd {
            fd,
            events: libc::POLLIN,
            revents: 0,
        });
        // SAFETY: two entries.
        let r = unsafe { libc::ppoll(fds.as_mut_ptr(), 2, std::ptr::null(), std::ptr::null()) };
        if r > 0 && fds[1].revents != 0 {
            return true;
        }
        if short && p.turn.load(SeqCst) != turn {
            return false;
        }
    }
}

fn sleep(p: &Page, d: i64) {
    let exact = d > SHORT && d <= EXACT;
    let end = p.now.load(SeqCst) + d;
    let slot = exact.then(|| {
        let free = |e: &&AtomicI64| e.compare_exchange(0, end, SeqCst, SeqCst).is_ok();
        p.ends.iter().find(free).expect("a free slot")
    });
    wait(p, None, d, d <= SHORT);
    if let Some(s) = slot {
        s.store(0, SeqCst);
    }
}

fn nanos(t: &libc::timespec) -> i64 {
    t.tv_sec.saturating_mul(SECOND).saturating_add(t.tv_nsec)
}

fn fail(e: libc::c_int) -> libc::c_int {
    // SAFETY: this thread's own.
    unsafe { *libc::__errno_location() = e };
    -1
}

// SAFETY, all of them: the callers keep to the C library's rules, and each
// passes on what it was given to the same call of the kernel.

#[no_mangle]
extern "C" fn clock_gettime(id: libc::clockid_t, to: *mut libc::timespec) -> libc::c_int {
    let known = matches!(
        id,
        libc::CLOCK_REALTIME | libc::CLOCK_MONOTONIC | libc::CLOCK_BOOTTIME
    );
    match now().filter(|_| known).map(|now| now - lag(id)) {
        Some(now) => unsafe {
            (*to).tv_sec = now / SECOND;
            (*to).tv_nsec = now % SECOND;
            0
        },
        None => unsafe { libc::syscall(libc::SYS_clock_gettime, id, to) as libc::c_int },
    }
}

#[no_mangle]
extern "C" fn gettimeofday(to: *mut libc::timeval, _: *mut libc::c_void) -> libc::c_int {
    let mut t = libc::timespec {
        tv_sec: 0,
        tv_nsec: 0,
    };
    let r = clock_gettime(libc::CLOCK_REALTIME, &mut t);
    unsafe {
        (*to).tv_sec = t.tv_sec;
        (*to).tv_usec = t.tv_nsec / 1000;
    }
    r
}

#[no_mangle]
extern "C" fn clock_nanosleep(
    id: libc::clockid_t,
    flags: libc::c_int,
    t: *const libc::timespec,
    left: *mut libc::timespec,
) -> libc::c_int {
    let shared = shared();
    let until = flags & libc::TIMER_ABSTIME != 0;
    let ours = shared.is_some() && MOVES.load(SeqCst) && !until;
    match shared.filter(|_| !ours) {
        Some(p) => {
            let at = unsafe { nanos(&*t) };
            let left = || at + lag(id) - p.now.load(SeqCst);
            sleep(p, if until { left() } else { at });
            0
        }
        None => {
            SLEEPS.fetch_add(u64::from(ours) * (BEGUN + 1), SeqCst);
            let r = unsafe { libc::syscall(libc::SYS_clock_nanosleep, id, flags, t, left) };
            // This one gives the error itself.
            let e = std::io::Error::last_os_error().raw_os_error();
            SLEEPS.fetch_sub(ours.into(), SeqCst);
            match r {
                0 => 0,
                _ => e.unwrap_or(libc::EINTR),
            }
        }
    }
}

#[no_mangle]
extern "C" fn nanosleep(t: *const libc::timespec, left: *mut libc::timespec) -> libc::c_int {
    match clock_nanosleep(libc::CLOCK_MONOTONIC, 0, t, left) {
        0 => 0,
        e => fail(e),
    }
}

#[no_mangle]
extern "C" fn recv(
    fd: libc::c_int,
    to: *mut libc::c_void,
    len: libc::size_t,
    flags: libc::c_int,
) -> libc::ssize_t {
    if let Some(p) = shared() {
        let mut t = libc::timeval {
            tv_sec: 0,
            tv_usec: 0,
        };
        let mut size = std::mem::size_of_val(&t) as libc::socklen_t;
        let at = std::ptr::from_mut(&mut t).cast();
        unsafe { libc::getsockopt(fd, libc::SOL_SOCKET, libc::SO_RCVTIMEO, at, &mut size) };
        let limit = t.tv_sec * SECOND + t.tv_usec * 1000;
        if limit > 0 && flags & libc::MSG_DONTWAIT == 0 && !wait(p, Some(fd), limit, limit <= EXACT)
        {
            return fail(libc::EAGAIN) as libc::ssize_t;
        }
    }
    let none = std::ptr::null_mut::<libc::c_void>();
    unsafe { libc::syscall(libc::SYS_recvfrom, fd, to, len, flags, none, none) as libc::ssize_t }
}

#[no_mangle]
extern "C" fn epoll_wait(
    fd: libc::c_int,
    to: *mut libc::epoll_event,
    max: libc::c_int,
    limit: libc::c_int,
) -> libc::c_int {
    let mut limit = limit;
    if let Some(p) = shared().filter(|_| limit > 0) {
        wait(p, Some(fd), i64::from(limit) * 1_000_000, false);
        limit = 0;
    }
    let none = std::ptr::null_mut::<libc::c_void>();
    unsafe { libc::syscall(libc::SYS_epoll_pwait, fd, to, max, limit, none, 8) as libc::c_int }
}

/// The threads of this process and of all below it, as [`Shared::quiet`]
/// last saw them.
#[derive(Default)]
pub struct Threads(BTreeMap<i32, Thread>);

struct Thread {
    stat: File,
    schedstat: File,
    children: File,
    /// How often it ran.
    ran: Option<u64>,
}

impl Thread {
    fn open(dir: &Path) -> Option<Thread> {
        let open = |f: &str| File::open(dir.join(f)).ok();
        Some(Thread {
            stat: open("stat")?,
            schedstat: open("schedstat")?,
            children: open("children")?,
            ran: None,
        })
    }

    /// `None`: it ended.
    fn read(f: &File) -> Option<String> {
        let mut b = [0; 1024];
        let n = f.read_at(&mut b, 0).ok().filter(|n| *n > 0)?;
        Some(String::from_utf8_lossy(&b[..n]).into_owned())
    }

    fn sleeps(&self) -> bool {
        let stat = Thread::read(&self.stat);
        let state = stat.as_deref().and_then(|s| s.rsplit_once(") "));
        state.is_none_or(|(_, s)| s.starts_with(['S', 'Z', 'T', 'X']))
    }
}

impl Threads {
    /// Whether all but this thread sleep and none ran since the last look.
    fn asleep(&mut self) -> bool {
        let me = unsafe { libc::syscall(libc::SYS_gettid) } as i32;
        // One that runs answers for all.
        if self.0.iter().any(|(tid, t)| *tid != me && !t.sleeps()) {
            return false;
        }
        let mut seen = BTreeMap::new();
        let mut quiet = true;
        let mut left = vec![std::process::id() as i32];
        while let Some(pid) = left.pop() {
            let Ok(tasks) = std::fs::read_dir(format!("/proc/{pid}/task")) else {
                continue;
            };
            for t in tasks.flatten() {
                let tid: i32 = t.file_name().to_string_lossy().parse().unwrap();
                let known = self.0.remove(&tid);
                let known = known.filter(|k| Thread::read(&k.stat).is_some());
                let Some(mut k) = known.or_else(|| Thread::open(&t.path())) else {
                    quiet = false;
                    continue;
                };
                let children = Thread::read(&k.children).unwrap_or_default();
                left.extend(
                    children
                        .split_whitespace()
                        .filter_map(|c| c.parse::<i32>().ok()),
                );
                if tid != me {
                    let ran = Thread::read(&k.schedstat);
                    let ran = ran.and_then(|r| r.split_whitespace().last()?.parse().ok());
                    quiet &= k.sleeps() && ran.is_some() && ran == k.ran;
                    k.ran = ran;
                }
                seen.insert(tid, k);
            }
        }
        // One that is gone may have left something to do.
        quiet &= self.0.is_empty();
        self.0 = seen;
        quiet
    }
}
