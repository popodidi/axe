"""A throwaway axe server and node in a bubblewrap sandbox.

Inside, nothing of the machine is visible but its system libraries, the axe
binary under test, one harness CLI and that CLI's login: no home folder, no
axe credentials, no host name. The network is the machine's, because the model
needs it; the server listens on a loopback port of its own.
"""
from __future__ import annotations

import json
import os
import shutil
import signal
import subprocess
import time
import urllib.request
from pathlib import Path

HERE = Path(__file__).resolve().parent
HOME = "/eval/home"
OWNER_CONFIG = "/dev/null"

# Per harness: its CLI, and the login files copied into the sandbox (from a
# runtime's folder on this machine, to the same place in the sandbox's).
HARNESSES = {
    "claude-code": {"bin": "claude", "agent": "claude", "login": ["login"]},
    "antigravity": {
        "bin": "agy",
        "agent": "antigravity",
        "login": ["home/.gemini/antigravity-cli/antigravity-oauth-token"],
        "login_dir": "home",
    },
}


class Runtime:
    """What runs the model: `<harness>[:<model>[:<effort>]]` and the folder of
    a logged-in axe runtime on this machine."""

    def __init__(self, use: str, login: Path | None, cli: str | None = None):
        self.use = use
        self.harness, _, self.model = use.partition(":")
        if self.harness not in HARNESSES:
            raise SystemExit(f"runtime {use}: want one of {', '.join(HARNESSES)}")
        self.spec = HARNESSES[self.harness]
        name = self.spec["bin"]
        found = cli or shutil.which(name)
        if not found:
            raise SystemExit(f"{name} is not on PATH")
        self.cli = Path(found).resolve()
        self.name = f"{name}-1"
        if login is None:
            root = Path("~/.config/axe/runtimes").expanduser()
            dirs = [p for p in sorted(root.glob("*")) if self._is_logged_in(p)]
            if not dirs:
                raise SystemExit(f"no logged-in {self.harness} runtime in {root}; pass --login DIR")
            login = dirs[0]
        self.login = login

    def _is_logged_in(self, d: Path) -> bool:
        return all((d / f).exists() for f in self.spec["login"])

    def version(self) -> str:
        out = subprocess.run([self.cli, "--version"], capture_output=True, text=True, timeout=60)
        return out.stdout.strip().splitlines()[0] if out.stdout.strip() else "unknown"

    def install(self, home: Path) -> None:
        """The runtime's folder in the sandbox's home, with a copy of the login."""
        d = home / ".config/axe/runtimes" / self.name
        d.mkdir(parents=True, exist_ok=True)
        at = f'login_dir = "{HOME}/.config/axe/runtimes/{self.name}/{self.spec["login_dir"]}"\n' if "login_dir" in self.spec else ""
        (d / "runtime.toml").write_text(f'harness = "{self.harness}"\nagent = "{self.spec["agent"]}"\n{at}')
        for f in self.spec["login"]:
            src, dst = self.login / f, d / f
            dst.parent.mkdir(parents=True, exist_ok=True)
            if src.is_dir():
                shutil.copytree(src, dst, dirs_exist_ok=True)
            else:
                shutil.copy2(src, dst)

    def forget(self, home: Path) -> None:
        """Deletes the copied login."""
        shutil.rmtree(home / ".config/axe/runtimes" / self.name / "login", ignore_errors=True)
        for f in self.spec["login"]:
            p = home / ".config/axe/runtimes" / self.name / f
            if p.is_file():
                p.unlink()


