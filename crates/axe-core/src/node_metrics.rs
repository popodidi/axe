//! Node observability: host load and running runs, sampled by the node and
//! kept by the server (`[node_metrics]`, [`crate::config::NodeMetrics`]).
//!
//! Node side: every `sample_seconds` the node builds a [`Sample`] ([`Sampler`])
//! and sends it in its admission report (`POST /api/dispatcher/admission`,
//! field `sample`), so no new channel is needed. An older server ignores the
//! field. Signals on Linux and macOS:
//! - CPU: busy share of the admission probe's aggregate ticks since the
//!   previous sample ([`crate::admission::cpu_busy_percent`]); the first sample
//!   has none;
//! - memory: used is total less available, as measured by the admission probe;
//! - capacity ([`Cgroup`], [`Limits`]): cores are the host's online CPUs, or the
//!   tightest cgroup v2 `cpu.max` quota on the node's own cgroup path (a pod
//!   with a CPU limit). Under a CPU limit, cores used are that cgroup's
//!   `cpu.stat` `usage_usec` per wall second and the CPU percent is of the
//!   limit; otherwise cores used are the busy share times the host cores.
//!   Under the tightest `memory.max`, memory total is that limit and used is
//!   its `memory.current` less `inactive_file` (the working set). Limits set
//!   for the node (`AXE_NODE_CPU_CORES`, `AXE_NODE_MEMORY_BYTES`, [`Limits`])
//!   cap both where no cgroup limit is tighter: a sandbox that hides its
//!   cgroup (gVisor) reports its pod's limits instead of the sandbox's view.
//!   Admission uses the same capacity ([`cpu_capacity`], [`memory_use`]);
//! - load: the 1, 5 and 15 minute averages from `/proc/loadavg` or macOS `getloadavg`;
//! - disk: free (`f_bavail`) and total of the filesystem holding the run
//!   workspaces (`Config::run_root`, or its nearest existing parent);
//! - network (Linux): bytes per second received and sent since the previous sample
//!   on the interfaces of the default route (`/proc/net/route`, counters
//!   from `/proc/net/dev`): the host's traffic to and from its network, all
//!   processes, not only axe; the first sample has none. In a container
//!   these are the container's own interfaces.
//!
//! Each sample also names the node binary's version (`axe --version` of the
//! running node) and the version of the `axe` CLI on the node host, which
//! can differ until the node restarts (`$PATH`, else `~/.local/bin/axe`; read
//! every [`CLI_VERSION_EVERY`]). The server adds its own ([`Series::server_version`]).
//!
//! The activity log's hourly `machine` line comes from the same samples
//! ([`crate::telemetry::machine`]). The charts keep their own tables: the log
//! holds an hour's average and peak in percent, for 7 days, on the node's
//! disk, and can be off; they show every node by the sample or five minutes,
//! in cores and bytes, for up to 90 days.
//!
//! Running runs ([`Runs`]) follow the node's own pools: task runs (agent
//! sessions and routine pre-checks) per task owner (`unowned` for none),
//! bot runs per bot, and the
//! bot services with a live process per owning bot, long-running services
//! apart from scheduled (cron) service runs. A run waiting for resource
//! admission has no process and is not counted.
//!
//! Server side: [`record`] takes each sample; the server's next flush
//! ([`crate::live`]), every 2.5 min, stores it in `node_samples` (the server's
//! receive time, so node clock skew cannot reorder history) and recomputes its
//! `rollup_seconds` bucket in `node_rollups` (avg/max) from the raw rows;
//! [`latest`] and [`query`] add the samples not stored yet, so a
//! chart is current as soon as they arrive (network in
//! `node_net_rollups`, so an older binary's `node_rollups` insert still fits). [`prune`] drops raw rows
//! past `raw_retention_hours` and rollups past `rollup_retention_days`; the
//! server's housekeeping loop runs it every `prune_seconds`. [`query`] serves
//! the web Node view: short ranges read raw samples, long ones rollups
//! ([`RANGES`]).
use crate::telemetry::child::Start as _;
use crate::telemetry::names::Program;
use std::collections::BTreeMap;
use std::path::{Path, PathBuf};

use anyhow::{bail, Context, Result};
use rusqlite::{params, Connection, OptionalExtension};
use serde::{Deserialize, Serialize};

use crate::admission::{self, CpuTimes, HostProbe, Memory, Probe};
use crate::config::NodeMetrics as Cfg;

/// The metrics tables. v53 keys every table by node ([`migrate_per_node`]):
/// `node_samples` by `(node, at)`, the rollups by `(node, bucket)`, so two
/// nodes' samples never collide.
pub const SCHEMA: &str = "
CREATE TABLE IF NOT EXISTS node_samples (
 at INTEGER NOT NULL, node TEXT NOT NULL,
 cpu REAL, mem_used INTEGER, mem_total INTEGER,
 load1 REAL, load5 REAL, load15 REAL, disk_free INTEGER, disk_total INTEGER,
 runs_task INTEGER NOT NULL, runs_bot INTEGER NOT NULL,
 runs_service INTEGER NOT NULL, runs_scheduled INTEGER NOT NULL,
 sample TEXT NOT NULL, net_rx REAL, net_tx REAL,
 PRIMARY KEY (node, at)
);
CREATE TABLE IF NOT EXISTS node_net_rollups (
 node TEXT NOT NULL, bucket INTEGER NOT NULL,
 rx_avg REAL, rx_max REAL, tx_avg REAL, tx_max REAL,
 PRIMARY KEY (node, bucket)
);
CREATE TABLE IF NOT EXISTS node_rollups (
 node TEXT NOT NULL, bucket INTEGER NOT NULL, n INTEGER NOT NULL,
 cpu_avg REAL, cpu_max REAL, mem_used_avg REAL, mem_used_max REAL, mem_total REAL,
 load1_avg REAL, load1_max REAL, disk_free_min REAL,
 task_avg REAL NOT NULL, task_max REAL NOT NULL, bot_avg REAL NOT NULL, bot_max REAL NOT NULL,
 service_avg REAL NOT NULL, service_max REAL NOT NULL,
 scheduled_avg REAL NOT NULL, scheduled_max REAL NOT NULL,
 PRIMARY KEY (node, bucket)
);
";

/// v53: rebuilds the three tables keyed by node. Raw samples keep their
/// node; a rollup from before (it has none) goes to the node of the newest
/// sample, else the first enrolled node, and is dropped when there is
/// neither. A v52 binary's positional rollup insert no longer fits, so
/// going back below v53 means restoring a backup (its sample inserts name
/// their columns and still work; its rollups fail and are logged).
pub fn migrate_per_node(conn: &Connection) -> Result<()> {
    let has_node = |table: &str| -> Result<bool> {
        Ok(conn.query_row(
            "SELECT EXISTS (SELECT 1 FROM pragma_table_info(?1) WHERE name='node' AND pk > 0)",
            [table],
            |r| r.get(0),
        )?)
    };
    let owner: Option<String> = conn
        .query_row(
            "SELECT node FROM node_samples ORDER BY at DESC LIMIT 1",
            [],
            |r| r.get(0),
        )
        .optional()?;
    let owner = match owner {
        Some(n) => Some(n),
        None => conn
            .query_row(
                "SELECT name FROM nodes ORDER BY created_at, name LIMIT 1",
                [],
                |r| r.get(0),
            )
            .optional()?,
    };
    for table in ["node_samples", "node_rollups", "node_net_rollups"] {
        if has_node(table)? {
            continue;
        }
        conn.execute_batch(&format!("ALTER TABLE {table} RENAME TO {table}_v52"))?;
        conn.execute_batch(SCHEMA)?;
        if table == "node_samples" {
            conn.execute_batch(
                "INSERT OR REPLACE INTO node_samples (at, node, cpu, mem_used, mem_total, load1,
                  load5, load15, disk_free, disk_total, runs_task, runs_bot, runs_service,
                  runs_scheduled, sample, net_rx, net_tx)
                 SELECT at, node, cpu, mem_used, mem_total, load1, load5, load15, disk_free,
                  disk_total, runs_task, runs_bot, runs_service, runs_scheduled, sample, net_rx,
                  net_tx FROM node_samples_v52",
            )?;
        } else if let Some(node) = &owner {
            conn.execute(
                &format!("INSERT INTO {table} SELECT ?1, * FROM {table}_v52"),
                [node],
            )?;
        }
        conn.execute_batch(&format!("DROP TABLE {table}_v52"))?;
    }
    Ok(())
}

/// Most names one run kind may list in a sample; the rest fold into `other`.
const MAX_NAMES: usize = 64;
const MAX_NAME_LEN: usize = 64;

/// Running runs by kind, each by name (task owner or bot). See the module docs.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "ts", derive(ts_rs::TS), ts(rename = "NodeRuns"))]
pub struct Runs {
    /// Task runs (agent sessions and routine pre-checks) per task owner
    /// (`unowned` for none; nodes before owner admission: per project).
    #[serde(default)]
    pub task: BTreeMap<String, u32>,
    /// Bot runs per bot.
    #[serde(default)]
    pub bot: BTreeMap<String, u32>,
    /// Long-running services with a live process, per owning bot.
    #[serde(default)]
    pub service: BTreeMap<String, u32>,
    /// Scheduled (cron) service runs in progress, per owning bot.
    #[serde(default)]
    pub scheduled: BTreeMap<String, u32>,
}

impl Runs {
    /// Task, bot, service and scheduled totals.
    pub fn totals(&self) -> [u32; 4] {
        let sum = |m: &BTreeMap<String, u32>| m.values().sum::<u32>();
        [
            sum(&self.task),
            sum(&self.bot),
            sum(&self.service),
            sum(&self.scheduled),
        ]
    }

