#!/usr/bin/env python3
"""Stands in for the harness CLI on the sandbox's PATH and starts the real one
(/eval/cli/<name>) with the same arguments.

Two additions. While /eval/silent.json exists (the world is being seeded) a bot
run starts no model: it sends the reply written there and ends. And for
`run --break`, a prompt that is wrong on purpose, it applies the edits of
/eval/edits.json ([["system"|"first", regex, replacement], ...]) to the system
prompt or the first prompt. With no edits both reach the CLI as axe wrote them.
"""
import json
import os
import re
import subprocess
import sys

argv = sys.argv[1:]
edits = json.load(open("/eval/edits.json"))
files = [argv[i + 1] for i, a in enumerate(argv[:-1]) if a == "--append-system-prompt-file"]
if "--agent" in argv:
    name = argv[argv.index("--agent") + 1]
    files.append(os.path.expanduser(f"~/.gemini/config/agents/{name}/agent.md"))


def edit(text: str, target: str) -> str:
    for where, pattern, new in edits:
        if where == target:
            text, n = re.subn(pattern, lambda _: new, text, count=1, flags=re.S)
            if not n:
                sys.exit(f"prompt edit matched nothing: {pattern}")
    return text


if files and edits:
    for f in files:
        text = edit(open(f).read(), "system")
        with open(f, "w") as out:
            out.write(text)
    # The first prompt is the last argument (Claude Code) or `--print=` (Antigravity).
    argv[-1] = edit(argv[-1], "first")
if files and os.path.exists("/eval/silent.json"):
    if os.environ.get("AXE_BOT_CONTEXT", "").startswith("axe_chat:"):
        subprocess.run(["axe", "chat", "send", json.load(open("/eval/silent.json"))["reply"]], check=True, stdout=subprocess.DEVNULL)
    print(json.dumps({"type": "result", "subtype": "success", "is_error": False, "result": "", "conversation_id": "seed"}))
    sys.exit(0)
name = os.path.basename(sys.argv[0])
os.execv(f"/eval/cli/{name}", [name, *argv])
