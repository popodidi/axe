"""A stand-in Axe Desktop window: it registers for remote control on the chat
WebSocket and answers `axe rc` from a small state (chat, tabs, panes), as an
owner who always allows the bot. Wire: crates/axe-server/src/server/rc_hub.rs,
desktop/src/shared/rc.ts."""
from __future__ import annotations

import base64
import json
import os
import re
import socket
import struct
import threading

WIDGETS = ["axe.pulse", "axe.tasks", "axe.runs", "axe.cost", "axe.attention", "axe.services", "axe.fleet",
           "axe.goals", "axe.terminal", "axe.doc", "axe.task", "axe.run", "axe.browser", "axe.blob"]
ACTIONS = ["workspace.pane.open", "workspace.pane.split", "workspace.pane.navigate", "workspace.pane.resize",
           "workspace.pane.move", "workspace.pane.close", "workspace.tab.create", "workspace.tab.select",
           "search.open", "settings.open", "settings.close", "chat.open", "ui.highlight"]


class Refused(Exception):
    def __init__(self, code: str, message: str):
        super().__init__(message)
        self.error = {"status": 400, "code": code, "message": message}


class Window:
    def __init__(self, port: int, chat: int):
        self.state = {"companion.form": "side", "companion.side": "left", "companion.width": 420,
                      "workspace.focus": "pane_1", "workspace.zoom": None, "settings.theme": "light"}
        self.panes = [{"id": "pane_1", "widget": "axe.doc", "shows": "shelfmark/docs/release-steps.md", "state": "ready"}]
        self.chat, self.calls, self.rev, self.next_pane = chat, [], 1, 2
        self.sock = socket.create_connection(("127.0.0.1", port), 10)
        self._handshake(port)
        self.sock.settimeout(None)
        threading.Thread(target=self._serve, daemon=True).start()

    # -- WebSocket, client side -------------------------------------------
    def _handshake(self, port: int) -> None:
        key = base64.b64encode(os.urandom(16)).decode()
        self.sock.sendall((
            f"GET /api/chat/ws?rc=1 HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nUpgrade: websocket\r\n"
            f"Connection: Upgrade\r\nSec-WebSocket-Key: {key}\r\nSec-WebSocket-Version: 13\r\n\r\n").encode())
        head = b""
        while not head.endswith(b"\r\n\r\n"):
            b = self.sock.recv(1)
            if not b:
                raise ConnectionError("the chat socket closed during its handshake")
            head += b
        if b" 101 " not in head.split(b"\r\n")[0]:
            raise ConnectionError(head.split(b"\r\n")[0].decode())

    def _read(self, n: int) -> bytes:
        out = b""
        while len(out) < n:
            b = self.sock.recv(n - len(out))
            if not b:
                raise ConnectionError("closed")
            out += b
        return out

    def _frame(self) -> tuple[int, bytes]:
        data = b""
        first = 0
        while True:
            a, b = self._read(2)
            n = b & 127
            if n == 126:
                n = struct.unpack(">H", self._read(2))[0]
            elif n == 127:
                n = struct.unpack(">Q", self._read(8))[0]
            data += self._read(n)
            first = first or a & 15
            if a & 128:
                return first, data

    def _send(self, op: int, data: bytes) -> None:
        mask = os.urandom(4)
        n = len(data)
        head = bytes([128 | op]) + (bytes([128 | n]) if n < 126 else bytes([254]) + struct.pack(">H", n)
                                    if n < 65536 else bytes([255]) + struct.pack(">Q", n))
        self.sock.sendall(head + mask + bytes(c ^ mask[i % 4] for i, c in enumerate(data)))

    def _serve(self) -> None:
        try:
            while True:
                op, data = self._frame()
                if op == 8:
                    return
                if op == 9:
                    self._send(10, data)
                if op != 1:
                    continue
                m = json.loads(data)
                if m.get("type") == "hello":
                    self._json({"type": "rc_hello", "client_id": "desk-1", "name": "desk", "rc": 1,
                                "enabled": True, "features": ["run", "brief"], "app_version": "0.0.0-eval"})
                elif m.get("type") == "rc_req":
                    self._json({"type": "rc_res", "rid": m["rid"], **self.answer(m)})
        except (OSError, ConnectionError):
            pass

    def _json(self, v: dict) -> None:
        self._send(1, json.dumps(v).encode())

    def close(self) -> None:
        self.sock.close()

    # -- What the window does ---------------------------------------------
    def view(self) -> dict:
        s = self.state
        return {"chat": {"form": s["companion.form"], "side": s["companion.side"], "width": s["companion.width"],
                         "open": self.chat, "thread": None},
                "canvas": {"tab": "tab_1", "tabs": 1, "panes": self.panes, "focus": s["workspace.focus"],
                           "zoom": s["workspace.zoom"]},
                "over": None}

    def answer(self, m: dict) -> dict:
        verb, body = m["verb"], m.get("body") or {}
        if verb != "brief":
            self.calls.append({"verb": verb, "path": m.get("path"), "body": body})
        try:
            got = self.steps(body.get("steps") or []) if verb == "run" else self.one(verb, m.get("path"), body)
        except Refused as e:
            return {"ok": False, "error": e.error}
        return {"ok": True, "body": {**got, "rev": self.rev, "window": self.view()}}

    def one(self, verb: str, path, body: dict) -> dict:
        if verb == "show":
            return self.show(body)
        if verb == "set":
            for k in body:
                if k not in self.state:
                    raise Refused("rc_unknown", f"{k}: no such path; `axe rc show` lists them")
            self.state.update(body)
            self.rev += 1
            return {"state": body}
        if verb == "do":
            return self.act(path or "", body)
        return {}

    def show(self, body: dict) -> dict:
        want = body.get("paths") or []
        want = [want] if isinstance(want, str) else want

        def hit(n: str) -> bool:
            return not want or any(n == w or n.startswith(w + ".") for w in want)

        manifest = [{"name": k, "kind": "write", "scope": "view", "summary": k, "schema": {}} for k in self.state if hit(k)]
        manifest += [{"name": a, "action": True, "kind": "write", "scope": "view", "summary": a,
                      "schema": {"type": "object"}} for a in ACTIONS if hit(a)]
        return {"schema_rev": "r1", "manifest": manifest, "state": {k: v for k, v in self.state.items() if hit(k)}}

    def pane(self, pid) -> dict:
        for p in self.panes:
            if p["id"] == pid:
                return p
        raise Refused("rc_invalid", f"no pane {pid}")

    def act(self, name: str, a: dict) -> dict:
        if name not in ACTIONS:
            raise Refused("rc_unknown", f"{name}: no such action; `axe rc show` lists them")
        self.rev += 1
        if name in ("workspace.pane.open", "workspace.pane.split"):
            if a.get("widget") not in WIDGETS:
                raise Refused("rc_invalid", f"widget: one of {', '.join(WIDGETS)}")
            target = a.get("targetPaneId")
            at = self.panes.index(self.pane(target)) if target else len(self.panes) - 1
            new = {"id": f"pane_{self.next_pane}", "widget": a["widget"], "state": "ready"}
            shows = (a.get("bindings") or {}).get("path")
            if shows:
                new["shows"] = shows
            self.next_pane += 1
            self.panes.insert(at if a.get("position") in ("left", "top") else at + 1, new)
            self.state["workspace.focus"] = new["id"]
            return {"paneId": new["id"]}
        if name == "workspace.pane.close":
            self.panes.remove(self.pane(a.get("paneId")))
        elif name.startswith("workspace.pane."):
            self.pane(a.get("paneId"))
        return {}

    def steps(self, steps: list) -> dict:
        done: list[dict] = []

        def fill(v):
            if isinstance(v, dict):
                return {k: fill(x) for k, x in v.items()}
            ref = re.fullmatch(r"@(\d+)\.(\w+)", v) if isinstance(v, str) else None
            if not ref:
                return v
            try:
                return done[int(ref[1]) - 1]["result"][ref[2]]
            except (IndexError, KeyError):
                raise Refused("rc_invalid", f"{v}: no such result") from None

        for i, s in enumerate(steps, 1):
            try:
                if "set" in s:
                    what, got = "set", self.one("set", None, fill(s["set"]))
                elif "do" in s:
                    what, got = f"do {s['do']}", self.act(s["do"], fill(s.get("args") or {}))
                elif "wait" in s:
                    what, got = "wait", {"state": self.pane(fill(s["wait"]))["state"]}
                else:
                    what, got = "show", self.show({"paths": s.get("show")})
            except Refused as e:
                return {"done": len(done), "of": len(steps), "steps": done, "failed": {"step": i, "error": e.error}}
            done.append({"step": i, "what": what, "result": got})
        return {"done": len(done), "of": len(steps), "steps": done}