    /// Bounds a sample from the network: at most [`MAX_NAMES`] names of at
    /// most [`MAX_NAME_LEN`] bytes per kind, the rest summed as `other`.
    fn bounded(mut self) -> Self {
        for m in [
            &mut self.task,
            &mut self.bot,
            &mut self.service,
            &mut self.scheduled,
        ] {
            m.retain(|_, n| *n > 0);
            let long: Vec<String> = m
                .keys()
                .filter(|k| k.is_empty() || k.len() > MAX_NAME_LEN)
                .cloned()
                .collect();
            let mut other: u32 = long.iter().filter_map(|k| m.remove(k)).sum();
            while m.len() > MAX_NAMES {
                let (_, n) = m.pop_last().expect("non-empty");
                other = other.saturating_add(n);
            }
            if other > 0 {
                *m.entry("other".into()).or_default() += other;
            }
        }
        self
    }
}

/// One node sample. `at` is set by the server when it stores the sample.
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[cfg_attr(feature = "ts", derive(ts_rs::TS), ts(rename = "NodeSample"))]
pub struct Sample {
    #[serde(default)]
    pub at: i64,
    /// Busy CPU percent of `cpu_cores` since the previous sample; null on
    /// the first.
    pub cpu_percent: Option<f64>,
    /// CPU capacity in cores: a cgroup CPU limit or `AXE_NODE_CPU_CORES`,
    /// the tighter, else the host's online CPUs. Null from an older node.
    #[serde(default)]
    pub cpu_cores: Option<f64>,
    /// Cores in use since the previous sample; null on the first.
    #[serde(default)]
    pub cpu_used_cores: Option<f64>,
    pub mem_used_bytes: Option<u64>,
    pub mem_total_bytes: Option<u64>,
    pub load1: Option<f64>,
    pub load5: Option<f64>,
    pub load15: Option<f64>,
    /// Free and total bytes of the run workspaces' filesystem (`disk_path`).
    pub disk_free_bytes: Option<u64>,
    pub disk_total_bytes: Option<u64>,
    #[serde(default)]
    pub disk_path: String,
    #[serde(default)]
    pub runs: Runs,
    /// The node binary's `axe --version` string, e.g. `0.5.4 (5437bf3602b8)`.
    #[serde(default)]
    pub node_version: Option<String>,
    /// `axe --version` of the CLI on the node host; null when not found.
    #[serde(default)]
    pub cli_version: Option<String>,
    /// Bytes per second received on the default route's interfaces since
    /// the previous sample; null on the first and from an older node.
    #[serde(default)]
    pub net_rx_bytes_per_second: Option<f64>,
    /// Bytes per second sent, as `net_rx_bytes_per_second`.
    #[serde(default)]
    pub net_tx_bytes_per_second: Option<f64>,
}

/// Raw host readings for one sample; `None` where the read failed.
#[derive(Debug, Clone, Default)]
pub struct Readings {
    pub cpu: Option<CpuTimes>,
    pub memory: Option<Memory>,
    pub load: Option<[f64; 3]>,
    /// Free and total bytes.
    pub disk: Option<(u64, u64)>,
    /// The host's online CPUs.
    pub host_cores: Option<u32>,
    /// Limits on the node's own cgroup path.
    pub cgroup: Cgroup,
    /// Received and sent byte counters of the default route's interfaces.
    pub net: Option<(u64, u64)>,
    /// When the readings were taken, for the cgroup CPU and network windows.
    pub at: Option<std::time::Instant>,
}

/// The tightest cgroup v2 limits on the node's own cgroup path and the
/// usage of the cgroup that sets each; `None` where unlimited or unreadable.
#[derive(Debug, Clone, Copy, Default, PartialEq)]
pub struct Cgroup {
    /// `cpu.max` quota over period, in cores.
    pub cpu_limit_cores: Option<f64>,
    /// `cpu.stat` `usage_usec` of the limiting cgroup.
    pub cpu_usage_usec: Option<u64>,
    /// `memory.max`, bytes.
    pub mem_limit_bytes: Option<u64>,
    /// `memory.current` less `inactive_file` of the limiting cgroup, bytes.
    pub mem_used_bytes: Option<u64>,
}

/// Capacity limits set for the node, for a sandbox whose cgroup limits are
/// hidden from it (a gVisor pod sees its sandbox's CPUs and memory, not its
/// pod limits). Each caps the probe: the host's CPUs and memory, or a cgroup
/// limit when that is looser; a tighter cgroup limit still wins.
#[derive(Debug, Clone, Copy, Default, PartialEq)]
pub struct Limits {
    /// `AXE_NODE_CPU_CORES`: cores, fractional allowed (`1`, `1.5`).
    pub cpu_cores: Option<f64>,
    /// `AXE_NODE_MEMORY_BYTES`: bytes.
    pub memory_bytes: Option<u64>,
}

/// Environment variable of [`Limits::cpu_cores`].
pub const CPU_CORES_ENV: &str = "AXE_NODE_CPU_CORES";
/// Environment variable of [`Limits::memory_bytes`].
pub const MEMORY_BYTES_ENV: &str = "AXE_NODE_MEMORY_BYTES";

impl Limits {
    /// The limits in this process's environment. An unset or empty variable
    /// sets none; an invalid one is ignored with a warning, so a bad value
    /// never stops the node.
    pub fn from_env() -> Limits {
        let var = |k: &str| std::env::var(k).ok().filter(|v| !v.trim().is_empty());
        let (limits, errors) = Limits::parse(
            var(CPU_CORES_ENV).as_deref(),
            var(MEMORY_BYTES_ENV).as_deref(),
        );
        for e in errors {
            crate::warn!("axe node: ignoring {e}");
        }
        limits
    }

    /// Limits from `AXE_NODE_CPU_CORES` and `AXE_NODE_MEMORY_BYTES` values,
    /// and why any value was rejected (it then sets no limit).
    pub fn parse(cpu: Option<&str>, memory: Option<&str>) -> (Limits, Vec<String>) {
        let mut errors = Vec::new();
        let cpu_cores = cpu.and_then(|v| match v.trim().parse::<f64>() {
            Ok(c) if c.is_finite() && c > 0.0 => Some(c),
            _ => {
                errors.push(format!("{CPU_CORES_ENV}={v:?}: not a number of cores > 0"));
                None
            }
        });
        let memory_bytes = memory.and_then(|v| match v.trim().parse::<u64>() {
            Ok(b) if b > 0 => Some(b),
            _ => {
                errors.push(format!(
                    "{MEMORY_BYTES_ENV}={v:?}: not a number of bytes > 0"
                ));
                None
            }
        });
        (
            Limits {
                cpu_cores,
                memory_bytes,
            },
            errors,
        )
    }

    /// The limits for a log line, e.g. `cpu 1 cores, memory 2147483648 bytes`;
    /// `None` when none is set.
    pub fn summary(&self) -> Option<String> {
        let parts: Vec<String> = [
            self.cpu_cores.map(|c| format!("cpu {c} cores")),
            self.memory_bytes.map(|b| format!("memory {b} bytes")),
        ]
        .into_iter()
        .flatten()
        .collect();
        (!parts.is_empty()).then(|| parts.join(", "))
    }
}

/// Where a CPU capacity comes from.
#[derive(Debug, Clone, Copy, PartialEq)]
pub enum CpuCapacity {
    /// The tightest cgroup `cpu.max`: usage is that cgroup's `cpu.stat`.
    Cgroup(f64),
    /// [`Limits::cpu_cores`], at most the host's CPUs: usage is the busy
    /// share of the host's CPUs.
    Limit(f64),
    /// The host's online CPUs.
    Host(f64),
}

impl CpuCapacity {
    pub fn cores(self) -> f64 {
        match self {
            CpuCapacity::Cgroup(c) | CpuCapacity::Limit(c) | CpuCapacity::Host(c) => c,
        }
    }
}

/// The node's CPU capacity: the tightest of a cgroup limit and
/// [`Limits::cpu_cores`] (the limit at most the host's CPUs), else the
/// host's CPUs; `None` when nothing is known.
pub fn cpu_capacity(cg: &Cgroup, limits: &Limits, host_cores: Option<u32>) -> Option<CpuCapacity> {
    let host = host_cores.map(f64::from);
    let limit = limits.cpu_cores.map(|l| host.map_or(l, |h| l.min(h)));
    match (cg.cpu_limit_cores, limit) {
        (Some(c), Some(l)) if l < c => Some(CpuCapacity::Limit(l)),
        (Some(c), _) => Some(CpuCapacity::Cgroup(c)),
        (None, Some(l)) => Some(CpuCapacity::Limit(l)),
        (None, None) => host.map(CpuCapacity::Host),
    }
}

/// Memory used and total, bytes: under the tightest cgroup `memory.max`,
/// that cgroup's working set of its limit; else the host's total less
/// available, with the total capped at [`Limits::memory_bytes`] (and used
/// at the total). `None` when nothing is readable.
pub fn memory_use(
    cg: &Cgroup,
    limits: &Limits,
    host: Option<Memory>,
) -> Option<(Option<u64>, u64)> {
    let kib = |v: u64| v.saturating_mul(1024);
    match (cg.mem_limit_bytes, limits.memory_bytes) {
        (Some(c), l) if l.is_none_or(|l| c <= l) => Some((cg.mem_used_bytes, c)),
        (_, l) => {
            let used = host.map(|m| kib(m.total_kib.saturating_sub(m.available_kib)));
            let total = match (l, host) {
                (Some(l), Some(m)) => l.min(kib(m.total_kib)),
                (Some(l), None) => l,
                (None, Some(m)) => kib(m.total_kib),
                (None, None) => return None,
            };
            Some((used.map(|u| u.min(total)), total))
        }
    }
}

/// How often the node re-reads the host CLI's version.
pub const CLI_VERSION_EVERY: std::time::Duration = std::time::Duration::from_secs(300);

/// Builds samples on the node; keeps the previous CPU counters and the last
/// CLI version read.
#[derive(Debug, Clone)]
pub struct Sampler {
    disk_path: PathBuf,
    limits: Limits,
    prev_cpu: Option<CpuTimes>,
    /// The cgroup CPU usage and when it was read.
    prev_cg: Option<(u64, std::time::Instant)>,
    /// The network counters and when they were read.
    prev_net: Option<((u64, u64), std::time::Instant)>,
    cli: Option<(std::time::Instant, Option<String>)>,
}

