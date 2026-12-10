//! Starts `axe server` on an ephemeral port and drives the real CLI against it.
#![allow(dead_code)]

pub mod gate;

use std::io::{BufRead, BufReader, Read};
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Output, Stdio};

pub const BIN: &str = env!("CARGO_BIN_EXE_axe");
pub const TOKEN: &str = "test-token-0123456789abcdef";

pub struct Server {
    pub url: String,
    pub child: Child,
    pub db: PathBuf,
    pub config: PathBuf,
    pub token_file: PathBuf,
}

/// Base server command with an isolated db, config, and token file.
pub fn server_cmd(db: &Path, config: &Path, token_file: &Path, args: &[&str]) -> Command {
    let mut c = Command::new(BIN);
    c.arg("server")
        .args(args)
        .env("AXE_DB", db)
        .env("AXE_CONFIG", config)
        .env("AXE_TOKEN_FILE", token_file)
        .env("AXE_BIN", BIN)
        .env(
            "AXE_ADMISSION_HOLD",
            db.with_file_name("admission-hold.json"),
        )
        .env_remove("AXE_ACTOR")
        .env_remove("AXE_SESSION")
        .env_remove("AXE_TASK")
        .env_remove("AXE_SERVER")
        .env_remove("AXE_TOKEN")
        .env_remove("OTEL_RESOURCE_ATTRIBUTES");
    c
}

impl Server {
    /// Starts a server with `extra` args (e.g. `--once`) and `env` overrides.
    pub fn start_with(
        dir: &Path,
        config: &Path,
        token: Option<&str>,
        extra: &[&str],
        env: &[(&str, &str)],
    ) -> Server {
        let db = dir.join("t.db");
        let token_file = dir.join("token");
        match token {
            Some(t) => std::fs::write(&token_file, format!("{t}\n")).unwrap(),
            None => {
                let _ = std::fs::remove_file(&token_file);
            }
        }
        let mut args = vec!["--listen", "127.0.0.1:0"];
        args.extend_from_slice(extra);
        let mut cmd = server_cmd(&db, config, &token_file, &args);
        cmd.envs(env.iter().copied())
            .current_dir(dir)
            .stdout(Stdio::piped())
            .stderr(Stdio::piped());
        let mut child = cmd.spawn().unwrap();
        let mut line = String::new();
        BufReader::new(child.stdout.as_mut().unwrap())
            .read_line(&mut line)
            .unwrap();
        let url = line
            .trim()
            .strip_prefix("axe server listening on ")
            .unwrap_or_else(|| panic!("unexpected server output {line:?}"))
            .to_string();
        Server {
            url,
            child,
            db,
            config: config.to_path_buf(),
            token_file,
        }
    }

    /// A server with the default config and the test token.
    pub fn start(dir: &Path) -> Server {
        let config = dir.join("config.toml");
        std::fs::write(&config, "").unwrap();
        Server::start_with(dir, &config, Some(TOKEN), &[], &[])
    }

    pub fn dispatcher(&self, args: &[&str], env: &[(&str, &str)]) -> Worker {
        let mut c = self.node_cmd(Path::new(BIN), args, env);
        c.stdout(Stdio::piped()).stderr(Stdio::piped());
        Worker(c.spawn().unwrap())
    }

    /// The node command [`Server::dispatcher`] runs, from binary `bin`,
    /// with stdout and stderr left to the caller.
    pub fn node_cmd(&self, bin: &Path, args: &[&str], env: &[(&str, &str)]) -> Command {
        test_runtimes(&self.config);
        let mut c = self.cli(&["dispatch"]);
        c = {
            let mut n = Command::new(bin);
            n.args(c.get_args());
            for (k, v) in c.get_envs() {
                match v {
                    Some(v) => n.env(k, v),
                    None => n.env_remove(k),
                };
            }
            n
        };
        c.args(args)
            .env("AXE_CONFIG", &self.config)
            .env("AXE_DB", "/nonexistent/forbidden.sqlite")
            .env("AXE_BIN", BIN)
            // The node's own CLI installs stay in the test's folder (task 2735).
            .env("AXE_CLI_DIR", self.config.with_file_name("clis"))
            .envs(env.iter().copied())
            .env("PATH", self.harness_path(env));
        c
    }
    /// The node's `PATH`: the test's own (`env`'s `PATH`, else the
    /// process's), then a directory with a stub (exits 1: signed out, and
    /// prints no version, so the node uses it as it is) for every harness
    /// CLI. A node offers no login for a CLI it lacks (task
    /// 2734), so tests behave the same on hosts with and without the real
    /// CLIs; a test's own fakes, earlier on the PATH, still win.
    fn harness_path(&self, env: &[(&str, &str)]) -> String {
        use std::os::unix::fs::PermissionsExt as _;
        let dir = self.config.with_file_name("harness-stubs");
        std::fs::create_dir_all(&dir).unwrap();
        for h in axe::harness::HARNESSES {
            let stub = dir.join(h.bin);
            if !stub.exists() {
                std::fs::write(&stub, "#!/bin/sh\nexit 1\n").unwrap();
                std::fs::set_permissions(&stub, std::fs::Permissions::from_mode(0o755)).unwrap();
            }
        }
        let path = env
            .iter()
            .find(|(k, _)| *k == "PATH")
            .map(|(_, v)| v.to_string())
            .unwrap_or_else(|| std::env::var("PATH").unwrap_or_default());
        format!("{path}:{}", dir.display())
    }

