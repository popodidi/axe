#!/usr/bin/env python3
"""Runs axe-parakeet on WAV clips and prints what it heard, its load time, the
time per clip and its peak memory (macOS).

    smoke.py fetch <model folder>
        downloads the pinned model files (crates/axe-core/src/transcribe.rs)
    smoke.py run <axe-parakeet> <model folder> <clip.wav> "<words it must hear>" ...

`run` also checks that a cancelled recording gets no text and that the helper
ends when its stdin closes.
"""
import base64
import hashlib
import json
import pathlib
import re
import resource
import subprocess
import sys
import time
import urllib.request
import wave

ROOT = pathlib.Path(__file__).resolve().parents[2]


def fetch(to):
    text = (ROOT / "crates/axe-core/src/transcribe.rs").read_text()
    base = re.search(r'"(https://huggingface\.co/FluidInference/[^"]+/resolve/[0-9a-f]{40}/)"', text)[1]
    pins = re.findall(r'parakeet_file!\(\s*"([^"]+)",\s*"([0-9a-f]{64})",\s*([0-9_]+)\s*\)', text)
    assert len(pins) == 21, len(pins)
    for name, sha, size in pins:
        path = pathlib.Path(to) / name
        path.parent.mkdir(parents=True, exist_ok=True)
        urllib.request.urlretrieve(base + name, path)
        data = path.read_bytes()
        assert len(data) == int(size.replace("_", "")), name
        assert hashlib.sha256(data).hexdigest() == sha, name
    print(f"{len(pins)} files match their pins")


def words(s):
    return re.sub(r"[^a-z ]", "", s.lower().replace("-", " "))


def run(helper, model, clips):
    began = time.monotonic()
    p = subprocess.Popen([helper, model], stdin=subprocess.PIPE, stdout=subprocess.PIPE, text=True)

    def send(**c):
        p.stdin.write(json.dumps(c) + "\n")
        p.stdin.flush()

    def event():
        line = p.stdout.readline()
        assert line, f"the helper ended: {p.wait()}"
        return json.loads(line)

    def audio(i, path):
        with wave.open(path) as w:
            assert (w.getframerate(), w.getnchannels(), w.getsampwidth()) == (16000, 1, 2), path
            secs = w.getnframes() / 16000
            while pcm := w.readframes(16000):
                send(op="audio", id=i, pcm=base64.b64encode(pcm).decode())
        return secs

    e = event()
    assert e["event"] == "ready", e
    print(f"ready: {time.monotonic() - began:.2f} s after start, model load {e['ms']} ms")
    send(op="start", id=1)
    audio(1, clips[0][0])
    send(op="cancel", id=1)
    assert event() == {"event": "cancelled", "id": 1}
    for i, (path, want) in enumerate(clips, 2):
        send(op="start", id=i)
        secs = audio(i, path)
        t = time.monotonic()
        send(op="end", id=i)
        e = event()
        print(f"{pathlib.Path(path).name}: {secs:.1f} s of audio, text after {time.monotonic() - t:.2f} s: {e}")
        assert (e["event"], e["id"]) == ("final", i), e
        assert words(want) in words(e["text"]), f"expected {want!r}"
    p.stdin.close()
    assert p.wait(timeout=5) == 0
    peak = resource.getrusage(resource.RUSAGE_CHILDREN).ru_maxrss
    print(f"ended with its stdin; peak memory {peak / 1e6:.0f} MB")


if __name__ == "__main__":
    if sys.argv[1:2] == ["fetch"] and len(sys.argv) == 3:
        fetch(sys.argv[2])
    elif sys.argv[1:2] == ["run"] and len(sys.argv) >= 6 and len(sys.argv) % 2 == 0:
        a = sys.argv[4:]
        run(sys.argv[2], sys.argv[3], list(zip(a[::2], a[1::2])))
    else:
        sys.exit(__doc__)