impl Sampler {
    pub fn new(disk_path: PathBuf) -> Self {
        Sampler {
            disk_path,
            limits: Limits::default(),
            prev_cpu: None,
            prev_cg: None,
            prev_net: None,
            cli: None,
        }
    }

    /// Caps capacity at `limits` ([`Limits`]).
    pub fn with_limits(mut self, limits: Limits) -> Self {
        self.limits = limits;
        self
    }

    pub fn disk_path(&self) -> &Path {
        &self.disk_path
    }

    /// Reads the host and builds a sample.
    pub fn sample(&mut self, runs: Runs) -> Sample {
        let r = read_host(&self.disk_path);
        if self
            .cli
            .as_ref()
            .is_none_or(|(at, _)| at.elapsed() >= CLI_VERSION_EVERY)
        {
            self.cli = Some((std::time::Instant::now(), cli_version()));
        }
        let mut s = self.build(r, runs);
        s.cli_version = self.cli.as_ref().and_then(|c| c.1.clone());
        s
    }

    /// A sample from `r`: CPU is the busy share since the previous readings,
    /// of the cgroup CPU limit or [`Limits`] when there is one.
    pub fn build(&mut self, r: Readings, runs: Runs) -> Sample {
        let busy = match (self.prev_cpu, r.cpu) {
            (Some(from), Some(to)) => admission::cpu_busy_percent(&from, &to),
            _ => None,
        };
        if r.cpu.is_some() {
            self.prev_cpu = r.cpu;
        }
        let cg = r.cgroup;
        let capacity = cpu_capacity(&cg, &self.limits, r.host_cores);
        // Cores used: the cgroup's own usage where it has a CPU limit, else
        // the busy share of the host's CPUs; at most the capacity.
        let used = match cg.cpu_limit_cores {
            Some(_) => match (self.prev_cg, cg.cpu_usage_usec, r.at) {
                (Some((u0, t0)), Some(u1), Some(t1)) if t1 > t0 && u1 >= u0 => {
                    let wall = t1.duration_since(t0).as_micros() as f64;
                    Some((u1 - u0) as f64 / wall)
                }
                _ => None,
            },
            None => busy
                .zip(r.host_cores)
                .map(|(b, h)| b / 100.0 * f64::from(h)),
        };
        let cpu_cores = capacity.map(CpuCapacity::cores);
        let cpu_used_cores = match cpu_cores {
            Some(c) => used.map(|u| u.min(c)),
            None => used,
        };
        self.prev_cg = cg.cpu_usage_usec.zip(r.at);
        // A counter that went down (an interface reset or replaced) has no rate.
        let (net_rx, net_tx) = match (self.prev_net, r.net, r.at) {
            (Some(((rx0, tx0), t0)), Some((rx1, tx1)), Some(t1)) if t1 > t0 => {
                let secs = t1.duration_since(t0).as_secs_f64();
                let rate = |a: u64, b: u64| (b >= a).then(|| (b - a) as f64 / secs);
                (rate(rx0, rx1), rate(tx0, tx1))
            }
            _ => (None, None),
        };
        self.prev_net = r.net.zip(r.at);
        let cpu_percent = match capacity {
            Some(CpuCapacity::Host(_)) | None => busy,
            Some(c) => cpu_used_cores.map(|u| 100.0 * u / c.cores()),
        };
        let (mem_used_bytes, mem_total_bytes) = match memory_use(&cg, &self.limits, r.memory) {
            Some((used, total)) => (used, Some(total)),
            None => (None, None),
        };
        Sample {
            at: crate::remote::epoch(),
            cpu_percent,
            cpu_cores,
            cpu_used_cores,
            mem_used_bytes,
            mem_total_bytes,
            load1: r.load.map(|l| l[0]),
            load5: r.load.map(|l| l[1]),
            load15: r.load.map(|l| l[2]),
            disk_free_bytes: r.disk.map(|d| d.0),
            disk_total_bytes: r.disk.map(|d| d.1),
            disk_path: self.disk_path.display().to_string(),
            runs,
            node_version: Some(env!("AXE_VERSION").to_string()),
            cli_version: None,
            net_rx_bytes_per_second: net_rx,
            net_tx_bytes_per_second: net_tx,
        }
    }
}

/// The version an `axe --version` line names: `axe 0.5.4 (5437bf3602b8)`
/// gives `0.5.4 (5437bf3602b8)`.
pub fn parse_cli_version(out: &str) -> Option<String> {
    let line = out.lines().next()?.trim();
    let v = line.strip_prefix("axe ").unwrap_or(line).trim();
    (!v.is_empty() && v.len() <= 80).then(|| v.to_string())
}

/// `axe --version` of the CLI on this host: the first `axe` on `$PATH`, else
/// `~/.local/bin/axe` (where the installer puts it). Its update check is
/// off for this call.
pub fn cli_version() -> Option<String> {
    let run = |bin: &std::ffi::OsStr| {
        std::process::Command::new(bin)
            .arg("--version")
            .env("AXE_UPDATE_CHECK", "0")
            .stdin(std::process::Stdio::null())
            .stderr(std::process::Stdio::null())
            .output_as(Program::Axe)
            .ok()
            .filter(|o| o.status.success())
            .and_then(|o| parse_cli_version(&String::from_utf8_lossy(&o.stdout)))
    };
    run("axe".as_ref()).or_else(|| {
        let local = dirs::home_dir()?.join(".local/bin/axe");
        run(local.as_os_str())
    })
}

#[cfg(target_os = "macos")]
fn host_load() -> Option<[f64; 3]> {
    let mut load = [0.0; 3];
    // SAFETY: load has space for all three averages.
    let n = unsafe { libc::getloadavg(load.as_mut_ptr(), 3) };
    (n == 3).then_some(load)
}

#[cfg(not(target_os = "macos"))]
fn host_load() -> Option<[f64; 3]> {
    parse_loadavg(&std::fs::read_to_string("/proc/loadavg").ok()?).ok()
}

/// Reads host counters independently. A failed read is `None`.
pub fn read_host(disk_path: &Path) -> Readings {
    let read = |p: &str| std::fs::read_to_string(p).ok();
    Readings {
        cpu: HostProbe.cpu().ok(),
        memory: HostProbe.memory().ok(),
        load: host_load(),
        disk: disk_stats(disk_path).ok(),
        host_cores: host_cores(),
        cgroup: read_cgroup(),
        net: read("/proc/net/route")
            .zip(read("/proc/net/dev"))
            .and_then(|(route, dev)| net_counters(&default_interfaces(&route), &dev)),
        at: Some(std::time::Instant::now()),
    }
}

/// The interfaces with a default route (destination `00000000`) in a
/// `/proc/net/route`, each once.
pub fn default_interfaces(route: &str) -> Vec<String> {
    let mut out: Vec<String> = Vec::new();
    for line in route.lines().skip(1) {
        let mut it = line.split_whitespace();
        let (Some(iface), Some(dest)) = (it.next(), it.next()) else {
            continue;
        };
        if dest == "00000000" && !out.iter().any(|i| i == iface) {
            out.push(iface.to_string());
        }
    }
    out
}

/// Received and sent bytes of `ifaces` summed from a `/proc/net/dev`;
/// `None` when none of them is listed.
pub fn net_counters(ifaces: &[String], dev: &str) -> Option<(u64, u64)> {
    let mut found = false;
    let (mut rx, mut tx) = (0u64, 0u64);
    for line in dev.lines().skip(2) {
        let Some((name, rest)) = line.split_once(':') else {
            continue;
        };
        if !ifaces.iter().any(|i| i == name.trim()) {
            continue;
        }
        // rx: bytes packets errs drop fifo frame compressed multicast; tx: bytes ...
        let f: Vec<u64> = rest
            .split_whitespace()
            .filter_map(|v| v.parse().ok())
            .collect();
        if f.len() < 16 {
            continue;
        }
        found = true;
        rx = rx.saturating_add(f[0]);
        tx = tx.saturating_add(f[8]);
    }
    found.then_some((rx, tx))
}

/// Online CPUs (`sysconf(_SC_NPROCESSORS_ONLN)`).
pub fn host_cores() -> Option<u32> {
    // SAFETY: sysconf has no preconditions.
    let n = unsafe { libc::sysconf(libc::_SC_NPROCESSORS_ONLN) };
    (n > 0).then(|| n.min(u32::MAX as libc::c_long) as u32)
}

/// The tightest limits on this process's cgroup v2 path (`/proc/self/cgroup`
/// `0::<path>` under `/sys/fs/cgroup`), walking up to the root.
pub fn read_cgroup() -> Cgroup {
    let Some(own) = std::fs::read_to_string("/proc/self/cgroup")
        .ok()
        .and_then(|t| parse_self_cgroup(&t))
    else {
        return Cgroup::default();
    };
    let root = Path::new("/sys/fs/cgroup");
    let read = |dir: &Path, f: &str| std::fs::read_to_string(dir.join(f)).ok();
    let mut out = Cgroup::default();
    let mut cpu_dir: Option<PathBuf> = None;
    let mut mem_dir: Option<PathBuf> = None;
    for rel in Path::new(own.trim_start_matches('/')).ancestors() {
        let dir = root.join(rel);
        if let Some(c) = read(&dir, "cpu.max").and_then(|t| parse_cpu_max(&t)) {
            if out.cpu_limit_cores.is_none_or(|l| c < l) {
                out.cpu_limit_cores = Some(c);
                cpu_dir = Some(dir.clone());
            }
        }
        if let Some(m) = read(&dir, "memory.max").and_then(|t| parse_memory_max(&t)) {
            if out.mem_limit_bytes.is_none_or(|l| m < l) {
                out.mem_limit_bytes = Some(m);
                mem_dir = Some(dir.clone());
            }
        }
    }
    if let Some(dir) = cpu_dir {
        out.cpu_usage_usec = read(&dir, "cpu.stat").and_then(|t| stat_field(&t, "usage_usec"));
    }
    if let Some(dir) = mem_dir {
        out.mem_used_bytes = read(&dir, "memory.current")
            .and_then(|t| t.trim().parse::<u64>().ok())
            .map(|cur| {
                let inactive = read(&dir, "memory.stat")
                    .and_then(|t| stat_field(&t, "inactive_file"))
                    .unwrap_or(0);
                cur.saturating_sub(inactive)
            });
    }
    out
}