    /// CLI command pointed at this server; writes authenticate via the token file.
    pub fn cli(&self, args: &[&str]) -> Command {
        let mut c = Command::new(BIN);
        c.args(args)
            .env("AXE_SERVER", &self.url)
            .env("AXE_TOKEN_FILE", &self.token_file)
            .env(
                "AXE_ADMISSION_HOLD",
                self.db.with_file_name("admission-hold.json"),
            )
            .env(
                "AXE_CONFIG",
                self.config.with_file_name("client-missing.toml"),
            )
            .env_remove("AXE_DB")
            .env_remove("AXE_ACTOR")
            .env_remove("AXE_SESSION")
            .env_remove("AXE_TOKEN");
        c
    }

    pub fn run(&self, args: &[&str]) -> Output {
        self.cli(args).output().unwrap()
    }

    /// Runs the CLI and returns stdout, asserting success.
    pub fn ok(&self, args: &[&str]) -> String {
        let out = self.run(args);
        assert!(out.status.success(), "{args:?}: {out:?}");
        String::from_utf8(out.stdout).unwrap()
    }

    /// The server's token, when it has one (reads need it).
    pub fn token(&self) -> Option<String> {
        std::fs::read_to_string(&self.token_file)
            .ok()
            .map(|t| t.trim().to_string())
    }

    /// A GET with the token, when the server has one.
    pub fn request(&self, path: &str) -> ureq::Request {
        let r = ureq::get(&format!("{}{path}", self.url));
        match self.token() {
            Some(t) => r.set("Authorization", &format!("Bearer {t}")),
            None => r,
        }
    }

    pub fn get(&self, path: &str) -> serde_json::Value {
        self.request(path).call().unwrap().into_json().unwrap()
    }

    /// Waits for a `--once` server to exit and returns its output.
    pub fn wait(mut self) -> Output {
        let status = self.child.wait().unwrap();
        let mut stdout = Vec::new();
        let mut stderr = Vec::new();
        self.child
            .stdout
            .take()
            .unwrap()
            .read_to_end(&mut stdout)
            .unwrap();
        self.child
            .stderr
            .take()
            .unwrap()
            .read_to_end(&mut stderr)
            .unwrap();
        Output {
            status,
            stdout,
            stderr,
        }
    }
}

impl Drop for Server {
    fn drop(&mut self) {
        let _ = self.child.kill();
        let _ = self.child.wait();
    }
}

pub struct Worker(pub Child);
impl Worker {
    pub fn wait(mut self) -> Output {
        let status = self.0.wait().unwrap();
        let mut stdout = Vec::new();
        let mut stderr = Vec::new();
        self.0
            .stdout
            .take()
            .unwrap()
            .read_to_end(&mut stdout)
            .unwrap();
        self.0
            .stderr
            .take()
            .unwrap()
            .read_to_end(&mut stderr)
            .unwrap();
        Output {
            status,
            stdout,
            stderr,
        }
    }

    /// Stops a node as `axe node` is stopped in service (SIGTERM) and waits
    /// for it to exit, which leaves its journal resolved. Use this, not drop
    /// (SIGKILL, a crash), before another node starts on the same server: a
    /// kill that lands between a server operation and the journal write
    /// after it makes the next node refuse to start until reconciled.
    pub fn stop(self) -> Output {
        unsafe {
            libc::kill(self.0.id() as i32, libc::SIGTERM);
        }
        let out = self.wait();
        assert!(out.status.success(), "node stop: {out:?}");
        out
    }
}
impl Drop for Worker {
    fn drop(&mut self) {
        let _ = self.0.kill();
        let _ = self.0.wait();
    }
}

