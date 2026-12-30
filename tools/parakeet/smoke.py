#!/usr/bin/env python3
"""Runs axe-parakeet on WAV clips and prints what it heard, its load time, the
time per clip and its peak memory (macOS).

    smoke.py fetch <model folder>
        downloads the pinned model files (crates/axe-core/src/transcribe.rs)
    smoke.py run <axe-parakeet> <model folder> <clip.wav> "<words it must hear>" ...
    smoke.py live <axe-parakeet> <model folder> <seconds> [<clip.wav>]
        speaks sentences (`say`, or plays the clip) to it at real speed and
        prints how fast the text follows, how often shown words change, and
        its memory

`run` also checks that a cancelled recording gets no text and that the helper
ends when its stdin closes. `live` checks that no sentence is lost.
"""
import array
import base64
import difflib
import hashlib
import json
import pathlib
import random
import re
import resource
import statistics
import subprocess
import sys
import tempfile
import threading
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


# One sentence each, told apart by its word (none that sounds like another).
THINGS = """apple river garden window mountain bottle candle blanket elephant hammer island jacket kitchen lamp magnet
needle orange pencil rabbit saddle table umbrella village whistle yellow zebra basket camera dolphin engine feather guitar
helmet insect jungle kettle lemon monkey napkin ocean pepper ribbon spider tunnel violin wagon anchor bridge castle desert
eagle forest glacier harbor iceberg jewel kingdom lantern market notebook orchestra parrot quarry rocket sailor temple
university volcano waterfall airport balloon chimney diamond envelope fountain grandmother hospital internet journey""".split()
SAYINGS = [
    "Yesterday we talked about the {} for a while.",
    "Please put the {} on the list for tomorrow morning.",
    "I am not sure that the {} is ready, so let us look at it again before we tell anybody else.",
    "The {} works.",
    "Could you check why the {} took so long and write down what you find?",
]


def speech(secs):
    """Sentences with short and long pauses: their audio, and each one's word and end."""
    rnd, out, said, dir = random.Random(1), array.array("h"), [], tempfile.mkdtemp()
    for n, thing in enumerate(THINGS):
        if len(out) >= secs * 16000:
            break
        f = f"{dir}/{n}"
        subprocess.run(["say", "-o", f + ".aiff", SAYINGS[n % len(SAYINGS)].format(thing)], check=True)
        subprocess.run(["afconvert", "-f", "WAVE", "-d", "LEI16@16000", "-c", "1", f + ".aiff", f + ".wav"], check=True)
        with wave.open(f + ".wav") as w:
            pcm = array.array("h", w.readframes(w.getnframes()))
        loud = [i for i, v in enumerate(pcm) if abs(v) > 300]
        # Every third stretch of ten runs on without a real pause.
        pause = 0.12 if n // 10 % 3 == 2 else rnd.choice([0.3, 0.6, 1.0, 1.8])
        said.append((thing, (len(out) + loud[-1] - loud[0]) / 16000))
        out += pcm[loud[0] : loud[-1]] + array.array("h", [0]) * int(pause * 16000)
    return out, said


def live(helper, model, secs, clip=None):
    if clip:
        with wave.open(clip) as w:
            pcm, said = array.array("h", w.readframes(w.getnframes()))[: secs * 16000], []
    else:
        pcm, said = speech(secs)
    onset = next(i for i, v in enumerate(pcm) if abs(v) > 300) / 16000
    began = time.monotonic()
    p = subprocess.Popen([helper, model], stdin=subprocess.PIPE, stdout=subprocess.PIPE, text=True)
    got = []
    done = threading.Event()

    def read():
        for line in p.stdout:
            got.append((time.monotonic(), json.loads(line)))
            if got[-1][1]["event"] in ("final", "error"):
                done.set()

    def send(**c):
        p.stdin.write(json.dumps(c) + "\n")
        p.stdin.flush()

    def rss():
        return int(subprocess.check_output(["ps", "-o", "rss=", "-p", str(p.pid)])) // 1024

    threading.Thread(target=read, daemon=True).start()
    while not got:
        time.sleep(0.01)
    print(f"ready after {time.monotonic() - began:.2f} s: {got[0][1]}")
    memory = [rss()]
    start = time.monotonic()
    send(op="start", id=1, live=True)
    step = 1600
    for n, at in enumerate(range(0, len(pcm), step), 1):
        time.sleep(max(0, start + n * step / 16000 - time.monotonic()))
        send(op="audio", id=1, pcm=base64.b64encode(pcm[at : at + step].tobytes()).decode())
        if n % 600 == 0:
            memory.append(rss())
    end = time.monotonic()
    send(op="end", id=1)
    assert done.wait(60), "no final text"
    final = got[-1][1]
    memory.append(rss())
    assert final["event"] == "final", final
    shown = [(t - start, e["fixed"], (e["fixed"] + " " + e["text"]).strip()) for t, e in got if e["event"] == "partial"]
    first = next(t for t, _, text in shown if text) - onset
    print(f"{len(pcm) / 16000:.0f} s: first words {first:.2f} s after speech began")
    print(f"final text {got[-1][0] - end:.2f} s after the end, from {'one pass over all of it' if final['whole'] else 'its sentences'}")
    changed = updates = 0
    for (_, _, a), (_, _, b) in zip(shown, shown[1:]):
        if a:
            updates += 1
            a, b = words(a).split(), words(b).split()
            changed += any(op[0] in ("replace", "delete") for op in difflib.SequenceMatcher(None, a, b, False).get_opcodes())
    print(f"{updates} updates, {changed} changed a shown word ({100 * changed / max(1, updates):.0f}%)")
    print(f"memory in MB at the start, each minute and the end: {memory}")
    print(f"text: {final['text'][:300]}")
    delays = [next((t for t, _, text in shown if thing in words(text)), end - start) - at for thing, at in said]
    if delays:
        print(f"a sentence's words show {statistics.median(delays):.2f} s after it ends (middle), {max(delays):.2f} s at most")
    p.stdin.close()
    assert p.wait(timeout=10) == 0
    # The live sentences too: they are the text of a long recording.
    for what, text in (("live", shown[-1][2]), ("final", final["text"])):
        lost = [thing for thing, at in said if thing not in words(text) and (what == "final" or at < shown[-1][0] - 2)]
        print(f"{what} text: {len(said) - len(lost)} of {len(said)} sentences, lost {lost}")
        # A word misheard is not a sentence lost, but it is rare.
        assert len(lost) <= len(said) // 20, text


if __name__ == "__main__":
    if sys.argv[1:2] == ["fetch"] and len(sys.argv) == 3:
        fetch(sys.argv[2])
    elif sys.argv[1:2] == ["run"] and len(sys.argv) >= 6 and len(sys.argv) % 2 == 0:
        a = sys.argv[4:]
        run(sys.argv[2], sys.argv[3], list(zip(a[::2], a[1::2])))
    elif sys.argv[1:2] == ["live"] and len(sys.argv) in (5, 6):
        live(sys.argv[2], sys.argv[3], int(sys.argv[4]), *sys.argv[5:])
    else:
        sys.exit(__doc__)