/// The cgroup v2 path of a `/proc/self/cgroup` (`0::/a/b`).
pub fn parse_self_cgroup(text: &str) -> Option<String> {
    text.lines()
        .find_map(|l| l.strip_prefix("0::"))
        .map(|p| p.trim().to_string())
}

/// Cores a `cpu.max` (`<quota|max> <period>`) allows; `None` when unlimited.
pub fn parse_cpu_max(text: &str) -> Option<f64> {
    let mut it = text.split_whitespace();
    let quota: f64 = it.next()?.parse().ok()?;
    let period: f64 = it.next().unwrap_or("100000").parse().ok()?;
    (quota > 0.0 && period > 0.0).then_some(quota / period)
}

/// A `memory.max` in bytes; `None` when `max`.
pub fn parse_memory_max(text: &str) -> Option<u64> {
    text.trim().parse().ok().filter(|v| *v > 0)
}

/// A `<key> <value>` line of `cpu.stat` or `memory.stat`.
pub fn stat_field(text: &str, key: &str) -> Option<u64> {
    text.lines().find_map(|l| {
        let (k, v) = l.split_once(' ')?;
        (k == key).then(|| v.trim().parse().ok()).flatten()
    })
}

/// The three load averages of `/proc/loadavg`.
pub fn parse_loadavg(text: &str) -> Result<[f64; 3]> {
    let mut it = text.split_whitespace();
    let mut out = [0.0; 3];
    for v in &mut out {
        *v = it
            .next()
            .context("/proc/loadavg is short")?
            .parse()
            .context("load average is not a number")?;
    }
    Ok(out)
}

/// Free (`f_bavail`) and total bytes of the filesystem holding `path`, or of
/// its nearest existing parent (the run root may not exist yet).
pub fn disk_stats(path: &Path) -> Result<(u64, u64)> {
    use std::os::unix::ffi::OsStrExt;
    let at = path
        .ancestors()
        .find(|p| !p.as_os_str().is_empty() && p.exists())
        .with_context(|| format!("no existing parent of {}", path.display()))?;
    let c = std::ffi::CString::new(at.as_os_str().as_bytes())
        .with_context(|| format!("path {}", at.display()))?;
    let mut st: libc::statvfs = unsafe { std::mem::zeroed() };
    // SAFETY: `c` is a valid NUL-terminated path and `st` a writable statvfs.
    if unsafe { libc::statvfs(c.as_ptr(), &mut st) } != 0 {
        return Err(std::io::Error::last_os_error())
            .with_context(|| format!("statvfs {}", at.display()));
    }
    let frsize = st.f_frsize as u64;
    Ok((
        (st.f_bavail as u64).saturating_mul(frsize),
        (st.f_blocks as u64).saturating_mul(frsize),
    ))
}

fn finite(v: Option<f64>) -> Option<f64> {
    v.filter(|v| v.is_finite() && *v >= 0.0)
}

/// Takes `s` from node `node` at server time `at`: a running server keeps it
/// in memory until its next flush ([`crate::live`]), else it is stored and
/// its rollup bucket recomputed at once.
pub fn record(conn: &Connection, node: &str, at: i64, s: Sample, cfg: &Cfg) -> Result<()> {
    let cpu_cores = finite(s.cpu_cores).filter(|c| *c > 0.0 && *c <= 65536.0);
    let mut s = Sample {
        at,
        cpu_percent: finite(s.cpu_percent).map(|v| v.min(100.0)),
        cpu_used_cores: finite(s.cpu_used_cores).map(|v| cpu_cores.map_or(v, |c| v.min(c))),
        cpu_cores,
        load1: finite(s.load1),
        load5: finite(s.load5),
        load15: finite(s.load15),
        net_rx_bytes_per_second: finite(s.net_rx_bytes_per_second),
        net_tx_bytes_per_second: finite(s.net_tx_bytes_per_second),
        runs: s.runs.bounded(),
        ..s
    };
    for v in [&mut s.node_version, &mut s.cli_version] {
        if v.as_ref().is_some_and(|v| v.len() > 80) {
            *v = None;
        }
    }
    s.disk_path.truncate(
        (0..=s.disk_path.len().min(512))
            .rev()
            .find(|i| s.disk_path.is_char_boundary(*i))
            .unwrap_or(0),
    );
    if let Some(live) = crate::live::of(conn) {
        live.sample(node, s);
        return Ok(());
    }
    let tx = conn.unchecked_transaction()?;
    store(&tx, node, &s)?;
    let width = cfg.rollup_seconds.max(1) as i64;
    rollup(&tx, node, at.div_euclid(width) * width, width)?;
    tx.commit()?;
    Ok(())
}

/// Stores the normalized sample `s` of node `node`; its bucket's [`rollup`]
/// is the caller's.
pub(crate) fn store(conn: &Connection, node: &str, s: &Sample) -> Result<()> {
    let [task, bot, service, scheduled] = s.runs.totals();
    let i = |v: Option<u64>| v.map(|v| v.min(i64::MAX as u64) as i64);
    conn.execute(
        "INSERT OR REPLACE INTO node_samples (at, node, cpu, mem_used, mem_total, load1, load5,
         load15, disk_free, disk_total, runs_task, runs_bot, runs_service, runs_scheduled, sample,
         net_rx, net_tx)
         VALUES (?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11,?12,?13,?14,?15,?16,?17)",
        params![
            s.at,
            node,
            s.cpu_percent,
            i(s.mem_used_bytes),
            i(s.mem_total_bytes),
            s.load1,
            s.load5,
            s.load15,
            i(s.disk_free_bytes),
            i(s.disk_total_bytes),
            task,
            bot,
            service,
            scheduled,
            serde_json::to_string(s)?,
            s.net_rx_bytes_per_second,
            s.net_tx_bytes_per_second,
        ],
    )?;
    Ok(())
}

/// Recomputes node `node`'s rollup of bucket `[start, start + width)` from
/// its raw samples; a bucket with no raw samples keeps its stored rollup.
pub fn rollup(conn: &Connection, node: &str, start: i64, width: i64) -> Result<()> {
    conn.execute(
        "INSERT OR REPLACE INTO node_rollups
         SELECT ?3, ?1, count(*), avg(cpu), max(cpu), avg(mem_used), max(mem_used), max(mem_total),
          avg(load1), max(load1), min(disk_free),
          avg(runs_task), max(runs_task), avg(runs_bot), max(runs_bot),
          avg(runs_service), max(runs_service), avg(runs_scheduled), max(runs_scheduled)
         FROM node_samples WHERE node = ?3 AND at >= ?1 AND at < ?1 + ?2 HAVING count(*) > 0",
        params![start, width, node],
    )?;
    conn.execute(
        "INSERT OR REPLACE INTO node_net_rollups
         SELECT ?3, ?1, avg(net_rx), max(net_rx), avg(net_tx), max(net_tx)
         FROM node_samples WHERE node = ?3 AND at >= ?1 AND at < ?1 + ?2 HAVING count(*) > 0",
        params![start, width, node],
    )?;
    Ok(())
}

/// Drops every sample and rollup of node `node` (`axe node rm`).
pub fn forget(conn: &Connection, node: &str) -> Result<usize> {
    if let Some(live) = crate::live::of(conn) {
        live.forget_samples(node);
    }
    let n = conn.execute("DELETE FROM node_samples WHERE node=?1", [node])?;
    conn.execute("DELETE FROM node_rollups WHERE node=?1", [node])?;
    conn.execute("DELETE FROM node_net_rollups WHERE node=?1", [node])?;
    Ok(n)
}

/// Drops at most `limit` raw samples, and as many rollups, past their retention
/// at `now`; returns the rows dropped from each. The caller holds the server's
/// only writer meanwhile, so it repeats a full batch with a new lock
/// ([`PRUNE_BATCH`]).
pub fn prune(conn: &Connection, now: i64, cfg: &Cfg, limit: usize) -> Result<(usize, usize)> {
    let raw = now - cfg.raw_retention_hours as i64 * 3600;
    let cut = now - cfg.rollup_retention_days as i64 * 86400;
    let raw = conn.execute(&prune_sql("node_samples", "at"), params![raw, limit as i64])?;
    let rolled = conn.execute(
        &prune_sql("node_rollups", "bucket"),
        params![cut, limit as i64],
    )?;
    let net = conn.execute(
        &prune_sql("node_net_rollups", "bucket"),
        params![cut, limit as i64],
    )?;
    Ok((raw, rolled.max(net)))
}

/// Rows of a table one [`prune`] call drops.
pub const PRUNE_BATCH: usize = 500;

/// Deletes `table`'s rows with `time` below ?1, at most ?2. Both the nodes and
/// each node's old rows come from the `(node, time)` key: `time < ?1` alone has
/// no index and reads the whole table, half a minute on a cold disk.
fn prune_sql(table: &str, time: &str) -> String {
    format!(
        "DELETE FROM {table} WHERE rowid IN (
          WITH RECURSIVE nodes(node) AS (
           SELECT min(node) FROM {table}
           UNION ALL
           SELECT (SELECT min(t.node) FROM {table} t WHERE t.node > nodes.node)
           FROM nodes WHERE nodes.node IS NOT NULL
          )
          SELECT old.rowid FROM nodes CROSS JOIN {table} old
          WHERE old.node = nodes.node AND old.{time} < ?1 LIMIT ?2)"
    )
}