/// Remote log fixture: owns files in the test's dispatcher directory, not in the API.
pub struct LogRelay {
    pub id: String,
    pub generation: String,
    pub logs: std::sync::Arc<std::sync::Mutex<std::collections::HashMap<i64, (PathBuf, bool)>>>,
    socket: std::net::TcpStream,
}
impl LogRelay {
    pub fn start(srv: &Server) -> Self {
        use tungstenite::client::IntoClientRequest;
        let id = "fixture".to_string();
        let r: serde_json::Value = ureq::post(&format!("{}/api/dispatcher/register", srv.url))
            .set("Authorization", &format!("Bearer {TOKEN}"))
            .send_json(serde_json::json!({"id":id,"generation":""}))
            .unwrap()
            .into_json()
            .unwrap();
        let generation = r["generation"].as_str().unwrap().to_string();
        let mut req = format!(
            "{}/api/dispatcher/connect?id={id}&generation={generation}",
            srv.url.replacen("http", "ws", 1)
        )
        .into_client_request()
        .unwrap();
        req.headers_mut()
            .insert("Authorization", format!("Bearer {TOKEN}").parse().unwrap());
        let (mut ws, _) = tungstenite::connect(req).unwrap();
        let socket = match ws.get_ref() {
            tungstenite::stream::MaybeTlsStream::Plain(s) => s.try_clone().unwrap(),
            _ => panic!("local socket"),
        };
        let logs = std::sync::Arc::new(std::sync::Mutex::new(std::collections::HashMap::<
            i64,
            (PathBuf, bool),
        >::new()));
        let shared = logs.clone();
        std::thread::spawn(move || {
            while let Ok(m) = ws.read() {
                if !m.is_text() {
                    continue;
                }
                let q: serde_json::Value = serde_json::from_str(m.to_text().unwrap()).unwrap();
                let response = if q["kind"] == "log" {
                    let entry = shared
                        .lock()
                        .unwrap()
                        .get(&q["run"].as_i64().unwrap())
                        .cloned();
                    match entry {
                        Some((path, done)) => match axe::run_log::read(
                            &path,
                            q["after"].as_u64(),
                            q["before"].as_u64(),
                            q["generation"].as_str(),
                            done,
                        ) {
                            Ok(page) => serde_json::json!({"page":page,"log_complete":done}),
                            Err(e) => serde_json::json!({"unavailable":e.to_string()}),
                        },
                        None => serde_json::json!({"unavailable":"unknown run"}),
                    }
                } else if q["kind"] == "log_meta" {
                    let entry = shared
                        .lock()
                        .unwrap()
                        .get(&q["run"].as_i64().unwrap())
                        .cloned();
                    match entry {
                        Some((path, _)) => axe::run_log::run_files(&path, None),
                        None => serde_json::json!({"unavailable":"unknown run"}),
                    }
                } else if q["kind"] == "runtime_retry" {
                    // The node's answer to a retry (`Registry::retry`).
                    let name = q["runtime"].as_str().unwrap_or_default();
                    serde_json::json!({"runtime":name,"note":format!("runtime {name} is ok again")})
                } else {
                    serde_json::json!({"ok":true})
                };
                if ws
                    .send(tungstenite::Message::text(response.to_string()))
                    .is_err()
                {
                    break;
                }
            }
        });
        Self {
            id,
            generation,
            logs,
            socket,
        }
    }
    pub fn add(&self, conn: &rusqlite::Connection, id: i64, path: &Path, done: bool) {
        conn.execute(
            "INSERT OR REPLACE INTO dispatch_runs VALUES(?1,?2,?3,'running')",
            rusqlite::params![id, self.id, self.generation],
        )
        .unwrap();
        self.logs
            .lock()
            .unwrap()
            .insert(id, (path.to_owned(), done));
    }
}
impl Drop for LogRelay {
    fn drop(&mut self) {
        let _ = self.socket.shutdown(std::net::Shutdown::Both);
    }
}

/// A node runs only the runtimes in its registry. For a config whose
/// registry does not exist yet, writes one runtime per agent the file sets
/// (`agent = "<name>"`; one of a harness gets its own login directory and
/// no login probe), so a rig's fake agents run as before; a test that sets
/// up its own registry, or wants none, makes the directory first. A config
/// that does not load is left to the node.
pub fn test_runtimes(config: &Path) {
    let Ok(text) = std::fs::read_to_string(config) else {
        return;
    };
    let Ok(cfg) = axe::config::Config::parse(&text) else {
        return;
    };
    let dir = match &cfg.runtimes.dir {
        Some(d) => axe::config::expand_tilde(d),
        None => config.with_file_name("runtimes"),
    };
    if dir.exists() {
        return;
    }
    for (name, a) in cfg.agents.iter().filter(|(_, a)| !a.builtin) {
        let rt = dir.join(name);
        std::fs::create_dir_all(&rt).unwrap();
        let login = match a.harness() {
            Some(_) => format!(
                "probe = []\nlogin_dir = {:?}\n",
                rt.join("home").display().to_string()
            ),
            None => String::new(),
        };
        std::fs::write(
            rt.join("runtime.toml"),
            format!("agent = {name:?}\n{login}"),
        )
        .unwrap();
    }
    std::fs::create_dir_all(&dir).unwrap();
}