class Axe:
    """`axe mono` in a sandbox over `root`, and the owner's CLI to it."""

    def __init__(self, axe: Path, root: Path, port: int, runtime: Runtime | None, edits: list | None = None):
        self.axe, self.root, self.port, self.runtime = axe, root, port, runtime
        self.url = f"http://127.0.0.1:{port}"
        self.home = root / "home"
        self.proc: subprocess.Popen | None = None
        self.home.mkdir(parents=True, exist_ok=True)
        (root / "bin").mkdir(exist_ok=True)
        (root / "cli").mkdir(exist_ok=True)
        if runtime:
            shim = root / "bin" / runtime.spec["bin"]
            shutil.copy2(HERE / "agent_shim.py", shim)
            shim.chmod(0o755)
        (root / "edits.json").write_text(json.dumps(edits or []))

    def _config(self) -> None:
        d = self.home / ".config/axe"
        d.mkdir(parents=True, exist_ok=True)
        text = (
            '[telemetry]\nendpoint = "http://127.0.0.1:9"\n'
            # Bot runs only: a task a bot queues is never started.
            "[pool]\ntotal = 1\nbots = 3\n"
            '[runtimes]\ndir = "~/.config/axe/runtimes"\n'
        )
        if self.runtime:
            self.runtime.install(self.home)
        (d / "config.toml").write_text(text)

    def _bwrap(self) -> list[str]:
        etc = self.root / "etc"
        etc.mkdir(exist_ok=True)
        uid, gid = os.getuid(), os.getgid()
        (etc / "passwd").write_text(f"eval:x:{uid}:{gid}::{HOME}:/bin/bash\n")
        (etc / "group").write_text(f"eval:x:{gid}:\n")
        (etc / "hosts").write_text("127.0.0.1 localhost evalbox\n")
        (etc / "nsswitch.conf").write_text("passwd: files\ngroup: files\nhosts: files dns\n")
        # Name servers only: a search domain would name the machine's network.
        servers = [l for l in Path("/etc/resolv.conf").read_text().splitlines() if l.startswith("nameserver")]
        (etc / "resolv.conf").write_text("\n".join(servers) + "\n")
        args = ["bwrap", "--die-with-parent", "--unshare-pid", "--unshare-ipc", "--unshare-uts",
                "--hostname", "evalbox", "--proc", "/proc", "--dev", "/dev", "--tmpfs", "/tmp",
                "--ro-bind", "/usr", "/usr"]
        for p in ("/bin", "/sbin", "/lib", "/lib64"):
            if os.path.islink(p):
                args += ["--symlink", os.readlink(p), p]
            elif os.path.isdir(p):
                args += ["--ro-bind", p, p]
        for p in ("/etc/ssl", "/etc/ca-certificates", "/etc/alternatives", "/etc/ld.so.cache", "/etc/localtime"):
            args += ["--ro-bind-try", p, p]
        for f in ("passwd", "group", "hosts", "nsswitch.conf", "resolv.conf"):
            args += ["--ro-bind", str(etc / f), f"/etc/{f}"]
        args += ["--bind", str(self.root), "/eval", "--ro-bind", str(self.axe), "/eval/bin/axe"]
        if self.runtime:
            args += ["--ro-bind", str(self.runtime.cli), f"/eval/cli/{self.runtime.spec['bin']}"]
        env = {"HOME": HOME, "PATH": "/eval/bin:/usr/bin:/bin", "LANG": "C.UTF-8", "TERM": "dumb",
               "DO_NOT_TRACK": "1", "USER": "eval", "SHELL": "/bin/bash", "AXE_UPDATE_CHECK": "0"}
        args += ["--clearenv"]
        for k, v in env.items():
            args += ["--setenv", k, v]
        return args + ["--chdir", HOME]

    def start(self) -> None:
        self._config()
        (self.root / "bin/axe").touch()
        if self.runtime:
            (self.root / "cli" / self.runtime.spec["bin"]).touch()
        cmd = self._bwrap() + ["/eval/bin/axe", "mono", "--listen", f"127.0.0.1:{self.port}"]
        log = open(self.root / "mono.log", "ab")
        self.proc = subprocess.Popen(cmd, stdout=log, stderr=log, stdin=subprocess.DEVNULL, start_new_session=True)
        self.wait(lambda: self.get("/api/dispatcher").get("connected"), 40, "the node to connect")

    def stop(self) -> None:
        if self.proc and self.proc.poll() is None:
            os.killpg(self.proc.pid, signal.SIGINT)
            try:
                self.proc.wait(5)
            except subprocess.TimeoutExpired:
                os.killpg(self.proc.pid, signal.SIGKILL)
                self.proc.wait()
        self.proc = None

    def wait(self, ready, seconds: float, what: str, every: float = 0.2):
        end = time.time() + seconds
        while time.time() < end:
            if self.proc and self.proc.poll() is not None:
                raise RuntimeError(f"axe mono exited: {(self.root / 'mono.log').read_text()[-2000:]}")
            try:
                got = ready()
                if got:
                    return got
            except OSError:
                pass
            time.sleep(every)
        raise TimeoutError(f"no {what} in {seconds:.0f}s; the node said: {(self.root / 'mono.log').read_text()[-800:]}")

    def get(self, path: str):
        with urllib.request.urlopen(self.url + path, timeout=20) as r:
            return json.load(r)

    def post(self, path: str, body: dict):
        req = urllib.request.Request(self.url + path, json.dumps(body).encode(), {"content-type": "application/json"})
        with urllib.request.urlopen(req, timeout=20) as r:
            return json.load(r)

    def cli(self, *args: str, actor: str = "human", stdin: str | None = None) -> str:
        """The axe CLI on this machine as `actor`, with nothing of the machine's own axe setup."""
        env = {"PATH": "/usr/bin:/bin", "HOME": str(self.root / "owner"), "AXE_SERVER": self.url,
               "AXE_CONFIG": OWNER_CONFIG, "AXE_ACTOR": actor, "DO_NOT_TRACK": "1", "AXE_UPDATE_CHECK": "0"}
        if actor.startswith("bot:"):
            env["AXE_BOT"] = actor[4:]
        r = subprocess.run([str(self.axe), *args], capture_output=True, text=True, env=env, input=stdin, timeout=60)
        if r.returncode:
            raise RuntimeError(f"axe {' '.join(args)}: {r.stderr.strip()}")
        return r.stdout

    def json(self, *args: str, actor: str = "human"):
        return json.loads(self.cli(*args, "--json", actor=actor))