/// The newest sample of node `node`.
pub fn latest(conn: &Connection, node: &str) -> Result<Option<Sample>> {
    let newest = crate::live::of(conn).and_then(|live| live.samples(node).pop());
    if newest.is_some() {
        return Ok(newest);
    }
    let row: Option<String> = conn
        .query_row(
            "SELECT sample FROM node_samples WHERE node=?1 ORDER BY at DESC LIMIT 1",
            [node],
            |r| r.get(0),
        )
        .optional()?;
    row.map(|s| serde_json::from_str(&s).context("stored node sample"))
        .transpose()
}

/// The Node view's ranges: name, span, source and the step its points are
/// grouped to (`None`: the sample interval, raw; otherwise at least the
/// rollup width). 1h and 6h read raw samples; 24h and longer read rollups,
/// since 24h of raw samples is several times the points a chart can show.
pub const RANGES: [(&str, i64, Source, i64); 6] = [
    ("1h", 3600, Source::Raw, 0),
    ("6h", 6 * 3600, Source::Raw, 60),
    ("24h", 86400, Source::Rollup, 0),
    ("7d", 7 * 86400, Source::Rollup, 1800),
    ("14d", 14 * 86400, Source::Rollup, 3600),
    ("30d", 30 * 86400, Source::Rollup, 7200),
];

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum Source {
    Raw,
    Rollup,
}

/// One chart point: the samples in `[t, t + step)`.
#[derive(Debug, Clone, Default, PartialEq, Serialize)]
#[cfg_attr(feature = "ts", derive(ts_rs::TS), ts(rename = "NodePoint"))]
pub struct Point {
    pub t: i64,
    /// Raw samples behind the point.
    pub n: i64,
    pub cpu_avg: Option<f64>,
    pub cpu_max: Option<f64>,
    pub mem_used_avg: Option<f64>,
    pub mem_used_max: Option<f64>,
    pub mem_total: Option<f64>,
    pub load1_avg: Option<f64>,
    pub load1_max: Option<f64>,
    pub disk_free_min: Option<f64>,
    pub task_avg: f64,
    pub task_max: f64,
    pub bot_avg: f64,
    pub bot_max: f64,
    pub service_avg: f64,
    pub service_max: f64,
    pub scheduled_avg: f64,
    pub scheduled_max: f64,
    /// Network bytes per second received (average and peak sample) and
    /// sent; null where no sample had them.
    pub net_rx_avg: Option<f64>,
    pub net_rx_max: Option<f64>,
    pub net_tx_avg: Option<f64>,
    pub net_tx_max: Option<f64>,
}

/// `GET /api/node/metrics`.
#[derive(Debug, Clone, Serialize)]
#[cfg_attr(feature = "ts", derive(ts_rs::TS), ts(rename = "NodeSeries"))]
pub struct Series {
    /// The node the series is of (`?node=`, else the primary node).
    pub node: String,
    pub range: String,
    /// `raw` or `rollup`.
    pub source: String,
    pub step_seconds: i64,
    /// Points cover `[from, to)`, server time.
    pub from: i64,
    pub to: i64,
    pub now: i64,
    pub sample_seconds: u64,
    pub points: Vec<Point>,
    /// The newest sample, whatever the range.
    pub current: Option<Sample>,
    /// This server's `axe --version` string.
    pub server_version: String,
}

/// A range's time grid: its steps cover `[from, to)`, the last one holding
/// `now`. The Node view's tunnel charts share it ([`crate::tunnel::stats`]).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Grid {
    pub name: &'static str,
    pub source: Source,
    pub step: i64,
    pub from: i64,
    pub to: i64,
}

/// The grid of `range` (one of [`RANGES`]) ending at `now`.
pub fn grid(range: &str, now: i64, cfg: &Cfg) -> Result<Grid> {
    let Some(&(name, span, source, step)) = RANGES.iter().find(|r| r.0 == range) else {
        let names: Vec<&str> = RANGES.iter().map(|r| r.0).collect();
        bail!("range must be one of {}", names.join(", "));
    };
    let width = cfg.rollup_seconds.max(1) as i64;
    let step = match source {
        Source::Raw if step == 0 => cfg.sample_seconds.max(1) as i64,
        Source::Raw => step,
        // A whole number of rollup buckets.
        Source::Rollup => (step.max(width) + width - 1) / width * width,
    };
    let to = now.div_euclid(step) * step + step;
    Ok(Grid {
        name,
        source,
        step,
        from: to - span - step,
        to,
    })
}

/// SQL (CTEs) of [`query`]: `raw`, node ?4's samples from ?6 to ?2: the
/// stored ones and those of ?5 ([`as_rows`]) not stored yet.
const RAW: &str = "newer AS (SELECT value AS s FROM json_each(?5)),
 raw AS (
  SELECT at, cpu, mem_used, mem_total, load1, disk_free, runs_task, runs_bot, runs_service,
   runs_scheduled, net_rx, net_tx
  FROM node_samples WHERE node = ?4 AND at >= ?6 AND at < ?2
  UNION ALL
  SELECT s ->> 0, s ->> 1, s ->> 2, s ->> 3, s ->> 4, s ->> 5, s ->> 6, s ->> 7, s ->> 8,
   s ->> 9, s ->> 10, s ->> 11
  FROM newer WHERE NOT EXISTS (
   SELECT 1 FROM node_samples o WHERE o.node = ?4 AND o.at = s ->> 0))";

/// SQL: the values of a [`Point`] (after its time) over samples.
const AGGREGATES: &str = "count(*), avg(cpu), max(cpu), avg(mem_used), max(mem_used),
 max(mem_total), avg(load1), max(load1), min(disk_free), avg(runs_task), max(runs_task),
 avg(runs_bot), max(runs_bot), avg(runs_service), max(runs_service), avg(runs_scheduled),
 max(runs_scheduled), avg(net_rx), max(net_rx), avg(net_tx), max(net_tx)";

/// `samples` as the JSON rows [`RAW`] reads.
fn as_rows(samples: &[Sample]) -> String {
    let rows: Vec<serde_json::Value> = samples
        .iter()
        .map(|s| {
            let [task, bot, service, scheduled] = s.runs.totals();
            serde_json::json!([
                s.at,
                s.cpu_percent,
                s.mem_used_bytes,
                s.mem_total_bytes,
                s.load1,
                s.disk_free_bytes,
                task,
                bot,
                service,
                scheduled,
                s.net_rx_bytes_per_second,
                s.net_tx_bytes_per_second,
            ])
        })
        .collect();
    serde_json::Value::Array(rows).to_string()
}

/// Node `node`'s points of `range` (one of [`RANGES`]) ending at `now`.
pub fn query(conn: &Connection, node: &str, range: &str, now: i64, cfg: &Cfg) -> Result<Series> {
    let Grid {
        name,
        source,
        step,
        from,
        to,
    } = grid(range, now, cfg)?;
    // Before the stored ones ([`crate::live::Live::samples`]).
    let newer = crate::live::of(conn).map_or_else(Vec::new, |live| live.samples(node));
    let width = cfg.rollup_seconds.max(1) as i64;
    // Rollups need the raw samples of the buckets `newer` falls in alone.
    let raw_from = match source {
        Source::Raw => from,
        Source::Rollup => newer
            .first()
            .map_or(i64::MAX, |s| s.at.div_euclid(width) * width),
    };
    let sql = match source {
        Source::Raw => format!(
            "WITH {RAW} SELECT (at / ?3) * ?3 AS b, {AGGREGATES}
             FROM raw WHERE at >= ?1 AND at < ?2 GROUP BY b ORDER BY b"
        ),
        // Averages weighted by each bucket's sample count. A bucket with
        // samples not stored yet is computed from its raw ones, as the flush
        // that stores them will.
        Source::Rollup => format!(
            "WITH {RAW},
             fresh AS (SELECT DISTINCT (s ->> 0) / {width} * {width} AS bucket FROM newer),
             rolled AS (
              SELECT bucket, n, cpu_avg, cpu_max, mem_used_avg, mem_used_max, mem_total,
               load1_avg, load1_max, disk_free_min, task_avg, task_max, bot_avg, bot_max,
               service_avg, service_max, scheduled_avg, scheduled_max,
               rx_avg, rx_max, tx_avg, tx_max
              FROM node_rollups LEFT JOIN node_net_rollups USING (node, bucket)
              WHERE node = ?4 AND bucket >= ?1 AND bucket < ?2
               AND bucket NOT IN (SELECT bucket FROM fresh)
              UNION ALL
              SELECT f.bucket, {AGGREGATES}
              FROM fresh f JOIN raw ON at >= f.bucket AND at < f.bucket + {width}
              WHERE f.bucket >= ?1 AND f.bucket < ?2 GROUP BY f.bucket)
             SELECT (bucket / ?3) * ?3 AS b, sum(n),
              sum(cpu_avg * n) / sum(CASE WHEN cpu_avg IS NOT NULL THEN n END), max(cpu_max),
              sum(mem_used_avg * n) / sum(CASE WHEN mem_used_avg IS NOT NULL THEN n END),
              max(mem_used_max), max(mem_total),
              sum(load1_avg * n) / sum(CASE WHEN load1_avg IS NOT NULL THEN n END), max(load1_max),
              min(disk_free_min),
              sum(task_avg * n) / sum(n), max(task_max), sum(bot_avg * n) / sum(n), max(bot_max),
              sum(service_avg * n) / sum(n), max(service_max),
              sum(scheduled_avg * n) / sum(n), max(scheduled_max),
              sum(rx_avg * n) / sum(CASE WHEN rx_avg IS NOT NULL THEN n END), max(rx_max),
              sum(tx_avg * n) / sum(CASE WHEN tx_avg IS NOT NULL THEN n END), max(tx_max)
             FROM rolled GROUP BY b ORDER BY b"
        ),
    };
    let mut stmt = conn.prepare(&sql)?;
    let points = stmt
        .query_map(
            params![from, to, step, node, as_rows(&newer), raw_from],
            |r| {
                Ok(Point {
                    t: r.get(0)?,
                    n: r.get(1)?,
                    cpu_avg: r.get(2)?,
                    cpu_max: r.get(3)?,
                    mem_used_avg: r.get(4)?,
                    mem_used_max: r.get(5)?,
                    mem_total: r.get(6)?,
                    load1_avg: r.get(7)?,
                    load1_max: r.get(8)?,
                    disk_free_min: r.get(9)?,
                    task_avg: r.get(10)?,
                    task_max: r.get(11)?,
                    bot_avg: r.get(12)?,
                    bot_max: r.get(13)?,
                    service_avg: r.get(14)?,
                    service_max: r.get(15)?,
                    scheduled_avg: r.get(16)?,
                    scheduled_max: r.get(17)?,
                    net_rx_avg: r.get(18)?,
                    net_rx_max: r.get(19)?,
                    net_tx_avg: r.get(20)?,
                    net_tx_max: r.get(21)?,
                })
            },
        )?
        .collect::<rusqlite::Result<Vec<_>>>()?;
    Ok(Series {
        node: node.to_string(),
        range: name.into(),
        source: match source {
            Source::Raw => "raw",
            Source::Rollup => "rollup",
        }
        .into(),
        step_seconds: step,
        from,
        to,
        now,
        sample_seconds: cfg.sample_seconds,
        points,
        current: latest(conn, node)?,
        server_version: crate::version::version().version,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn cfg() -> Cfg {
        Cfg::default()
    }

    fn db() -> Connection {
        let c = Connection::open_in_memory().unwrap();
        c.execute_batch(SCHEMA).unwrap();
        c
    }

    fn runs(task: &[(&str, u32)], bot: &[(&str, u32)]) -> Runs {
        Runs {
            task: task.iter().map(|(k, v)| (k.to_string(), *v)).collect(),
            bot: bot.iter().map(|(k, v)| (k.to_string(), *v)).collect(),
            ..Runs::default()
        }
    }

    fn cpu(busy: u64, idle: u64) -> CpuTimes {
        CpuTimes {
            fields: [busy, 0, 0, idle, 0, 0, 0, 0],
        }
    }

    #[test]
    fn cli_version_is_the_version_line() {
        assert_eq!(
            parse_cli_version("axe 0.5.4 (5437bf3602b8)\n").as_deref(),
            Some("0.5.4 (5437bf3602b8)")
        );
        assert_eq!(parse_cli_version("").as_deref(), None);
        assert_eq!(parse_cli_version(&"x".repeat(100)), None);
    }

    #[test]
    fn samples_name_the_node_binary() {
        let s = Sampler::new("/".into()).build(Readings::default(), Runs::default());
        assert_eq!(s.node_version.as_deref(), Some(env!("AXE_VERSION")));
    }

    #[test]
    fn loadavg_parses_three_averages() {
        assert_eq!(
            parse_loadavg("0.52 1.25 2.00 3/812 12345\n").unwrap(),
            [0.52, 1.25, 2.0]
        );
        assert!(parse_loadavg("0.5 1.0").is_err());
        assert!(parse_loadavg("x 1 2").is_err());
    }

    #[test]
    fn sampler_reports_cpu_since_the_previous_sample() {
        let mut s = Sampler::new("/".into());
        let mem = Memory {
            available_kib: 3 * 1024 * 1024,
            total_kib: 4 * 1024 * 1024,
        };
        let first = s.build(
            Readings {
                cpu: Some(cpu(100, 100)),
                memory: Some(mem),
                load: Some([1.0, 2.0, 3.0]),
                disk: Some((10, 20)),
                ..Readings::default()
            },
            runs(&[("harvis", 2)], &[]),
        );
        assert_eq!(first.cpu_percent, None, "no window on the first sample");
        assert_eq!(
            first.mem_used_bytes,
            Some(1024 * 1024 * 1024),
            "KiB to bytes"
        );
        assert_eq!(first.mem_total_bytes, Some(4 * 1024 * 1024 * 1024));
        assert_eq!((first.load1, first.load15), (Some(1.0), Some(3.0)));
        assert_eq!(
            (first.disk_free_bytes, first.disk_total_bytes),
            (Some(10), Some(20))
        );
        assert_eq!(first.runs.totals(), [2, 0, 0, 0]);
        // 30 busy of 40 ticks since.
        let second = s.build(
            Readings {
                cpu: Some(cpu(130, 110)),
                ..Readings::default()
            },
            Runs::default(),
        );
        assert_eq!(second.cpu_percent, Some(75.0));
        assert_eq!(second.mem_used_bytes, None, "a failed read is unknown");
        // A failed CPU read keeps the last counters for the next window.
        let third = s.build(Readings::default(), Runs::default());
        assert_eq!(third.cpu_percent, None);
        let fourth = s.build(
            Readings {
                cpu: Some(cpu(140, 120)),
                ..Readings::default()
            },
            Runs::default(),
        );
        assert_eq!(fourth.cpu_percent, Some(50.0));
    }

    #[test]
    fn host_cpu_is_busy_share_times_host_cores() {
        let mut s = Sampler::new("/".into());
        let r = |c| Readings {
            cpu: Some(c),
            host_cores: Some(8),
            ..Readings::default()
        };
        let first = s.build(r(cpu(100, 100)), Runs::default());
        assert_eq!((first.cpu_cores, first.cpu_used_cores), (Some(8.0), None));
        // 30 busy of 40 ticks: 6 of 8 cores.
        let second = s.build(r(cpu(130, 110)), Runs::default());
        assert_eq!(second.cpu_percent, Some(75.0));
        assert_eq!(second.cpu_used_cores, Some(6.0));
    }

    #[test]
    fn cgroup_limits_set_capacity_and_usage() {
        let mut s = Sampler::new("/".into());
        let t0 = std::time::Instant::now();
        let r = |usage: u64, secs: u64| Readings {
            cpu: Some(cpu(100 + secs, 100)),
            memory: Some(Memory {
                available_kib: 1024,
                total_kib: 64 * 1024 * 1024,
            }),
            host_cores: Some(32),
            cgroup: Cgroup {
                cpu_limit_cores: Some(2.0),
                cpu_usage_usec: Some(usage),
                mem_limit_bytes: Some(4 << 30),
                mem_used_bytes: Some(1 << 30),
            },
            at: Some(t0 + std::time::Duration::from_secs(secs)),
            ..Readings::default()
        };
        let first = s.build(r(5_000_000, 0), Runs::default());
        assert_eq!((first.cpu_cores, first.cpu_used_cores), (Some(2.0), None));
        assert_eq!(first.cpu_percent, None);
        assert_eq!(
            (first.mem_used_bytes, first.mem_total_bytes),
            (Some(1 << 30), Some(4 << 30)),
            "the cgroup's working set of its limit, not the host's"
        );
        // 15 s of CPU over 10 s of wall: 1.5 of 2 cores.
        let second = s.build(r(20_000_000, 10), Runs::default());
        assert_eq!(second.cpu_used_cores, Some(1.5));
        assert_eq!(second.cpu_percent, Some(75.0));
    }

    /// A gVisor-like sandbox: no cgroup limit visible, 2 host CPUs and
    /// 8 GiB from `/proc`, 2 GiB of it in use.
    fn hidden_cgroup(busy: u64, idle: u64, secs: u64, t0: std::time::Instant) -> Readings {
        Readings {
            cpu: Some(cpu(busy, idle)),
            memory: Some(Memory {
                available_kib: 6 * 1024 * 1024,
                total_kib: 8 * 1024 * 1024,
            }),
            host_cores: Some(2),
            at: Some(t0 + std::time::Duration::from_secs(secs)),
            ..Readings::default()
        }
    }

    #[test]
    fn limits_beat_the_proc_fallback() {
        let limits = Limits {
            cpu_cores: Some(1.0),
            memory_bytes: Some(3 << 30),
        };
        let mut s = Sampler::new("/".into()).with_limits(limits);
        let t0 = std::time::Instant::now();
        let first = s.build(hidden_cgroup(0, 0, 0, t0), Runs::default());
        assert_eq!(first.cpu_cores, Some(1.0), "the limit, not the 2 host CPUs");
        assert_eq!(
            (first.mem_used_bytes, first.mem_total_bytes),
            (Some(2 << 30), Some(3 << 30)),
            "the sandbox's used memory of the limit, not of 8 GiB"
        );
        // 25% busy of 2 host CPUs: half a core, 50% of the 1-core limit.
        let second = s.build(hidden_cgroup(25, 75, 10, t0), Runs::default());
        assert_eq!(second.cpu_used_cores, Some(0.5));
        assert_eq!(second.cpu_percent, Some(50.0));
        // Fully busy: capped at the limit.
        let third = s.build(hidden_cgroup(125, 75, 20, t0), Runs::default());
        assert_eq!(
            (third.cpu_used_cores, third.cpu_percent),
            (Some(1.0), Some(100.0))
        );
        // Used memory past a limit reads as full, never more than the total.
        let mut tight = Sampler::new("/".into()).with_limits(Limits {
            memory_bytes: Some(1 << 30),
            ..Limits::default()
        });
        let r = tight.build(hidden_cgroup(0, 0, 0, t0), Runs::default());
        assert_eq!(
            (r.mem_used_bytes, r.mem_total_bytes),
            (Some(1 << 30), Some(1 << 30))
        );
        assert_eq!(r.cpu_cores, Some(2.0), "no CPU limit: the host's CPUs");
        // A limit above the host is the host.
        let mut big = Sampler::new("/".into()).with_limits(Limits {
            cpu_cores: Some(8.0),
            memory_bytes: Some(64 << 30),
        });
        let r = big.build(hidden_cgroup(0, 0, 0, t0), Runs::default());
        assert_eq!((r.cpu_cores, r.mem_total_bytes), (Some(2.0), Some(8 << 30)));
    }

    #[test]
    fn a_tighter_cgroup_still_wins_over_limits() {
        let cg = Cgroup {
            cpu_limit_cores: Some(0.5),
            cpu_usage_usec: Some(0),
            mem_limit_bytes: Some(1 << 30),
            mem_used_bytes: Some(256 << 20),
        };
        let limits = Limits {
            cpu_cores: Some(1.0),
            memory_bytes: Some(2 << 30),
        };
        let r = Readings {
            cgroup: cg,
            ..hidden_cgroup(0, 0, 0, std::time::Instant::now())
        };
        let s = Sampler::new("/".into())
            .with_limits(limits)
            .build(r, Runs::default());
        assert_eq!(s.cpu_cores, Some(0.5));
        assert_eq!(
            (s.mem_used_bytes, s.mem_total_bytes),
            (Some(256 << 20), Some(1 << 30))
        );
        // A looser cgroup gives way to the limit.
        let loose = Cgroup {
            cpu_limit_cores: Some(4.0),
            mem_limit_bytes: Some(16 << 30),
            ..cg
        };
        assert_eq!(
            cpu_capacity(&loose, &limits, Some(8)),
            Some(CpuCapacity::Limit(1.0))
        );
        assert_eq!(
            cpu_capacity(&cg, &limits, Some(8)),
            Some(CpuCapacity::Cgroup(0.5))
        );
        assert_eq!(
            cpu_capacity(&Cgroup::default(), &Limits::default(), Some(8)),
            Some(CpuCapacity::Host(8.0))
        );
        assert_eq!(
            memory_use(&loose, &limits, None),
            Some((None, 2 << 30)),
            "the limit's total; no host reading, no used"
        );
    }

    #[test]
    fn limits_parse_and_reject_bad_values() {
        let (l, errors) = Limits::parse(Some("1.5"), Some("2147483648"));
        assert_eq!(
            l,
            Limits {
                cpu_cores: Some(1.5),
                memory_bytes: Some(2 << 30)
            }
        );
        assert!(errors.is_empty());
        assert_eq!(
            l.summary().as_deref(),
            Some("cpu 1.5 cores, memory 2147483648 bytes")
        );
        let (l, errors) = Limits::parse(Some("0"), Some("2Gi"));
        assert_eq!(l, Limits::default());
        assert_eq!(errors.len(), 2, "{errors:?}");
        assert_eq!(Limits::parse(Some("NaN"), None).0, Limits::default());
        assert_eq!(Limits::default().summary(), None);
    }

    #[test]
    fn network_rates_come_from_the_default_route_counters() {
        let route =
            "Iface\tDestination\tGateway \tFlags\tRefCnt\tUse\tMetric\tMask\t\tMTU\tWindow\tIRTT\n\
            ens4\t00000000\t0100800A\t0003\t0\t0\t100\t00000000\t0\t0\t0\n\
            ens4\t0100800A\t00000000\t0005\t0\t0\t100\tFFFFFFFF\t0\t0\t0\n\
            docker0\t000011AC\t00000000\t0001\t0\t0\t0\t0000FFFF\t0\t0\t0\n";
        assert_eq!(default_interfaces(route), ["ens4"]);
        let dev = "Inter-|   Receive                                                |  Transmit\n \
            face |bytes    packets errs drop fifo frame compressed multicast|bytes    packets errs drop fifo colls carrier compressed\n    \
            lo: 9000 10 0 0 0 0 0 0 9000 10 0 0 0 0 0 0\n  \
            ens4: 123456 100 0 0 0 0 0 0 7890 50 0 0 0 0 0 0\n\
            docker0: 1 1 0 0 0 0 0 0 2 2 0 0 0 0 0 0\n";
        assert_eq!(net_counters(&["ens4".into()], dev), Some((123456, 7890)));
        assert_eq!(net_counters(&["eth0".into()], dev), None);
        assert_eq!(net_counters(&[], dev), None);

        let mut s = Sampler::new("/".into());
        let t0 = std::time::Instant::now();
        let r = |rx: u64, tx: u64, secs: u64| Readings {
            net: Some((rx, tx)),
            at: Some(t0 + std::time::Duration::from_secs(secs)),
            ..Readings::default()
        };
        let first = s.build(r(1000, 500, 0), Runs::default());
        assert_eq!(
            (first.net_rx_bytes_per_second, first.net_tx_bytes_per_second),
            (None, None)
        );
        let second = s.build(r(31_000, 2_000, 15), Runs::default());
        assert_eq!(
            (
                second.net_rx_bytes_per_second,
                second.net_tx_bytes_per_second
            ),
            (Some(2000.0), Some(100.0))
        );
        // A counter that went down has no rate; the next one counts from it.
        let reset = s.build(r(10, 2_150, 30), Runs::default());
        assert_eq!(
            (reset.net_rx_bytes_per_second, reset.net_tx_bytes_per_second),
            (None, Some(10.0))
        );
    }

    #[test]
    fn cgroup_files_parse() {
        assert_eq!(
            parse_self_cgroup("0::/kubepods/burstable/pod1/abc\n").as_deref(),
            Some("/kubepods/burstable/pod1/abc")
        );
        assert_eq!(parse_self_cgroup("1:cpu:/x\n"), None, "cgroup v1");
        assert_eq!(parse_cpu_max("max 100000\n"), None);
        assert_eq!(parse_cpu_max("250000 100000\n"), Some(2.5));
        assert_eq!(parse_cpu_max("50000\n"), Some(0.5));
        assert_eq!(parse_memory_max("max\n"), None);
        assert_eq!(parse_memory_max("4294967296\n"), Some(4 << 30));
        let stat = "usage_usec 189328\nuser_usec 17432\ninactive_file 4096\n";
        assert_eq!(stat_field(stat, "usage_usec"), Some(189328));
        assert_eq!(stat_field(stat, "inactive_file"), Some(4096));
        assert_eq!(stat_field(stat, "user"), None);
    }

    #[test]
    fn disk_stats_walks_up_to_an_existing_parent() {
        let dir = tempfile::tempdir().unwrap();
        let (free, total) = disk_stats(&dir.path().join("not/yet/made")).unwrap();
        assert!(total > 0 && free <= total);
    }

    #[test]
    fn runs_from_the_network_are_bounded() {
        let mut r = Runs::default();
        for i in 0..70 {
            r.bot.insert(format!("b{i:02}"), 1);
        }
        r.task.insert("x".repeat(100), 2);
        r.task.insert("zero".into(), 0);
        let b = r.bounded();
        assert_eq!(b.bot.len(), MAX_NAMES + 1);
        assert_eq!(b.bot["other"], 6);
        assert_eq!(b.task, BTreeMap::from([("other".to_string(), 2)]));
        assert_eq!(b.totals(), [2, 70, 0, 0]);
    }

    fn sample(cpu: f64, task: u32) -> Sample {
        Sample {
            cpu_percent: Some(cpu),
            mem_used_bytes: Some(100),
            mem_total_bytes: Some(1000),
            load1: Some(cpu / 100.0),
            disk_free_bytes: Some(500),
            runs: runs(&[("p", task)], &[("axe-os", 1)]),
            ..Sample::default()
        }
    }

    #[test]
    fn record_keeps_raw_and_a_current_rollup() {
        let c = db();
        let t0 = 1_800_000_000;
        record(&c, "n1", t0, sample(10.0, 1), &cfg()).unwrap();
        record(&c, "n1", t0 + 15, sample(30.0, 3), &cfg()).unwrap();
        // The next bucket.
        record(&c, "n1", t0 + 300, sample(50.0, 0), &cfg()).unwrap();
        let n: i64 = c
            .query_row("SELECT count(*) FROM node_samples", [], |r| r.get(0))
            .unwrap();
        assert_eq!(n, 3);
        let row: (i64, f64, f64, f64, f64, f64) = c
            .query_row(
                "SELECT n, cpu_avg, cpu_max, task_avg, task_max, bot_max FROM node_rollups WHERE bucket=?1",
                [t0],
                |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?, r.get(4)?, r.get(5)?)),
            )
            .unwrap();
        assert_eq!(row, (2, 20.0, 30.0, 2.0, 3.0, 1.0));
        let next: i64 = c
            .query_row(
                "SELECT n FROM node_rollups WHERE bucket=?1",
                [t0 + 300],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(next, 1);
        let last = latest(&c, "n1").unwrap().unwrap();
        assert_eq!((last.at, last.cpu_percent), (t0 + 300, Some(50.0)));
    }

    #[test]
    fn network_rates_roll_up_and_query() {
        let c = db();
        let cfg = cfg();
        let t0 = 1_800_000_000;
        let net = |rx: Option<f64>, tx: Option<f64>| Sample {
            net_rx_bytes_per_second: rx,
            net_tx_bytes_per_second: tx,
            ..sample(10.0, 1)
        };
        record(&c, "n1", t0, net(Some(100.0), Some(10.0)), &cfg).unwrap();
        record(&c, "n1", t0 + 15, net(Some(300.0), Some(f64::NAN)), &cfg).unwrap();
        // An older node: no network.
        record(&c, "n1", t0 + 30, net(None, None), &cfg).unwrap();
        let row: (f64, f64, f64, f64) = c
            .query_row(
                "SELECT rx_avg, rx_max, tx_avg, tx_max FROM node_net_rollups WHERE bucket=?1",
                [t0],
                |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?)),
            )
            .unwrap();
        assert_eq!(row, (200.0, 300.0, 10.0, 10.0));
        let now = t0 + 60;
        let h = query(&c, "n1", "1h", now, &cfg).unwrap();
        let p = |t: i64| h.points.iter().find(|p| p.t == t).unwrap();
        assert_eq!(
            (p(t0).net_rx_avg, p(t0).net_tx_max),
            (Some(100.0), Some(10.0))
        );
        assert_eq!(
            (p(t0 + 15).net_rx_avg, p(t0 + 15).net_tx_avg),
            (Some(300.0), None)
        );
        assert_eq!(p(t0 + 30).net_rx_avg, None);
        let day = query(&c, "n1", "24h", now, &cfg).unwrap();
        let b = day.points.iter().find(|p| p.t == t0).unwrap();
        // Weighted by the samples that had a value.
        assert_eq!((b.net_rx_avg, b.net_rx_max), (Some(200.0), Some(300.0)));
        assert_eq!((b.net_tx_avg, b.net_tx_max), (Some(10.0), Some(10.0)));
        // A bucket rolled up by an older binary has no network row.
        c.execute("DELETE FROM node_net_rollups", []).unwrap();
        let day = query(&c, "n1", "24h", now, &cfg).unwrap();
        let b = day.points.iter().find(|p| p.t == t0).unwrap();
        assert_eq!((b.n, b.net_rx_avg), (3, None));
        // Pruned with the rollups.
        record(&c, "n1", t0, net(Some(1.0), Some(1.0)), &cfg).unwrap();
        prune(
            &c,
            t0 + cfg.rollup_retention_days as i64 * 86400 + 600,
            &cfg,
            PRUNE_BATCH,
        )
        .unwrap();
        let left: i64 = c
            .query_row("SELECT count(*) FROM node_net_rollups", [], |r| r.get(0))
            .unwrap();
        assert_eq!(left, 0);
    }

    #[test]
    fn record_rejects_impossible_readings() {
        let c = db();
        let mut s = sample(250.0, 1);
        s.load1 = Some(f64::NAN);
        s.load5 = Some(-1.0);
        record(&c, "n1", 1000, s, &cfg()).unwrap();
        let last = latest(&c, "n1").unwrap().unwrap();
        assert_eq!(last.cpu_percent, Some(100.0));
        assert_eq!((last.load1, last.load5), (None, None));
        let mut s = sample(50.0, 1);
        s.cpu_cores = Some(4.0);
        s.cpu_used_cores = Some(9.0);
        record(&c, "n1", 1001, s, &cfg()).unwrap();
        let last = latest(&c, "n1").unwrap().unwrap();
        assert_eq!(
            (last.cpu_cores, last.cpu_used_cores),
            (Some(4.0), Some(4.0))
        );
        let mut s = sample(50.0, 1);
        s.cpu_cores = Some(f64::INFINITY);
        record(&c, "n1", 1002, s, &cfg()).unwrap();
        assert_eq!(latest(&c, "n1").unwrap().unwrap().cpu_cores, None);
    }

    #[test]
    fn prune_drops_rows_past_retention() {
        let c = db();
        let cfg = cfg();
        let now = 1_800_000_000;
        let raw_keep = cfg.raw_retention_hours as i64 * 3600;
        let roll_keep = cfg.rollup_retention_days as i64 * 86400;
        for at in [
            now - roll_keep - 600,
            now - raw_keep - 60,
            now - raw_keep + 60,
            now,
        ] {
            record(&c, "n1", at, sample(1.0, 1), &cfg).unwrap();
        }
        let (raw, rolled) = prune(&c, now, &cfg, PRUNE_BATCH).unwrap();
        assert_eq!((raw, rolled), (2, 1));
        let left: Vec<i64> = c
            .prepare("SELECT at FROM node_samples ORDER BY at")
            .unwrap()
            .query_map([], |r| r.get(0))
            .unwrap()
            .map(Result::unwrap)
            .collect();
        assert_eq!(left, vec![now - raw_keep + 60, now]);
        // The rollup of a pruned raw sample outlives it.
        let buckets: i64 = c
            .query_row("SELECT count(*) FROM node_rollups", [], |r| r.get(0))
            .unwrap();
        assert_eq!(buckets, 3);
        assert_eq!(prune(&c, now, &cfg, PRUNE_BATCH).unwrap(), (0, 0));
    }

    /// The server prunes right after start, on a cold disk, holding its only
    /// writer: reading the whole table there blocks every write.
    #[test]
    fn prune_reads_only_old_rows() {
        let c = db();
        for (table, time) in [
            ("node_samples", "at"),
            ("node_rollups", "bucket"),
            ("node_net_rollups", "bucket"),
        ] {
            let plan: Vec<String> = c
                .prepare(&format!("EXPLAIN QUERY PLAN {}", prune_sql(table, time)))
                .unwrap()
                .query_map(params![0, 1], |r| r.get(3))
                .unwrap()
                .map(Result::unwrap)
                .collect();
            let old = format!("(node=? AND {time}<?)");
            assert!(plan.iter().any(|l| l.contains(&old)), "{table}: {plan:?}");
            for l in &plan {
                assert!(
                    !l.starts_with(&format!("SCAN {table}")) && !l.starts_with("SCAN old"),
                    "{table}: {plan:?}"
                );
            }
        }
    }

    #[test]
    fn prune_drops_every_nodes_old_rows_in_batches() {
        let c = db();
        let cfg = cfg();
        let now = 1_800_000_000;
        let old = now - cfg.raw_retention_hours as i64 * 3600 - 60;
        for node in ["a", "b", "c"] {
            for at in [old - 30, old, now] {
                record(&c, node, at, sample(1.0, 1), &cfg).unwrap();
            }
        }
        let dropped: Vec<usize> = (0..3).map(|_| prune(&c, now, &cfg, 4).unwrap().0).collect();
        assert_eq!(dropped, [4, 2, 0]);
        let left: Vec<(String, i64)> = c
            .prepare("SELECT node, at FROM node_samples ORDER BY node")
            .unwrap()
            .query_map([], |r| Ok((r.get(0)?, r.get(1)?)))
            .unwrap()
            .map(Result::unwrap)
            .collect();
        assert_eq!(left, ["a", "b", "c"].map(|n| (n.to_string(), now)));
    }

    #[test]
    fn rollup_of_a_pruned_bucket_is_kept() {
        let c = db();
        record(&c, "n1", 600, sample(40.0, 2), &cfg()).unwrap();
        c.execute("DELETE FROM node_samples", []).unwrap();
        rollup(&c, "n1", 600, 300).unwrap();
        let n: i64 = c
            .query_row("SELECT n FROM node_rollups WHERE bucket=600", [], |r| {
                r.get(0)
            })
            .unwrap();
        assert_eq!(n, 1);
    }

    #[test]
    fn query_picks_raw_or_rollups_by_range() {
        let c = db();
        let cfg = cfg();
        let now = 1_800_000_000 + 7000;
        // Two days of samples every 15 s.
        let mut at = now - 2 * 86400;
        let mut last = at;
        while at <= now {
            last = at;
            let busy = if at >= now - 3600 { 80.0 } else { 20.0 };
            record(&c, "n1", at, sample(busy, 1), &cfg).unwrap();
            at += 15;
        }
        let h = query(&c, "n1", "1h", now, &cfg).unwrap();
        assert_eq!((h.source.as_str(), h.step_seconds), ("raw", 15));
        assert!((240..=242).contains(&h.points.len()), "{}", h.points.len());
        assert!(h.points.iter().all(|p| p.t >= h.from && p.t < h.to));
        assert_eq!(h.points.last().unwrap().cpu_avg, Some(80.0));
        let six = query(&c, "n1", "6h", now, &cfg).unwrap();
        assert_eq!((six.source.as_str(), six.step_seconds), ("raw", 60));
        assert_eq!(six.points[1].n, 4);
        let day = query(&c, "n1", "24h", now, &cfg).unwrap();
        assert_eq!((day.source.as_str(), day.step_seconds), ("rollup", 300));
        assert!((288..=290).contains(&day.points.len()));
        assert_eq!(day.points[1].n, 20);
        let week = query(&c, "n1", "7d", now, &cfg).unwrap();
        assert_eq!((week.source.as_str(), week.step_seconds), ("rollup", 1800));
        // A full 30-minute point: 120 samples, weighted mean of its buckets.
        let full = &week.points[week.points.len() - 5];
        assert_eq!(full.n, 120);
        assert_eq!(full.cpu_avg, Some(20.0));
        assert_eq!(full.task_max, 1.0);
        let fortnight = query(&c, "n1", "14d", now, &cfg).unwrap();
        assert_eq!(
            (fortnight.source.as_str(), fortnight.step_seconds),
            ("rollup", 3600)
        );
        assert_eq!(fortnight.points.last().unwrap().cpu_max, Some(80.0));
        // The last hour is busier: its max shows in the 2 h point.
        let month = query(&c, "n1", "30d", now, &cfg).unwrap();
        assert_eq!(month.step_seconds, 7200);
        assert_eq!(month.points.last().unwrap().cpu_max, Some(80.0));
        assert_eq!(month.current.unwrap().at, last);
        assert!(query(&c, "n1", "2h", now, &cfg).is_err());
    }

    #[test]
    fn two_nodes_at_the_same_second_keep_their_own_samples_and_rollups() {
        let c = db();
        let cfg = cfg();
        let t0 = 1_800_000_000;
        record(&c, "a", t0, sample(10.0, 1), &cfg).unwrap();
        record(&c, "b", t0, sample(90.0, 4), &cfg).unwrap();
        let n: i64 = c
            .query_row("SELECT count(*) FROM node_samples", [], |r| r.get(0))
            .unwrap();
        assert_eq!(n, 2, "the same second on two nodes is two samples");
        let cpu = |node: &str| -> f64 {
            c.query_row(
                "SELECT cpu_avg FROM node_rollups WHERE node=?1 AND bucket=?2",
                params![node, t0],
                |r| r.get(0),
            )
            .unwrap()
        };
        assert_eq!((cpu("a"), cpu("b")), (10.0, 90.0));
        let a = query(&c, "a", "1h", t0 + 60, &cfg).unwrap();
        let b = query(&c, "b", "24h", t0 + 60, &cfg).unwrap();
        assert_eq!(a.node, "a");
        assert_eq!(a.points.iter().map(|p| p.task_max).sum::<f64>(), 1.0);
        assert_eq!(b.points.iter().map(|p| p.task_max).sum::<f64>(), 4.0);
        assert_eq!(latest(&c, "b").unwrap().unwrap().cpu_percent, Some(90.0));
        assert_eq!(forget(&c, "a").unwrap(), 1);
        assert!(latest(&c, "a").unwrap().is_none());
        assert!(latest(&c, "b").unwrap().is_some());
    }
}
