//! Voice transcription, the core action behind a bot's voice inputs: the
//! node hands it a voice wake's audio (Ogg/Opus, fetched through
//! `GET /api/bots/<bot>/wakes/<wake>/voice` whatever the channel,
//! `voice.rs`) and it returns a [`Transcript`]; the node stores it on the
//! source message (`voice::set_transcript`) and the prompt line carries it
//! with [`MARK`] (`bot::wake_line`). It never fails: an error is a
//! transcript with `error` set, so the bot still gets the message and its
//! attachment.
//!
//! The engine runs locally, with no API or key, in a child process, so the
//! model is loaded for one message and its memory is gone when the process
//! exits ([`Local`]). Which model is a pick (store doc
//! harvis/docs/decisions/axe-stt-model-choice.md): [`MODELS`] lists them
//! (SenseVoice-Small, the [`DEFAULT_MODEL`], through sherpa-onnx; Whisper
//! through whisper.cpp; Apple's on-device speech on macOS 26+), each
//! platform supports some ([`supported`]), and a node's comes from the
//! server (`nodes.stt_model`). Engines and weights are pinned by URL, size
//! and sha256 ([`ENGINES`], [`ModelSpec::weights`]) and downloaded only when
//! picked ([`install_model`]) into `~/.cache/axe/stt`.
//!
//! Parakeet ([`PARAKEET`]) is listed here too, so its files are pinned,
//! installed and removed like the others, but only Axe Desktop runs it: its
//! engine is the helper inside the app ([`EngineKind::Parakeet`]), which
//! Desktop talks to itself. [`supported`] (nodes, `axe transcribe`) leaves
//! it out; [`supported_here`] (`axe stt … --local`) has it.
use crate::telemetry::child::Child;
use crate::telemetry::names::Program;
use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::{Duration, Instant};

use anyhow::{bail, Context, Result};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use sha2::{Digest, Sha256};

/// Leads the text of a transcribed voice message in a bot's prompt.
pub const MARK: &str = "[voice message, auto-transcribed, may contain errors]";
/// Leads a voice message whose transcription failed; the reason follows.
pub const FAILED: &str = "[voice message, transcription failed";

/// Longest voice message transcribed; a longer one gets a failure marker.
pub const MAX_AUDIO_SECS: f64 = 300.0;
/// Largest voice file read (Telegram bots download at most 20 MB).
pub const MAX_AUDIO_BYTES: usize = 20 << 20;
/// The rate the engine reads.
pub const RATE: u32 = 16_000;

/// A voice message's transcript, stored on the message under
/// `flags.transcript`: `text`, or `error` when it failed. Transcripts
/// stored while voice correction existed (v0.12 dev builds) may also carry
/// `corrected` and `correction`; they are ignored.
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
pub struct Transcript {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub text: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
    /// Detected language (`zh`, `en`, ...), when the engine reports one.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub lang: Option<String>,
    /// The engine and model, e.g. `sensevoice-small-int8-2024-07-17`.
    #[serde(default)]
    pub engine: String,
    /// Seconds of audio.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub audio_secs: Option<f64>,
    /// Wall time of the whole action (decode, model load, inference), ms.
    #[serde(default)]
    pub ms: u64,
    /// Peak resident memory of the engine process, MB.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub peak_rss_mb: Option<u64>,
}

impl Transcript {
    /// The text shown and given to the bot. `None` without speech.
    pub fn shown(&self) -> Option<&str> {
        self.text
            .as_deref()
            .map(str::trim)
            .filter(|t| !t.is_empty())
    }

    fn failed(engine: &str, e: &anyhow::Error, started: Instant) -> Transcript {
        Transcript {
            error: Some(one_line(&format!("{e:#}"))),
            engine: engine.into(),
            ms: started.elapsed().as_millis() as u64,
            ..Default::default()
        }
    }
}

fn one_line(s: &str) -> String {
    let s = s.split_whitespace().collect::<Vec<_>>().join(" ");
    match s.char_indices().nth(300) {
        Some((i, _)) => format!("{}…", &s[..i]),
        None => s,
    }
}

/// The prompt text of a voice message with `flags` and `caption`: the
/// marker and the transcript (or the failure), then the caption. `None` when
/// it has no transcript (transcription off or not run).
pub fn prompt_text(flags: &Value, caption: &str) -> Option<String> {
    let t: Transcript = serde_json::from_value(flags.get("transcript")?.clone()).ok()?;
    let mut s = match (t.shown(), &t.text, &t.error) {
        (Some(text), _, _) => format!("{MARK} {text}"),
        (None, Some(_), _) => format!("{FAILED}: no speech recognized]"),
        (None, None, Some(e)) => format!("{FAILED}: {e}]"),
        (None, None, None) => return None,
    };
    if !caption.trim().is_empty() {
        s.push_str(&format!(" (caption: {})", caption.trim()));
    }
    Some(s)
}

/// The server's reply to a voice message while it waits for the transcript
/// (`telegram.rs`); edited into [`ack_text`] once it is stored.
pub const ACK: &str = "Transcribing…";

/// The text the voice ack is edited to, from the voice message's `flags`:
/// the transcript, or a short failure line. `None` while it has none.
pub fn ack_text(flags: &Value) -> Option<String> {
    let t: Transcript = serde_json::from_value(flags.get("transcript")?.clone()).ok()?;
    Some(match (t.shown(), &t.text, &t.error) {
        (Some(text), _, _) => {
            // Telegram's text limit is 4096 UTF-16 units; audio is at most
            // 300 s, so this only guards a runaway engine.
            match text.char_indices().nth(3500) {
                Some((i, _)) => format!("Transcript: {}…", &text[..i]),
                None => format!("Transcript: {text}"),
            }
        }
        (None, Some(_), _) => "Transcription failed: no speech recognized".into(),
        (None, None, Some(e)) => format!("Transcription failed: {}", one_line(e)),
        (None, None, None) => return None,
    })
}

/// The ack's text when the bot's run started without a transcript
/// (storing it failed).
pub const NOT_TRANSCRIBED: &str = "Not transcribed.";

/// A speech-to-text engine: 16 kHz mono samples in, text and language out.
pub trait Engine {
    /// The engine and model, recorded on each transcript.
    fn name(&self) -> String;
    fn transcribe(&self, pcm: &[f32]) -> Result<Heard>;
}

/// What an engine heard.
#[derive(Debug, Clone, Default, PartialEq)]
pub struct Heard {
    pub text: String,
    pub lang: Option<String>,
    /// Peak resident memory of the engine, MB, when it ran in a child.
    pub peak_rss_mb: Option<u64>,
}

/// The action: decodes `audio` (Ogg/Opus) to 16 kHz mono, bounds it and
/// runs `engine`. Every failure is a transcript with `error`.
pub fn transcribe(engine: &dyn Engine, audio: &[u8]) -> Transcript {
    transcribe_within(engine, audio, MAX_AUDIO_SECS)
}

/// [`transcribe`] with audio longer than `max_secs` refused.
pub fn transcribe_within(engine: &dyn Engine, audio: &[u8], max_secs: f64) -> Transcript {
    let started = Instant::now();
    let name = engine.name();
    let pcm = match decode_opus(audio, max_secs) {
        Ok(p) => p,
        Err(e) => return Transcript::failed(&name, &e, started),
    };
    let secs = pcm.len() as f64 / f64::from(RATE);
    if secs > max_secs {
        let e = anyhow::anyhow!("too long ({secs:.0}s or more; the limit is {max_secs:.0}s)");
        return Transcript {
            audio_secs: Some(secs),
            ..Transcript::failed(&name, &e, started)
        };
    }
    match engine.transcribe(&pcm) {
        Ok(h) => Transcript {
            text: Some(h.text.trim().to_string()),
            lang: h.lang,
            engine: name,
            audio_secs: Some(secs),
            ms: started.elapsed().as_millis() as u64,
            peak_rss_mb: h.peak_rss_mb,
            ..Default::default()
        },
        Err(e) => Transcript {
            audio_secs: Some(secs),
            ..Transcript::failed(&name, &e, started)
        },
    }
}

/// Decodes an Opus voice file to 16 kHz mono f32, stopping a little past
/// `max_secs`: Ogg/Opus (a Telegram voice note, `audio/ogg;codecs=opus`)
/// or WebM/Opus (what a browser's or Electron's `MediaRecorder` records,
/// `audio/webm;codecs=opus`), told apart by their first bytes.
pub fn decode_opus(bytes: &[u8], max_secs: f64) -> Result<Vec<f32>> {
    if bytes.starts_with(&EBML_MAGIC) {
        decode_webm_opus(bytes, max_secs)
    } else {
        decode_ogg_opus(bytes, max_secs)
    }
}

/// The first bytes of a Matroska/WebM file (the EBML header's id).
const EBML_MAGIC: [u8; 4] = [0x1A, 0x45, 0xDF, 0xA3];

/// A WebM element id or size (an EBML variable-length integer) at `at`:
/// its value (the marker bit kept for an id, dropped for a size, `None` for
/// an unknown size) and its length.
fn vint(b: &[u8], at: usize, id: bool) -> Result<(Option<u64>, usize)> {
    let first = *b.get(at).context("webm: truncated")?;
    let len = first.leading_zeros() as usize + 1;
    if len > 8 || at + len > b.len() {
        bail!("webm: bad element header");
    }
    let mut v = u64::from(first);
    if !id {
        v &= (1u64 << (8 - len)) - 1;
    }
    let mut all_ones = v == (1u64 << (8 - len)) - 1;
    for &x in &b[at + 1..at + len] {
        v = (v << 8) | u64::from(x);
        all_ones &= x == 0xFF;
    }
    Ok(((id || !all_ones).then_some(v), len))
}

/// Decodes a WebM/Opus file (one audio track: `A_OPUS`, frames in
/// `SimpleBlock`s or `Block`s without lacing) to 16 kHz mono f32, stopping
/// a little past `max_secs`. Containers are read flat, so the unknown
/// sizes a live recorder writes (segment, clusters) need no seeking.
pub fn decode_webm_opus(bytes: &[u8], max_secs: f64) -> Result<Vec<f32>> {
    use opus_pure::{OpusDecoder, MAX_PACKET_SAMPLES};
    // Segment, Tracks, TrackEntry, Cluster, BlockGroup: walked into.
    const CONTAINERS: [u64; 5] = [0x1853_8067, 0x1654_AE6B, 0xAE, 0x1F43_B675, 0xA0];
    const CODEC_ID: u64 = 0x86;
    const CODEC_PRIVATE: u64 = 0x63A2;
    const TRACK_NUMBER: u64 = 0xD7;
    const SIMPLE_BLOCK: u64 = 0xA3;
    const BLOCK: u64 = 0xA1;
    if bytes.len() > MAX_AUDIO_BYTES {
        bail!(
            "the voice file is {} bytes; the limit is {MAX_AUDIO_BYTES}",
            bytes.len()
        );
    }
    let mut at = 0;
    let mut opus_track: Option<u64> = None;
    let mut track: Option<u64> = None;
    let mut head: Option<Vec<u8>> = None;
    let mut decoder: Option<(OpusDecoder, usize, usize)> = None;
    let mut block = vec![0.0f32; MAX_PACKET_SAMPLES * 2];
    let mut out = Vec::new();
    let limit = ((max_secs + 1.0) * f64::from(RATE)) as usize;
    while at < bytes.len() {
        let (id, n) = vint(bytes, at, true)?;
        let id = id.unwrap_or_default();
        let (size, m) = vint(bytes, at + n, false)?;
        let body = at + n + m;
        if CONTAINERS.contains(&id) {
            if id == 0xAE {
                track = None;
            }
            at = body;
            continue;
        }
        let size = size.context("webm: unknown size outside a container")? as usize;
        let end = body
            .checked_add(size)
            .filter(|e| *e <= bytes.len())
            .context("webm: truncated element")?;
        let data = &bytes[body..end];
        match id {
            TRACK_NUMBER => track = Some(data.iter().fold(0u64, |v, x| (v << 8) | u64::from(*x))),
            CODEC_ID if data == b"A_OPUS" => opus_track = track.or(Some(1)),
            CODEC_PRIVATE if data.starts_with(b"OpusHead") => head = Some(data.to_vec()),
            SIMPLE_BLOCK | BLOCK => {
                let (num, k) = vint(data, 0, false)?;
                if opus_track.is_some() && num != opus_track {
                    at = end;
                    continue;
                }
                let flags = *data.get(k + 2).context("webm: short block")?;
                if flags & 0x06 != 0 {
                    bail!("webm: laced blocks are not supported");
                }
                let packet = &data[k + 3..];
                if decoder.is_none() {
                    let h = head.as_deref().unwrap_or_default();
                    let channels = usize::from(*h.get(9).unwrap_or(&1)).clamp(1, 2);
                    // Pre-skip is in 48 kHz samples.
                    let pre_skip = h
                        .get(10..12)
                        .map_or(0, |p| usize::from(u16::from_le_bytes([p[0], p[1]])));
                    let skip = pre_skip * RATE as usize / 48_000;
                    let d = OpusDecoder::new(RATE as i32, channels)
                        .map_err(|e| anyhow::anyhow!("opus decoder: {e}"))?;
                    decoder = Some((d, channels, skip));
                }
                let (d, channels, skip) = decoder.as_mut().expect("decoder");
                let n = d
                    .decode(packet, MAX_PACKET_SAMPLES, &mut block)
                    .map_err(|e| anyhow::anyhow!("opus: {e}"))?;
                for f in block[..n * *channels].chunks_exact(*channels) {
                    if *skip > 0 {
                        *skip -= 1;
                        continue;
                    }
                    out.push((f.iter().sum::<f32>() / *channels as f32).clamp(-1.0, 1.0));
                }
                if out.len() > limit {
                    break;
                }
            }
            _ => {}
        }
        at = end;
    }
    if decoder.is_none() {
        bail!("not a WebM/Opus voice file: no Opus audio");
    }
    if out.is_empty() {
        bail!("the voice file has no audio");
    }
    Ok(out)
}

/// Decodes an Ogg/Opus file (a Telegram voice note) to 16 kHz mono f32,
/// stopping a little past `max_secs`.
pub fn decode_ogg_opus(bytes: &[u8], max_secs: f64) -> Result<Vec<f32>> {
    use opus_pure::{OggOpusReader, Trim, MAX_PACKET_SAMPLES};
    if bytes.len() > MAX_AUDIO_BYTES {
        bail!(
            "the voice file is {} bytes; the limit is {MAX_AUDIO_BYTES}",
            bytes.len()
        );
    }
    let mut reader = OggOpusReader::new(std::io::Cursor::new(bytes))
        .map_err(|e| anyhow::anyhow!("not an Ogg/Opus voice file: {e}"))?;
    let head = reader.head().clone();
    let channels = usize::from(head.channel_count.max(1));
    let rate = RATE as i32;
    let mut decoder = head
        .decoder(rate)
        .map_err(|e| anyhow::anyhow!("opus decoder: {e}"))?;
    let mut trim = Trim::new(&head, rate, channels).map_err(|e| anyhow::anyhow!("opus: {e}"))?;
    let mut block = vec![0.0f32; MAX_PACKET_SAMPLES * channels];
    let mut out = Vec::new();
    let limit = ((max_secs + 1.0) * f64::from(RATE)) as usize;
    for packet in reader.packets() {
        let packet = packet.map_err(|e| anyhow::anyhow!("ogg: {e}"))?;
        let n = decoder
            .decode(&packet.data, MAX_PACKET_SAMPLES, &mut block)
            .map_err(|e| anyhow::anyhow!("opus: {e}"))?;
        let kept = trim.keep(&packet, &block[..n * channels]);
        out.extend(
            kept.chunks_exact(channels)
                .map(|f| (f.iter().sum::<f32>() / channels as f32).clamp(-1.0, 1.0)),
        );
        // Past the limit the length is all that matters.
        if out.len() > limit {
            break;
        }
    }
    if out.is_empty() {
        bail!("the voice file has no audio");
    }
    Ok(out)
}

/// Writes 16-bit PCM mono WAV.
pub fn write_wav(path: &Path, pcm: &[f32], rate: u32) -> Result<()> {
    let data = (pcm.len() * 2) as u32;
    let mut b = Vec::with_capacity(44 + pcm.len() * 2);
    b.extend_from_slice(b"RIFF");
    b.extend_from_slice(&(36 + data).to_le_bytes());
    b.extend_from_slice(b"WAVEfmt ");
    b.extend_from_slice(&16u32.to_le_bytes());
    b.extend_from_slice(&1u16.to_le_bytes()); // PCM
    b.extend_from_slice(&1u16.to_le_bytes()); // mono
    b.extend_from_slice(&rate.to_le_bytes());
    b.extend_from_slice(&(rate * 2).to_le_bytes());
    b.extend_from_slice(&2u16.to_le_bytes());
    b.extend_from_slice(&16u16.to_le_bytes());
    b.extend_from_slice(b"data");
    b.extend_from_slice(&data.to_le_bytes());
    for s in pcm {
        b.extend_from_slice(&((s.clamp(-1.0, 1.0) * 32767.0) as i16).to_le_bytes());
    }
    std::fs::write(path, b).with_context(|| format!("write {}", path.display()))
}

/// How a pinned download is laid out once installed.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Layout {
    /// A tar.bz2 whose members `keep` (relative to the archive's top
    /// folder) are kept; `bin/*` members are made executable.
    TarBz2 { keep: &'static [&'static str] },
    /// One file, stored as `name` in the install folder.
    File { name: &'static str },
    /// Several files, each with its own URL and sha256 (the pin's `url` is
    /// their folder, its `bytes` their sum).
    Files(&'static [FilePin]),
}

/// One file of [`Layout::Files`]: its path in the install folder.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct FilePin {
    pub name: &'static str,
    pub url: &'static str,
    pub sha256: &'static str,
    pub bytes: u64,
}

/// A pinned download: where, its sha256 and size, how it is laid out, and
/// its install folder under the cache folder.
#[derive(Debug, Clone, Copy)]
pub struct Pin {
    pub url: &'static str,
    pub sha256: &'static str,
    /// Its size in bytes: the progress total, and the most read.
    pub bytes: u64,
    pub layout: Layout,
    /// The install folder, relative to the cache folder.
    pub dir: &'static str,
}

/// A speech engine: the program a model runs in.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "kebab-case")]
pub enum EngineKind {
    /// `sherpa-onnx-offline` (k2-fsa/sherpa-onnx releases), CPU.
    SherpaOnnx,
    /// `whisper-cli` (whisper.cpp, built by `.github/workflows/stt-engines.yml`),
    /// Metal on macOS arm64, CPU on Linux.
    WhisperCpp,
    /// `axe-apple-speech` (tools/apple-speech): Apple's on-device
    /// SpeechAnalyzer, macOS 26+ on Apple silicon.
    AppleSpeech,
    /// `axe-parakeet` (tools/parakeet): NVIDIA Parakeet on Core ML, macOS
    /// 14+ on Apple silicon. Not downloaded: it ships inside Axe Desktop,
    /// beside the app's `axe`, and Desktop runs it.
    Parakeet,
}

/// Each engine's pinned build per platform (`(os, arch)`).
pub const ENGINES: [(EngineKind, (&str, &str), Pin); 7] = [
    // sherpa-onnx v2.0.3 CPU builds: the offline recognizer and the ONNX
    // runtime it loads from `../lib`.
    (
        EngineKind::SherpaOnnx,
        ("linux", "x86_64"),
        Pin {
            url: "https://github.com/k2-fsa/sherpa-onnx/releases/download/v2.0.3/sherpa-onnx-v2.0.3-linux-x64-shared-no-tts.tar.bz2",
            sha256: "c16987540bc90cd10bab271023b2dcfb0864892b5af74cb1c9a9c7f1c4efe3af",
            bytes: 27_264_882,
            layout: Layout::TarBz2 { keep: &["bin/sherpa-onnx-offline", "lib/libonnxruntime.so"] },
            dir: "sherpa-onnx-v2.0.3",
        },
    ),
    (
        EngineKind::SherpaOnnx,
        ("linux", "aarch64"),
        Pin {
            url: "https://github.com/k2-fsa/sherpa-onnx/releases/download/v2.0.3/sherpa-onnx-v2.0.3-linux-aarch64-shared-cpu.tar.bz2",
            sha256: "c42748225180235bdd4ba10f8c4575b54beb8d5b26a5303bb3051026a0fe4e53",
            bytes: 29_516_176,
            layout: Layout::TarBz2 { keep: &["bin/sherpa-onnx-offline", "lib/libonnxruntime.so"] },
            dir: "sherpa-onnx-v2.0.3",
        },
    ),
    (
        EngineKind::SherpaOnnx,
        ("macos", "aarch64"),
        Pin {
            url: "https://github.com/k2-fsa/sherpa-onnx/releases/download/v2.0.3/sherpa-onnx-v2.0.3-osx-arm64-shared-no-tts.tar.bz2",
            sha256: "611aee84500fbc8a1295c05c15afeefa74380602ddc1a212e8a703cfe76981fd",
            bytes: 20_241_643,
            layout: Layout::TarBz2 { keep: &["bin/sherpa-onnx-offline", "lib/libonnxruntime.dylib"] },
            dir: "sherpa-onnx-v2.0.3",
        },
    ),
    // whisper.cpp v1.9.6 `whisper-cli`, release stt-engines-1.
    (
        EngineKind::WhisperCpp,
        ("linux", "x86_64"),
        Pin {
            url: "https://github.com/popodidi/axe/releases/download/stt-engines-1/whisper-cli-v1.9.6-linux-x86_64.tar.bz2",
            sha256: WHISPER_LINUX_X86_64_SHA256,
            bytes: WHISPER_LINUX_X86_64_BYTES,
            layout: Layout::TarBz2 { keep: &["bin/whisper-cli"] },
            dir: "engines/whisper-cli-v1.9.6",
        },
    ),
    (
        EngineKind::WhisperCpp,
        ("linux", "aarch64"),
        Pin {
            url: "https://github.com/popodidi/axe/releases/download/stt-engines-1/whisper-cli-v1.9.6-linux-aarch64.tar.bz2",
            sha256: WHISPER_LINUX_AARCH64_SHA256,
            bytes: WHISPER_LINUX_AARCH64_BYTES,
            layout: Layout::TarBz2 { keep: &["bin/whisper-cli"] },
            dir: "engines/whisper-cli-v1.9.6",
        },
    ),
    (
        EngineKind::WhisperCpp,
        ("macos", "aarch64"),
        Pin {
            url: "https://github.com/popodidi/axe/releases/download/stt-engines-1/whisper-cli-v1.9.6-macos-aarch64.tar.bz2",
            sha256: WHISPER_MACOS_AARCH64_SHA256,
            bytes: WHISPER_MACOS_AARCH64_BYTES,
            layout: Layout::TarBz2 { keep: &["bin/whisper-cli"] },
            dir: "engines/whisper-cli-v1.9.6",
        },
    ),
    (
        EngineKind::AppleSpeech,
        ("macos", "aarch64"),
        Pin {
            url: "https://github.com/popodidi/axe/releases/download/stt-engines-1/axe-apple-speech-stt-engines-1-macos-aarch64.tar.bz2",
            sha256: APPLE_SPEECH_SHA256,
            bytes: APPLE_SPEECH_BYTES,
            layout: Layout::TarBz2 { keep: &["bin/axe-apple-speech"] },
            dir: "engines/apple-speech-1",
        },
    ),
];

// The stt-engines-1 assets (its SHA256SUMS).
const WHISPER_LINUX_X86_64_SHA256: &str =
    "8cdfa2fe762b79c54732d195f6dfb9962b66d9a01edc002d1748abcc8b69a4ed";
const WHISPER_LINUX_X86_64_BYTES: u64 = 1_762_405;
const WHISPER_LINUX_AARCH64_SHA256: &str =
    "2ed2792c41d937d1496a387a8b72dddd7c1816c2e597b7bf89e1cccc85917b01";
const WHISPER_LINUX_AARCH64_BYTES: u64 = 1_623_062;
const WHISPER_MACOS_AARCH64_SHA256: &str =
    "da9ce2b96df71ccbd175177d659911f562ba628f9e1ae236160788cb757d4c8d";
const WHISPER_MACOS_AARCH64_BYTES: u64 = 1_620_809;
const APPLE_SPEECH_SHA256: &str =
    "ba1c174aa41a01b0ab36a5f990827bf86c092607f9373f8d151f4b04c5ca319d";
const APPLE_SPEECH_BYTES: u64 = 19_249;

impl EngineKind {
    /// The engine's binary, relative to its install folder.
    pub fn binary(self) -> &'static str {
        match self {
            EngineKind::SherpaOnnx => "bin/sherpa-onnx-offline",
            EngineKind::WhisperCpp => "bin/whisper-cli",
            EngineKind::AppleSpeech => "bin/axe-apple-speech",
            EngineKind::Parakeet => "axe-parakeet",
        }
    }

    /// Its pinned build for `os`/`arch`, if there is one.
    pub fn pin_for(self, os: &str, arch: &str) -> Option<Pin> {
        ENGINES
            .iter()
            .find(|(k, (o, a), _)| *k == self && *o == os && *a == arch)
            .map(|(_, _, p)| *p)
    }
}

/// A speech-to-text model a node or Axe Desktop may pick (store doc
/// harvis/docs/decisions/axe-stt-model-choice.md §1).
#[derive(Debug, Clone, Copy)]
pub struct ModelSpec {
    /// What `axe stt use`, `nodes.stt_model` and the pickers name it by.
    pub id: &'static str,
    pub label: &'static str,
    /// The pickers' one-line tradeoff.
    pub blurb: &'static str,
    /// Recorded on each transcript (`Transcript::engine`).
    pub engine_name: &'static str,
    pub engine: EngineKind,
    /// The weights; `None` when the OS holds them (apple-speech).
    pub weights: Option<Pin>,
    /// The languages it takes besides `auto`.
    pub languages: &'static [&'static str],
    /// How long one run may take before it is killed.
    pub timeout_secs: u64,
}

/// The built-in model of a node or Mac that picked none.
pub const DEFAULT_MODEL: &str = "sensevoice-small";

/// NVIDIA Parakeet TDT 0.6B v2, English only: voice input's default in Axe
/// Desktop where it runs ([`voice_default`]).
pub const PARAKEET: &str = "parakeet-tdt-0.6b-v2";

macro_rules! parakeet_url {
    () => {
        "https://huggingface.co/FluidInference/parakeet-tdt-0.6b-v2-coreml/resolve/ee09c569f73759e6d44c9bd16766f477b2b36d39/"
    };
}
macro_rules! parakeet_file {
    ($name:literal, $sha256:literal, $bytes:literal) => {
        FilePin {
            name: $name,
            url: concat!(parakeet_url!(), $name),
            sha256: $sha256,
            bytes: $bytes,
        }
    };
}

/// The files FluidAudio loads for it (`AsrModels.loadLocal`).
const PARAKEET_FILES: [FilePin; 21] = [
    parakeet_file!(
        "Decoder.mlmodelc/analytics/coremldata.bin",
        "46de1a6fe2e49d19a2125bc91acf020df7f2aea84ba821532aade8427a440b05",
        243
    ),
    parakeet_file!(
        "Decoder.mlmodelc/coremldata.bin",
        "d200ca07694a347f6d02a3886a062ae839831e094e443222f2e48a14945966a8",
        554
    ),
    parakeet_file!(
        "Decoder.mlmodelc/metadata.json",
        "90a279b822496316458febc0ce761ab05954fadd9d66aa97bea077a35fc8f2b2",
        3_427
    ),
    parakeet_file!(
        "Decoder.mlmodelc/model.mil",
        "7b95a5a6b672c652000348a67b6d4d92bb8e176b978c6666fe73c28a4d7ec579",
        13_106
    ),
    parakeet_file!(
        "Decoder.mlmodelc/weights/weight.bin",
        "27d26890221d82322c1092fd99d7b40578e435d5cf4b83c887c42603caf97aba",
        14_429_952
    ),
    parakeet_file!(
        "Encoder.mlmodelc/analytics/coremldata.bin",
        "42e638870d73f26b332918a3496ce36793fbb413a81cbd3d16ba01328637a105",
        243
    ),
    parakeet_file!(
        "Encoder.mlmodelc/coremldata.bin",
        "4def7aa848599ad0e17a8b9a982edcdbf33cf92e1f4b798de32e2ca0bc74b030",
        485
    ),
    parakeet_file!(
        "Encoder.mlmodelc/metadata.json",
        "58222fbc48c13c49d9715567803cd50cb9c23e4360462e0f8ffcea59a2c73c63",
        2_926
    ),
    parakeet_file!(
        "Encoder.mlmodelc/model.mil",
        "ed7b19156ca29fa7dfd6891deb9fda4b0e8893f68597c985d135736546a43808",
        959_769
    ),
    parakeet_file!(
        "Encoder.mlmodelc/weights/weight.bin",
        "4adc7ad44f9d05e1bffeb2b06d3bb02861a5c7602dff63a6b494aed3bf8a6c3e",
        445_187_200
    ),
    parakeet_file!(
        "JointDecision.mlmodelc/analytics/coremldata.bin",
        "f1183ba213bb94a918c8d2cad19ab045320618f97f6ca662245b3936d7b090f7",
        243
    ),
    parakeet_file!(
        "JointDecision.mlmodelc/coremldata.bin",
        "e2c6752f1c8cf2d3f6f26ec93195c9bfa759ad59edf9f806696a138154f96f11",
        534
    ),
    parakeet_file!(
        "JointDecision.mlmodelc/metadata.json",
        "ba8d309417b9acd4a175fdb15687de6a941db2f5b06666a60e7cf3cc8e2d3c3c",
        2_936
    ),
    parakeet_file!(
        "JointDecision.mlmodelc/model.mil",
        "93bf82042235127cb81ab537dcae47a1c2e7e242ce4ffdaf772981b45eedc4f0",
        9_722
    ),
    parakeet_file!(
        "JointDecision.mlmodelc/weights/weight.bin",
        "ca22a65903a05e64137677da608077578a8606090a598abf4875fa6199aaa19d",
        3_453_388
    ),
    parakeet_file!(
        "Preprocessor.mlmodelc/analytics/coremldata.bin",
        "03ab3c1327a054c54c07a40325db967ec574f2c91dcc8192bfa44aa561bcf2d8",
        243
    ),
    parakeet_file!(
        "Preprocessor.mlmodelc/coremldata.bin",
        "d88ea1fc349459c9e100d6a96688c5b29a1f0d865f544be103001724b986b6d6",
        494
    ),
    parakeet_file!(
        "Preprocessor.mlmodelc/metadata.json",
        "fb16c581ff5e1b962e7cb2181ed892cd32f9f84c12b6e80ff3e089f28e35bcbb",
        2_974
    ),
    parakeet_file!(
        "Preprocessor.mlmodelc/model.mil",
        "3e06d16fd061294c8a75be68c43a3b1ed1f593d4a9c35249e9cdbccadc59721e",
        27_166
    ),
    parakeet_file!(
        "Preprocessor.mlmodelc/weights/weight.bin",
        "a5f7df6c7f47147ae9486fe18cc7792f9a44d093ec3c6a11e91ef2dc363c48dc",
        298_880
    ),
    parakeet_file!(
        "parakeet_vocab.json",
        "57019fe3c745772ca83a1b048a4bb951cd51329504ea33d4d83316b96e279a97",
        18_762
    ),
];

/// Every model axe knows; a platform supports a subset ([`supported`]).
pub const MODELS: [ModelSpec; 5] = [
    ModelSpec {
        id: "sensevoice-small",
        label: "SenseVoice-Small",
        blurb: "Fast on any CPU; good Chinese, fair English terms",
        engine_name: "sensevoice-small-int8-2024-07-17",
        engine: EngineKind::SherpaOnnx,
        // SenseVoice-Small int8 (2024-07-17), the model task 2000 picked.
        weights: Some(Pin {
            url: "https://github.com/k2-fsa/sherpa-onnx/releases/download/asr-models/sherpa-onnx-sense-voice-zh-en-ja-ko-yue-int8-2024-07-17.tar.bz2",
            sha256: "7d1efa2138a65b0b488df37f8b89e3d91a60676e416f515b952358d83dfd347e",
            bytes: 163_002_883,
            layout: Layout::TarBz2 { keep: &["model.int8.onnx", "tokens.txt"] },
            dir: "sense-voice-int8-2024-07-17",
        }),
        languages: &LANGUAGES,
        timeout_secs: 120,
    },
    ModelSpec {
        id: "whisper-small",
        label: "Whisper Small",
        blurb: "Balanced; 99 languages, fast with Metal",
        engine_name: "whisper-small-q5_1",
        engine: EngineKind::WhisperCpp,
        weights: Some(Pin {
            url: "https://huggingface.co/ggerganov/whisper.cpp/resolve/5359861c739e955e79d9a303bcbc70fb988958b1/ggml-small-q5_1.bin",
            sha256: "ae85e4a935d7a567bd102fe55afc16bb595bdb618e11b2fc7591bc08120411bb",
            bytes: 190_085_487,
            layout: Layout::File { name: "ggml-small-q5_1.bin" },
            dir: "models/whisper-small-q5_1",
        }),
        languages: &["zh", "en", "ja", "ko"],
        timeout_secs: 300,
    },
    ModelSpec {
        id: "whisper-large-v3-turbo",
        label: "Whisper Large-v3-Turbo",
        blurb: "Most accurate English terms; slow on CPU, needs ~2 GB RAM",
        engine_name: "whisper-large-v3-turbo-q5_0",
        engine: EngineKind::WhisperCpp,
        weights: Some(Pin {
            url: "https://huggingface.co/ggerganov/whisper.cpp/resolve/5359861c739e955e79d9a303bcbc70fb988958b1/ggml-large-v3-turbo-q5_0.bin",
            sha256: "394221709cd5ad1f40c46e6031ca61bce88931e6e088c188294c6d5a55ffa7e2",
            bytes: 574_041_195,
            layout: Layout::File { name: "ggml-large-v3-turbo-q5_0.bin" },
            dir: "models/whisper-large-v3-turbo-q5_0",
        }),
        languages: &LANGUAGES,
        timeout_secs: 600,
    },
    ModelSpec {
        id: "apple-speech",
        label: "Apple On-Device Speech",
        blurb: "macOS 26+ Neural Engine; the OS holds the model",
        engine_name: "apple-speech",
        engine: EngineKind::AppleSpeech,
        weights: None,
        languages: &LANGUAGES,
        timeout_secs: 120,
    },
    ModelSpec {
        id: PARAKEET,
        label: "Parakeet v2",
        blurb: "Accurate and fast for English; English only",
        engine_name: PARAKEET,
        engine: EngineKind::Parakeet,
        weights: Some(Pin {
            url: parakeet_url!(),
            sha256: "",
            bytes: 464_413_247,
            layout: Layout::Files(&PARAKEET_FILES),
            dir: "models/parakeet-tdt-0.6b-v2-coreml",
        }),
        languages: &["en"],
        timeout_secs: 120,
    },
];

/// Model `id` of [`MODELS`].
pub fn model(id: &str) -> Option<&'static ModelSpec> {
    MODELS.iter().find(|m| m.id == id)
}

/// The machine a model runs on: what decides which models it supports.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Platform {
    pub os: String,
    pub arch: String,
    /// The macOS major version (`26` on Tahoe), on macOS.
    pub macos: Option<u32>,
}

impl Platform {
    /// This machine.
    pub fn current() -> Platform {
        Platform {
            os: std::env::consts::OS.into(),
            arch: std::env::consts::ARCH.into(),
            macos: macos_major(),
        }
    }
}

/// The running macOS's major version (`kern.osproductversion`).
#[cfg(target_os = "macos")]
fn macos_major() -> Option<u32> {
    let mut buf = [0u8; 32];
    let mut len = buf.len();
    let name = c"kern.osproductversion";
    // SAFETY: name is NUL-terminated; buf and len describe a valid buffer.
    let r = unsafe {
        libc::sysctlbyname(
            name.as_ptr(),
            buf.as_mut_ptr().cast(),
            &mut len,
            std::ptr::null_mut(),
            0,
        )
    };
    if r != 0 {
        return None;
    }
    let s = std::str::from_utf8(&buf[..len])
        .ok()?
        .trim_end_matches('\0');
    s.split('.').next()?.parse().ok()
}

#[cfg(not(target_os = "macos"))]
fn macos_major() -> Option<u32> {
    None
}

/// The models `p` supports: those whose engine has a build for it;
/// apple-speech only on macOS 26 or later.
pub fn supported(p: &Platform) -> Vec<&'static ModelSpec> {
    MODELS
        .iter()
        .filter(|m| m.engine.pin_for(&p.os, &p.arch).is_some())
        .filter(|m| m.engine != EngineKind::AppleSpeech || p.macos.is_some_and(|v| v >= 26))
        .collect()
}

/// The models this machine can use itself (`axe stt … --local`): the ones
/// `p` supports, and Parakeet on macOS 14 or later when its helper is
/// beside the running `axe`, as in Axe Desktop.
pub fn supported_here(p: &Platform, bin_dir: Option<&Path>) -> Vec<&'static ModelSpec> {
    let mut models = supported(p);
    let helper = bin_dir.is_some_and(|d| d.join(EngineKind::Parakeet.binary()).is_file());
    if helper && p.os == "macos" && p.arch == "aarch64" && p.macos.is_some_and(|v| v >= 14) {
        models.extend(model(PARAKEET));
    }
    models
}

/// The folder of the running `axe`, links resolved (the app's `axe` is
/// linked into PATH).
pub fn bin_dir() -> Option<PathBuf> {
    let exe = std::env::current_exe().ok()?.canonicalize().ok()?;
    exe.parent().map(Path::to_path_buf)
}

/// Axe Desktop's voice input model when the user picked none: Parakeet
/// where it is among `models` ([`supported_here`]), else [`DEFAULT_MODEL`],
/// which stays the default of nodes and `axe transcribe`.
pub fn voice_default(models: &[&'static ModelSpec]) -> &'static str {
    match models.iter().any(|m| m.id == PARAKEET) {
        true => PARAKEET,
        false => DEFAULT_MODEL,
    }
}

/// Where model `m` runs on `p`: `metal`, `ane` or `cpu`.
pub fn accelerator(m: &ModelSpec, p: &Platform) -> &'static str {
    match (m.engine, p.os.as_str(), p.arch.as_str()) {
        (EngineKind::AppleSpeech | EngineKind::Parakeet, _, _) => "ane",
        (EngineKind::WhisperCpp, "macos", "aarch64") => "metal",
        _ => "cpu",
    }
}

/// What installing model `m` on `p` downloads: its engine, then its
/// weights. Empty when `p` has no engine for it.
pub fn pins(m: &ModelSpec, p: &Platform) -> Vec<Pin> {
    if m.engine == EngineKind::Parakeet {
        return m.weights.into_iter().collect();
    }
    let Some(engine) = m.engine.pin_for(&p.os, &p.arch) else {
        return Vec::new();
    };
    std::iter::once(engine).chain(m.weights).collect()
}

/// Bytes a full install of `m` on `p` downloads.
pub fn download_bytes(m: &ModelSpec, p: &Platform) -> u64 {
    pins(m, p).iter().map(|p| p.bytes).sum()
}

/// Model `m` is installed under `cache` on `p`: every pin's folder is
/// there (a present folder is a complete, verified install, [`install`]).
pub fn installed(cache: &Path, m: &ModelSpec, p: &Platform) -> bool {
    let pins = pins(m, p);
    !pins.is_empty() && pins.iter().all(|pin| cache.join(pin.dir).is_dir())
}

/// The default cache folder: `~/.cache/axe/stt`. Its layout: the
/// SenseVoice engine and weights at the top (where axe put them before
/// models could be picked, so those installs still count), other engines
/// under `engines/`, other weights under `models/`, one lock per item under
/// `.locks/`.
pub fn default_dir() -> Option<PathBuf> {
    dirs::cache_dir().map(|d| d.join("axe").join("stt"))
}

/// Unpacks `archive` (`pin`'s tar.bz2) into `dest`, keeping its members
/// and dropping the archive's top folder. Fails when a member is missing.
pub fn unpack(archive: &Path, pin: &Pin, dest: &Path) -> Result<()> {
    let keep = match pin.layout {
        Layout::TarBz2 { keep } => keep,
        Layout::File { name } => {
            std::fs::create_dir_all(dest)?;
            std::fs::copy(archive, dest.join(name))
                .with_context(|| format!("install {}", dest.join(name).display()))?;
            return Ok(());
        }
        Layout::Files(_) => bail!("{} is not one download", pin.url),
    };
    let f = std::fs::File::open(archive).with_context(|| format!("open {}", archive.display()))?;
    let mut tar = tar::Archive::new(bzip2::read::BzDecoder::new(std::io::BufReader::new(f)));
    let mut found = vec![false; keep.len()];
    for entry in tar.entries()? {
        let mut entry = entry?;
        let path = entry.path()?.into_owned();
        // `<top>/<member>`: compare the member part.
        let rel: PathBuf = path.components().skip(1).collect();
        let Some(i) = keep.iter().position(|k| Path::new(k) == rel) else {
            continue;
        };
        let to = dest.join(&rel);
        std::fs::create_dir_all(to.parent().expect("member has a parent"))?;
        let mut out =
            std::fs::File::create(&to).with_context(|| format!("create {}", to.display()))?;
        std::io::copy(&mut entry, &mut out)?;
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let mode = if rel.starts_with("bin") { 0o755 } else { 0o644 };
            std::fs::set_permissions(&to, std::fs::Permissions::from_mode(mode))?;
        }
        found[i] = true;
    }
    if let Some(i) = found.iter().position(|f| !f) {
        bail!("{} has no {}", pin.url, keep[i]);
    }
    Ok(())
}

/// What a download reports to and is stopped by.
#[derive(Clone, Copy)]
pub struct Watch<'a> {
    /// Set to stop: the download fails with "cancelled", leaving nothing.
    pub cancel: &'a AtomicBool,
    /// Bytes of the current pin read so far.
    pub progress: &'a dyn Fn(u64),
}

/// The error of a stopped install or run.
pub const CANCELLED: &str = "cancelled";

/// Streams `pin` into `to`, failing unless it is `pin.bytes` long with
/// sha256 `pin.sha256`, or as soon as `watch.cancel` is set.
pub fn download(pin: &Pin, to: &Path, watch: Watch) -> Result<()> {
    let url = pin.url;
    let resp = crate::proxy::agent_builder(url)
        .timeout_connect(Duration::from_secs(30))
        .timeout_read(Duration::from_secs(60))
        .build()
        .get(url)
        .call()
        .with_context(|| format!("download {url}"))?;
    let limit = pin.bytes;
    let mut reader = resp.into_reader().take(limit + 1);
    let mut out = std::fs::File::create(to).with_context(|| format!("create {}", to.display()))?;
    let mut hash = Sha256::new();
    let mut buf = vec![0u8; 1 << 16];
    let mut total = 0u64;
    loop {
        if watch.cancel.load(Ordering::SeqCst) {
            bail!(CANCELLED);
        }
        let n = reader
            .read(&mut buf)
            .with_context(|| format!("download {url}"))?;
        if n == 0 {
            break;
        }
        total += n as u64;
        if total > limit {
            bail!("{url} is larger than {limit} bytes");
        }
        hash.update(&buf[..n]);
        out.write_all(&buf[..n])?;
        (watch.progress)(total);
    }
    out.sync_all()?;
    verify(url, &hex(&hash.finalize()), pin.sha256)
}

fn verify(what: &str, got: &str, want: &str) -> Result<()> {
    if got != want {
        bail!("{what}: sha256 {got} does not match the pinned {want}");
    }
    Ok(())
}

fn hex(b: &[u8]) -> String {
    b.iter().map(|x| format!("{x:02x}")).collect()
}

/// A fetch of a pin into a file: [`download`], or a stand-in in tests.
pub type Fetch<'a> = &'a dyn Fn(&Pin, &Path, Watch) -> Result<()>;

/// Installs `pin` under `cache` once: download, verify, unpack into a
/// temporary folder, then rename it into place, so a present folder is a
/// complete, verified install. Holds `pin`'s own lock ([`lock_item`])
/// throughout, so two installs of one item never race, while installs of
/// other items go on. A failed or cancelled install leaves nothing.
pub fn install(cache: &Path, pin: &Pin, fetch: Fetch, watch: Watch) -> Result<PathBuf> {
    let dir = cache.join(pin.dir);
    if dir.is_dir() {
        return Ok(dir);
    }
    let _lock = lock_item(cache, pin.dir, watch.cancel)?;
    // Another process installed it while this one waited for the lock.
    if dir.is_dir() {
        return Ok(dir);
    }
    let parent = dir.parent().expect("an install folder has a parent");
    std::fs::create_dir_all(parent).with_context(|| format!("create {}", parent.display()))?;
    let (tmp, archive) = scratch(cache, pin);
    let _ = std::fs::remove_dir_all(&tmp);
    let r = (|| {
        if let Layout::Files(files) = pin.layout {
            fetch_files(pin, files, &tmp, fetch, watch)?;
        } else {
            fetch(pin, &archive, watch)?;
            if watch.cancel.load(Ordering::SeqCst) {
                bail!(CANCELLED);
            }
            std::fs::create_dir_all(&tmp)?;
            unpack(&archive, pin, &tmp)?;
        }
        std::fs::rename(&tmp, &dir).with_context(|| format!("install {}", dir.display()))
    })();
    let _ = std::fs::remove_file(&archive);
    if r.is_err() {
        let _ = std::fs::remove_dir_all(&tmp);
    }
    r.map(|()| dir)
}

/// Fetches each of `pin`'s `files` straight into `dest`.
fn fetch_files(
    pin: &Pin,
    files: &'static [FilePin],
    dest: &Path,
    fetch: Fetch,
    watch: Watch,
) -> Result<()> {
    let mut done = 0;
    for f in files {
        if watch.cancel.load(Ordering::SeqCst) {
            bail!(CANCELLED);
        }
        let to = dest.join(f.name);
        std::fs::create_dir_all(to.parent().expect("a file has a folder"))?;
        let one = Pin {
            url: f.url,
            sha256: f.sha256,
            bytes: f.bytes,
            layout: Layout::File { name: f.name },
            dir: pin.dir,
        };
        let base = done;
        let progress = |n: u64| (watch.progress)(base + n);
        fetch(
            &one,
            &to,
            Watch {
                cancel: watch.cancel,
                progress: &progress,
            },
        )?;
        done += f.bytes;
    }
    Ok(())
}

/// `pin`'s temporary folder and archive while it installs.
fn scratch(cache: &Path, pin: &Pin) -> (PathBuf, PathBuf) {
    let key = pin.dir.replace('/', "-");
    (
        cache.join(format!(".{key}.partial")),
        cache.join(format!(".{key}.archive")),
    )
}

/// Takes the lock of install item `item` (`.locks/<item>.lock` under
/// `cache`), waiting while another process holds it, until `cancel`.
pub fn lock_item(cache: &Path, item: &str, cancel: &AtomicBool) -> Result<std::fs::File> {
    let locks = cache.join(".locks");
    std::fs::create_dir_all(&locks).with_context(|| format!("create {}", locks.display()))?;
    let path = locks.join(format!("{}.lock", item.replace('/', "-")));
    let f = std::fs::File::create(&path).with_context(|| format!("create {}", path.display()))?;
    loop {
        match fs2::FileExt::try_lock_exclusive(&f) {
            Ok(()) => return Ok(f),
            Err(e)
                if e.kind() == std::io::ErrorKind::WouldBlock
                    || e.raw_os_error() == Some(libc::EWOULDBLOCK) => {}
            Err(e) => return Err(e).with_context(|| format!("lock {}", path.display())),
        }
        if cancel.load(Ordering::SeqCst) {
            bail!(CANCELLED);
        }
        std::thread::sleep(Duration::from_millis(200));
    }
}

/// Installs model `m` for `p` under `cache` (its engine, then its weights),
/// reporting `(bytes read, bytes to read)` across both. Installed parts
/// are skipped; `watch.cancel` stops it, leaving no partial files.
pub fn install_model(
    cache: &Path,
    m: &ModelSpec,
    p: &Platform,
    fetch: Fetch,
    cancel: &AtomicBool,
    progress: &dyn Fn(u64, u64),
) -> Result<()> {
    let pins = pins(m, p);
    if pins.is_empty() {
        bail!("model {} has no engine for {}/{}", m.id, p.os, p.arch);
    }
    let todo: Vec<Pin> = pins
        .into_iter()
        .filter(|pin| !cache.join(pin.dir).is_dir())
        .collect();
    let total: u64 = todo.iter().map(|p| p.bytes).sum();
    let mut done = 0u64;
    progress(0, total);
    for pin in &todo {
        let base = done;
        let each = |n: u64| progress(base + n.min(pin.bytes), total);
        install(
            cache,
            pin,
            fetch,
            Watch {
                cancel,
                progress: &each,
            },
        )?;
        done += pin.bytes;
        progress(done, total);
    }
    Ok(())
}

/// Removes model `m`'s weights from `cache`, and its engine when no other
/// installed model on `p` uses it. Refused while either is being installed
/// (its lock is held). Returns the folders removed.
pub fn remove_model(cache: &Path, m: &ModelSpec, p: &Platform) -> Result<Vec<PathBuf>> {
    let mut removed = Vec::new();
    let mut take = |dir: &str| -> Result<()> {
        let path = cache.join(dir);
        if !path.exists() {
            return Ok(());
        }
        let locks = cache.join(".locks");
        std::fs::create_dir_all(&locks)?;
        let lock = std::fs::File::create(locks.join(format!("{}.lock", dir.replace('/', "-"))))?;
        // A child forked (not yet exec'd) while an install held the lock
        // shares it for a moment: retry briefly before calling it busy.
        let free = (0..10).any(|i| {
            if i > 0 {
                std::thread::sleep(Duration::from_millis(50));
            }
            fs2::FileExt::try_lock_exclusive(&lock).is_ok()
        });
        if !free {
            bail!("{dir} is being installed; cancel it first");
        }
        std::fs::remove_dir_all(&path).with_context(|| format!("remove {}", path.display()))?;
        removed.push(path);
        Ok(())
    };
    if let Some(w) = m.weights {
        take(w.dir)?;
    }
    if let Some(engine) = m.engine.pin_for(&p.os, &p.arch) {
        let shared = supported(p)
            .into_iter()
            .any(|o| o.id != m.id && o.engine == m.engine && installed(cache, o, p));
        if !shared {
            take(engine.dir)?;
        }
    }
    Ok(removed)
}

/// A model run locally: its engine binary on 16 kHz WAV, in a child
/// process, so the model is loaded for one message and its memory is gone
/// when the process exits. It never downloads: a model not installed is a
/// failure naming `axe stt install`.
pub struct Local {
    pub spec: &'static ModelSpec,
    pub cache: PathBuf,
    pub platform: Platform,
    pub threads: usize,
    pub timeout: Duration,
    /// The spoken language, one of the model's `languages`; `None` detects
    /// it.
    pub language: Option<String>,
    /// Set to stop a run: its engine child is killed.
    pub cancel: Option<std::sync::Arc<AtomicBool>>,
}

/// The languages SenseVoice-Small takes (`--sense-voice-language`); without
/// one it detects the language itself.
pub const LANGUAGES: [&str; 5] = ["zh", "en", "ja", "ko", "yue"];

impl Local {
    pub fn new(spec: &'static ModelSpec, cache: PathBuf) -> Local {
        let threads = std::thread::available_parallelism().map_or(2, |n| n.get().clamp(1, 4));
        Local {
            spec,
            cache,
            platform: Platform::current(),
            threads,
            timeout: Duration::from_secs(spec.timeout_secs),
            language: None,
            cancel: None,
        }
    }

    /// The engine binary and the weights folder, or why the model cannot
    /// run.
    pub fn paths(&self) -> Result<(PathBuf, Option<PathBuf>)> {
        let p = &self.platform;
        let engine = self.spec.engine.pin_for(&p.os, &p.arch).with_context(|| {
            format!(
                "model {} has no engine for {}/{}",
                self.spec.id, p.os, p.arch
            )
        })?;
        if !installed(&self.cache, self.spec, p) {
            bail!(
                "speech model {} is not installed (axe stt install {})",
                self.spec.id,
                self.spec.id
            );
        }
        let bin = self.cache.join(engine.dir).join(self.spec.engine.binary());
        Ok((bin, self.spec.weights.map(|w| self.cache.join(w.dir))))
    }

    /// The engine's arguments for `wav` (output into `out`, whisper.cpp).
    fn args(&self, weights: Option<&Path>, wav: &Path, out: &Path) -> Vec<String> {
        let lang = self.language.as_deref();
        match self.spec.engine {
            EngineKind::SherpaOnnx => {
                let w = weights.unwrap_or(Path::new(""));
                let mut a = vec![
                    format!(
                        "--sense-voice-model={}",
                        w.join("model.int8.onnx").display()
                    ),
                    format!("--tokens={}", w.join("tokens.txt").display()),
                    "--sense-voice-use-itn=1".into(),
                    format!("--num-threads={}", self.threads),
                ];
                a.extend(lang.map(|l| format!("--sense-voice-language={l}")));
                a.push(wav.display().to_string());
                a
            }
            EngineKind::WhisperCpp => {
                let file = match self.spec.weights.map(|w| w.layout) {
                    Some(Layout::File { name }) => name,
                    _ => "",
                };
                let w = weights.unwrap_or(Path::new("")).join(file);
                // `-mc 0`: no text context carried between windows
                // (condition_on_previous_text=False), which stops Whisper's
                // repetition loops on long or quiet clips.
                vec![
                    "-m".into(),
                    w.display().to_string(),
                    "-f".into(),
                    wav.display().to_string(),
                    "-t".into(),
                    self.threads.to_string(),
                    "-l".into(),
                    lang.unwrap_or("auto").into(),
                    "-mc".into(),
                    "0".into(),
                    "-np".into(),
                    "-oj".into(),
                    "-of".into(),
                    out.display().to_string(),
                ]
            }
            EngineKind::AppleSpeech => vec![
                wav.display().to_string(),
                "--language".into(),
                lang.unwrap_or("auto").into(),
            ],
            // Desktop's own (`paths` has no engine for it here).
            EngineKind::Parakeet => Vec::new(),
        }
    }
}

impl Engine for Local {
    fn name(&self) -> String {
        self.spec.engine_name.into()
    }

    fn transcribe(&self, pcm: &[f32]) -> Result<Heard> {
        let (bin, weights) = self.paths()?;
        let base = self.cache.join(format!(".voice-{}", uuid::Uuid::new_v4()));
        let wav = base.with_extension("wav");
        write_wav(&wav, pcm, RATE)?;
        let args = self.args(weights.as_deref(), &wav, &base);
        let json = base.with_extension("json");
        let r = run_engine(&bin, &args, self.timeout, self.cancel.as_deref()).and_then(
            |(stdout, peak)| {
                let (text, lang) = match self.spec.engine {
                    EngineKind::WhisperCpp => {
                        let out = std::fs::read_to_string(&json)
                            .context("the speech engine wrote no result")?;
                        parse_whisper(&out)?
                    }
                    _ => parse_result(&stdout)?,
                };
                Ok(Heard {
                    text,
                    lang,
                    peak_rss_mb: peak,
                })
            },
        );
        let _ = std::fs::remove_file(&wav);
        let _ = std::fs::remove_file(&json);
        r
    }
}

/// The text and language of `whisper-cli -oj`'s JSON file.
pub fn parse_whisper(out: &str) -> Result<(String, Option<String>)> {
    let v: Value = serde_json::from_str(out).context("the speech engine's result")?;
    let segments = v["transcription"]
        .as_array()
        .context("the speech engine's result has no transcription")?;
    let text: String = segments
        .iter()
        .filter_map(|s| s["text"].as_str())
        .collect::<String>()
        .trim()
        .to_string();
    let lang = v["result"]["language"]
        .as_str()
        .filter(|l| !l.is_empty())
        .map(String::from);
    Ok((text, lang))
}

/// Runs engine `bin` with `args`, killing it past `timeout` or once
/// `cancel` is set; returns its stdout and peak memory (MB).
fn run_engine(
    bin: &Path,
    args: &[String],
    timeout: Duration,
    cancel: Option<&AtomicBool>,
) -> Result<(String, Option<u64>)> {
    let lib = bin
        .parent()
        .and_then(Path::parent)
        .map(|p| p.join("lib"))
        .unwrap_or_default();
    // An engine just installed can still be open for writing in a child
    // forked meanwhile (ETXTBSY).
    let mut child = crate::harness_cli::spawn(
        Command::new(bin)
            .args(args)
            .env("LD_LIBRARY_PATH", &lib)
            .env("DYLD_LIBRARY_PATH", &lib)
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped()),
        Program::Speech,
    )
    .with_context(|| format!("start {}", bin.display()))?;
    // Drain both pipes so a chatty engine cannot block on a full pipe.
    let mut stdout = child.stdout.take().expect("piped");
    let mut stderr = child.stderr.take().expect("piped");
    let out = std::thread::spawn(move || {
        let mut s = String::new();
        let _ = stdout.read_to_string(&mut s);
        s
    });
    let err = std::thread::spawn(move || {
        let mut s = String::new();
        let _ = stderr.read_to_string(&mut s);
        s
    });
    let deadline = Instant::now() + timeout;
    let (code, peak) = loop {
        if let Some(done) = reap(&mut child, false)? {
            break done;
        }
        if cancel.is_some_and(|c| c.load(Ordering::SeqCst)) {
            let _ = child.kill();
            let _ = reap(&mut child, true);
            bail!(CANCELLED);
        }
        if Instant::now() >= deadline {
            let _ = child.kill();
            let _ = reap(&mut child, true);
            bail!("the speech engine took longer than {}s", timeout.as_secs());
        }
        std::thread::sleep(Duration::from_millis(50));
    };
    let out = out.join().unwrap_or_default();
    let err = err.join().unwrap_or_default();
    if code != Some(0) {
        let tail: Vec<&str> = err
            .lines()
            .rev()
            .filter(|l| !l.trim().is_empty())
            .take(3)
            .collect();
        bail!(
            "the speech engine exited with {}: {}",
            code.map_or("a signal".to_string(), |c| format!("code {c}")),
            tail.into_iter().rev().collect::<Vec<_>>().join(" | ")
        );
    }
    Ok((out, peak))
}

/// Waits for (or, unless `block`, polls) `child` with `wait4`, which also
/// reports the child's own peak memory: (exit code, peak MB). `None` while
/// it runs.
fn reap(child: &mut Child, block: bool) -> Result<Option<(Option<i32>, Option<u64>)>> {
    let pid = child.id() as libc::pid_t;
    let mut status = 0;
    // SAFETY: rusage is plain data, written by the call.
    let mut usage: libc::rusage = unsafe { std::mem::zeroed() };
    let flags = if block { 0 } else { libc::WNOHANG };
    // SAFETY: pid is our own unreaped child; the pointers are valid.
    let r = unsafe { libc::wait4(pid, &mut status, flags, &mut usage) };
    if r == 0 {
        return Ok(None);
    }
    if r < 0 {
        bail!(
            "wait for the speech engine: {}",
            std::io::Error::last_os_error()
        );
    }
    child.reaped(Some(std::os::unix::process::ExitStatusExt::from_raw(
        status,
    )));
    let code = libc::WIFEXITED(status).then(|| libc::WEXITSTATUS(status));
    // ru_maxrss is KiB on Linux, bytes on macOS.
    let maxrss = usage.ru_maxrss as u64;
    let mb = if cfg!(target_os = "macos") {
        maxrss >> 20
    } else {
        maxrss >> 10
    };
    Ok(Some((code, Some(mb))))
}

/// The text and language of `sherpa-onnx-offline`'s JSON result line.
pub fn parse_result(stdout: &str) -> Result<(String, Option<String>)> {
    let line = stdout
        .lines()
        .rev()
        .find(|l| l.trim_start().starts_with('{'))
        .context("the speech engine printed no result")?;
    let v: Value = serde_json::from_str(line.trim()).context("the speech engine's result")?;
    let text = v["text"]
        .as_str()
        .context("the speech engine's result has no text")?
        .to_string();
    let lang = v["lang"]
        .as_str()
        .map(|l| {
            l.trim_start_matches("<|")
                .trim_end_matches("|>")
                .to_string()
        })
        .filter(|l| !l.is_empty() && l != "nospeech");
    Ok((text, lang))
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    pub(crate) struct Fixed(pub Result<(String, Option<String>), String>);
    impl Engine for Fixed {
        fn name(&self) -> String {
            "fixed".into()
        }
        fn transcribe(&self, pcm: &[f32]) -> Result<Heard> {
            assert!(!pcm.is_empty());
            self.0
                .clone()
                .map(|(text, lang)| Heard {
                    text,
                    lang,
                    peak_rss_mb: None,
                })
                .map_err(|e| anyhow::anyhow!(e))
        }
    }

    /// A `secs` long, 16 kHz mono Ogg/Opus voice note (a 440 Hz tone), made
    /// with the encoder of the same crate.
    pub(crate) fn tone_ogg(secs: f64) -> Vec<u8> {
        use opus_pure::{Application, OggOpusWriter, OpusEncoder, OpusHead, MAX_PACKET_BYTES};
        let rate = 16_000;
        let frame = 320;
        let mut enc = OpusEncoder::new(rate, 1, Application::Voip).unwrap();
        let head = OpusHead::for_encoder(&enc, rate as u32);
        let mut out = Vec::new();
        let mut w = OggOpusWriter::new(&mut out, head).unwrap();
        let mut packet = vec![0u8; MAX_PACKET_BYTES];
        let n = (secs * f64::from(rate)) as usize / frame;
        for i in 0..n {
            let block: Vec<f32> = (0..frame)
                .map(|j| {
                    let t = (i * frame + j) as f32 / rate as f32;
                    0.3 * (2.0 * std::f32::consts::PI * 440.0 * t).sin()
                })
                .collect();
            let len = enc.encode(&block, frame, &mut packet).unwrap();
            w.write_packet(&packet[..len]).unwrap();
        }
        w.finish().unwrap();
        out
    }

    /// An EBML element: `id` (its bytes as written) and `body`.
    fn el(id: &[u8], body: &[u8]) -> Vec<u8> {
        let mut v = id.to_vec();
        assert!(body.len() < (1 << 56));
        v.push(0x01);
        v.extend_from_slice(&(body.len() as u64).to_be_bytes()[1..]);
        v.extend_from_slice(body);
        v
    }

    /// The tone of [`tone_ogg`] remuxed into WebM the way a live
    /// `MediaRecorder` writes it: unknown-size segment and cluster, one
    /// Opus track, a `SimpleBlock` per packet.
    pub(crate) fn tone_webm(secs: f64) -> Vec<u8> {
        use opus_pure::OggOpusReader;
        let ogg = tone_ogg(secs);
        let mut r = OggOpusReader::new(std::io::Cursor::new(&ogg[..])).unwrap();
        let h = r.head().clone();
        let mut head = b"OpusHead".to_vec();
        head.push(1);
        head.push(h.channel_count);
        head.extend_from_slice(&h.pre_skip.to_le_bytes());
        head.extend_from_slice(&48_000u32.to_le_bytes());
        head.extend_from_slice(&[0, 0, 0]);
        let mut out = el(&EBML_MAGIC, &el(&[0x42, 0x82], b"webm"));
        // Segment and cluster of unknown size.
        out.extend_from_slice(&[
            0x18, 0x53, 0x80, 0x67, 0x01, 0xFF, 0xFF, 0xFF, 0xFF, 0xFF, 0xFF, 0xFF,
        ]);
        let mut entry = el(&[0xD7], &[1]);
        entry.extend(el(&[0x86], b"A_OPUS"));
        entry.extend(el(&[0x63, 0xA2], &head));
        out.extend(el(&[0x16, 0x54, 0xAE, 0x6B], &el(&[0xAE], &entry)));
        out.extend_from_slice(&[0x1F, 0x43, 0xB6, 0x75, 0xFF]);
        out.extend(el(&[0xE7], &[0]));
        // A Void element is skipped.
        out.extend(el(&[0xEC], &[0, 0, 0]));
        for p in r.packets() {
            let p = p.unwrap();
            let mut b = vec![0x81, 0, 0, 0x80];
            b.extend_from_slice(&p.data);
            out.extend(el(&[0xA3], &b));
        }
        out
    }

    #[test]
    fn webm_opus_decodes_like_the_same_ogg() {
        let ogg = decode_opus(&tone_ogg(1.5), MAX_AUDIO_SECS).unwrap();
        let webm = decode_opus(&tone_webm(1.5), MAX_AUDIO_SECS).unwrap();
        let secs = webm.len() as f64 / 16_000.0;
        assert!((secs - 1.5).abs() < 0.05, "{secs}");
        assert!((ogg.len() as i64 - webm.len() as i64).abs() < 400);
        let peak = webm.iter().fold(0f32, |m, s| m.max(s.abs()));
        assert!(peak > 0.1, "decoded silence: {peak}");
        let t = transcribe(&Fixed(Ok(("hi".into(), None))), &tone_webm(1.0));
        assert_eq!(t.text.as_deref(), Some("hi"));
        // A WebM without Opus is a failure, not a panic.
        let none = decode_opus(&el(&EBML_MAGIC, &[]), MAX_AUDIO_SECS).unwrap_err();
        assert!(none.to_string().contains("no Opus audio"), "{none}");
        let cut = tone_webm(1.0);
        assert!(decode_opus(&cut[..cut.len() / 3], MAX_AUDIO_SECS).is_err());
    }

    #[test]
    fn ogg_opus_decodes_to_16k_mono() {
        let pcm = decode_ogg_opus(&tone_ogg(1.5), MAX_AUDIO_SECS).unwrap();
        let secs = pcm.len() as f64 / 16_000.0;
        assert!((secs - 1.5).abs() < 0.05, "{secs}");
        let peak = pcm.iter().fold(0f32, |m, s| m.max(s.abs()));
        assert!(peak > 0.1, "decoded silence: {peak}");
    }

    #[test]
    fn the_action_returns_the_engines_text_or_a_failure() {
        let ok = transcribe(
            &Fixed(Ok((" hello ".into(), Some("en".into())))),
            &tone_ogg(1.0),
        );
        assert_eq!(ok.text.as_deref(), Some("hello"));
        assert_eq!(ok.lang.as_deref(), Some("en"));
        assert_eq!(ok.engine, "fixed");
        assert!(ok.error.is_none());
        assert!((ok.audio_secs.unwrap() - 1.0).abs() < 0.05);

        let failed = transcribe(&Fixed(Err("model gone".into())), &tone_ogg(1.0));
        assert_eq!(failed.text, None);
        assert_eq!(failed.error.as_deref(), Some("model gone"));

        // Not audio: a failure, not a panic or an error.
        let junk = transcribe(&Fixed(Ok(("x".into(), None))), b"not ogg");
        assert!(junk.error.unwrap().contains("not an Ogg/Opus"));
    }

    #[test]
    fn too_long_voice_is_refused_before_the_engine() {
        struct Never;
        impl Engine for Never {
            fn name(&self) -> String {
                "never".into()
            }
            fn transcribe(&self, _: &[f32]) -> Result<Heard> {
                panic!("must not run")
            }
        }
        let t = transcribe_within(&Never, &tone_ogg(3.0), 1.0);
        let e = t.error.unwrap();
        assert!(
            e.contains("too long") && e.contains("the limit is 1s"),
            "{e}"
        );
    }

    #[test]
    fn prompt_text_marks_transcripts_and_failures() {
        let ok = json!({"transcript": {"text": "明天开会", "engine": "e", "ms": 1}});
        assert_eq!(
            prompt_text(&ok, "").unwrap(),
            "[voice message, auto-transcribed, may contain errors] 明天开会"
        );
        assert_eq!(
            prompt_text(&ok, "fyi").unwrap(),
            "[voice message, auto-transcribed, may contain errors] 明天开会 (caption: fyi)"
        );
        let failed = json!({"transcript": {"error": "too long (301s or more; the limit is 300s)"}});
        assert_eq!(
            prompt_text(&failed, "").unwrap(),
            "[voice message, transcription failed: too long (301s or more; the limit is 300s)]"
        );
        let silent = json!({"transcript": {"text": " "}});
        assert_eq!(
            prompt_text(&silent, "").unwrap(),
            "[voice message, transcription failed: no speech recognized]"
        );
        assert_eq!(prompt_text(&json!({}), "x"), None);
        assert_eq!(ack_text(&ok).unwrap(), "Transcript: 明天开会");
        assert_eq!(
            ack_text(&failed).unwrap(),
            "Transcription failed: too long (301s or more; the limit is 300s)"
        );
        assert_eq!(
            ack_text(&silent).unwrap(),
            "Transcription failed: no speech recognized"
        );
        assert_eq!(ack_text(&json!({})), None);
        // A transcript stored while voice correction existed: the raw text
        // and the plain marker; `corrected` is ignored.
        let old = json!({"transcript": {"text": "ask clo", "corrected": "ask Claude",
            "correction": {"harness": "claude-code", "model": "m", "effort": "low"}}});
        assert_eq!(
            prompt_text(&old, "").unwrap(),
            "[voice message, auto-transcribed, may contain errors] ask clo"
        );
        assert_eq!(ack_text(&old).unwrap(), "Transcript: ask clo");
    }

    #[test]
    fn parses_the_engine_result_line() {
        let out = "{\"lang\": \"<|zh|>\", \"emotion\": \"<|NEUTRAL|>\", \"text\": \"报告。\", \"tokens\":[]}\n";
        assert_eq!(
            parse_result(out).unwrap(),
            ("报告。".to_string(), Some("zh".to_string()))
        );
        assert!(parse_result("no json\n").is_err());
    }

    #[test]
    fn wav_header_is_16bit_mono() {
        let dir = tempfile::tempdir().unwrap();
        let p = dir.path().join("a.wav");
        write_wav(&p, &[0.0, 0.5, -0.5, 1.5], 16_000).unwrap();
        let b = std::fs::read(&p).unwrap();
        assert_eq!(&b[..4], b"RIFF");
        assert_eq!(b.len(), 44 + 8);
        assert_eq!(u16::from_le_bytes([b[22], b[23]]), 1);
        assert_eq!(u32::from_le_bytes([b[24], b[25], b[26], b[27]]), 16_000);
        assert_eq!(i16::from_le_bytes([b[50], b[51]]), 32767, "clamped");
    }

    /// A tar.bz2 with `<top>/<name>` members.
    fn archive(dir: &Path, members: &[(&str, &[u8])]) -> PathBuf {
        let p = dir.join("a.tar.bz2");
        let f = std::fs::File::create(&p).unwrap();
        let mut t = tar::Builder::new(bzip2::write::BzEncoder::new(f, bzip2::Compression::fast()));
        for (name, data) in members {
            let mut h = tar::Header::new_gnu();
            h.set_size(data.len() as u64);
            h.set_mode(0o644);
            h.set_cksum();
            t.append_data(&mut h, format!("top/{name}"), *data).unwrap();
        }
        t.into_inner().unwrap().finish().unwrap();
        p
    }

    const PIN: Pin = Pin {
        url: "https://example.invalid/a.tar.bz2",
        sha256: "",
        bytes: 1 << 20,
        layout: Layout::TarBz2 {
            keep: &["bin/tool", "lib/x.so"],
        },
        dir: "engines/tool-1",
    };

    fn quiet<'a>(cancel: &'a AtomicBool) -> Watch<'a> {
        Watch {
            cancel,
            progress: &|_| {},
        }
    }

    #[test]
    fn install_keeps_only_pinned_members_and_is_atomic() {
        let dir = tempfile::tempdir().unwrap();
        let src = archive(
            dir.path(),
            &[
                ("bin/tool", b"#!"),
                ("bin/other", b"x"),
                ("lib/x.so", b"so"),
            ],
        );
        let cache = dir.path().join("cache");
        let copy = |_: &Pin, to: &Path, _: Watch| -> Result<()> {
            std::fs::copy(&src, to)?;
            Ok(())
        };
        let no = AtomicBool::new(false);
        let got = install(&cache, &PIN, &copy, quiet(&no)).unwrap();
        assert_eq!(got, cache.join("engines/tool-1"));
        assert!(got.join("bin/tool").is_file());
        assert!(got.join("lib/x.so").is_file());
        assert!(!got.join("bin/other").exists());
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let mode = std::fs::metadata(got.join("bin/tool"))
                .unwrap()
                .permissions()
                .mode();
            assert_eq!(mode & 0o777, 0o755);
        }
        // Installed: no second fetch.
        let never = |_: &Pin, _: &Path, _: Watch| -> Result<()> { panic!("fetched twice") };
        assert_eq!(install(&cache, &PIN, &never, quiet(&no)).unwrap(), got);
        // Only the install folder and the lock are left.
        let mut names: Vec<_> = std::fs::read_dir(&cache)
            .unwrap()
            .map(|e| e.unwrap().file_name().into_string().unwrap())
            .collect();
        names.sort();
        assert_eq!(names, vec![".locks", "engines"]);
    }

    #[test]
    fn a_failed_fetch_or_missing_member_installs_nothing() {
        let dir = tempfile::tempdir().unwrap();
        let cache = dir.path().join("cache");
        let no = AtomicBool::new(false);
        let bad = |p: &Pin, _: &Path, _: Watch| -> Result<()> { verify(p.url, "00", "ff") };
        let e = install(&cache, &PIN, &bad, quiet(&no)).unwrap_err();
        assert!(format!("{e:#}").contains("does not match the pinned"));
        assert!(!cache.join(PIN.dir).exists());

        let src = archive(dir.path(), &[("bin/tool", b"#!")]);
        let partial = |_: &Pin, to: &Path, _: Watch| -> Result<()> {
            std::fs::copy(&src, to)?;
            Ok(())
        };
        let e = install(&cache, &PIN, &partial, quiet(&no)).unwrap_err();
        assert!(format!("{e:#}").contains("has no lib/x.so"));
        assert!(!cache.join(PIN.dir).exists());
        let left: Vec<_> = std::fs::read_dir(&cache)
            .unwrap()
            .map(|e| e.unwrap().file_name().into_string().unwrap())
            .filter(|n| n != ".locks" && n != "engines")
            .collect();
        assert!(left.is_empty(), "leftovers: {left:?}");
    }

    #[test]
    fn a_cancelled_install_stops_and_leaves_nothing() {
        let dir = tempfile::tempdir().unwrap();
        let cache = dir.path().join("cache");
        let cancel = AtomicBool::new(false);
        // A fetch that writes some bytes, then sees the cancel.
        let slow = |_: &Pin, to: &Path, w: Watch| -> Result<()> {
            std::fs::write(to, b"part")?;
            (w.progress)(4);
            cancel.store(true, Ordering::SeqCst);
            if w.cancel.load(Ordering::SeqCst) {
                bail!(CANCELLED);
            }
            Ok(())
        };
        let e = install(&cache, &PIN, &slow, quiet(&cancel)).unwrap_err();
        assert_eq!(e.to_string(), CANCELLED);
        let left: Vec<_> = std::fs::read_dir(&cache)
            .unwrap()
            .map(|e| e.unwrap().file_name().into_string().unwrap())
            .filter(|n| n.starts_with(".engines"))
            .collect();
        assert!(left.is_empty(), "partial files left: {left:?}");
    }

    #[test]
    fn one_item_installs_once_while_its_lock_is_held() {
        let dir = tempfile::tempdir().unwrap();
        let cache = dir.path().join("cache");
        let no = AtomicBool::new(false);
        // Another process holds the item's lock: this install waits, and a
        // cancel ends the wait.
        let held = lock_item(&cache, PIN.dir, &no).unwrap();
        let cancel = std::sync::Arc::new(AtomicBool::new(false));
        let c = std::sync::Arc::clone(&cancel);
        let cache2 = cache.clone();
        let waiter = std::thread::spawn(move || {
            let never = |_: &Pin, _: &Path, _: Watch| -> Result<()> { panic!("raced") };
            install(&cache2, &PIN, &never, quiet(&c)).map(|_| ())
        });
        std::thread::sleep(Duration::from_millis(300));
        // An install of another item is not held up.
        let other = Pin {
            dir: "engines/other-1",
            layout: Layout::File { name: "f" },
            ..PIN
        };
        let src = dir.path().join("f");
        std::fs::write(&src, b"x").unwrap();
        let copy = |_: &Pin, to: &Path, _: Watch| -> Result<()> {
            std::fs::copy(&src, to)?;
            Ok(())
        };
        install(&cache, &other, &copy, quiet(&no)).unwrap();
        assert!(cache.join("engines/other-1/f").is_file());
        cancel.store(true, Ordering::SeqCst);
        let e = waiter.join().unwrap().unwrap_err();
        assert_eq!(e.to_string(), CANCELLED);
        drop(held);
        // The holder finished it: a later install finds it and fetches nothing.
        std::fs::create_dir_all(cache.join(PIN.dir)).unwrap();
        let never = |_: &Pin, _: &Path, _: Watch| -> Result<()> { panic!("fetched") };
        install(&cache, &PIN, &never, quiet(&no)).unwrap();
    }

    fn linux() -> Platform {
        Platform {
            os: "linux".into(),
            arch: "x86_64".into(),
            macos: None,
        }
    }

    fn mac(v: u32) -> Platform {
        Platform {
            os: "macos".into(),
            arch: "aarch64".into(),
            macos: Some(v),
        }
    }

    #[test]
    fn apple_speech_needs_macos_26_and_an_unknown_system_supports_nothing() {
        let apple = |p: &Platform| supported(p).iter().any(|m| m.id == "apple-speech");
        assert!(apple(&mac(26)));
        assert!(!apple(&mac(25)) && !apple(&linux()));
        // An older Mac still has the models for every system.
        assert!(supported(&mac(15)).iter().any(|m| m.id == DEFAULT_MODEL));
        let none = Platform {
            os: "windows".into(),
            ..linux()
        };
        assert!(supported(&none).is_empty());
    }

    #[test]
    fn models_install_engine_then_weights_and_remove_keeps_a_shared_engine() {
        let dir = tempfile::tempdir().unwrap();
        let cache = dir.path().join("cache");
        let p = linux();
        let small = model("whisper-small").unwrap();
        let turbo = model("whisper-large-v3-turbo").unwrap();
        // A stand-in fetch: an archive with the engine binary, or a file.
        let bin = archive(dir.path(), &[("bin/whisper-cli", b"#!")]);
        let fetched = std::sync::Mutex::new(Vec::new());
        let fetch = |pin: &Pin, to: &Path, w: Watch| -> Result<()> {
            fetched.lock().unwrap().push(pin.dir);
            (w.progress)(pin.bytes / 2);
            match pin.layout {
                Layout::TarBz2 { .. } => std::fs::copy(&bin, to).map(|_| ())?,
                _ => std::fs::write(to, b"weights")?,
            }
            Ok(())
        };
        let seen = std::sync::Mutex::new(Vec::new());
        let no = AtomicBool::new(false);
        assert!(!installed(&cache, small, &p));
        install_model(&cache, small, &p, &fetch, &no, &|d, t| {
            seen.lock().unwrap().push((d, t))
        })
        .unwrap();
        assert!(installed(&cache, small, &p));
        let total = download_bytes(small, &p);
        let seen = seen.into_inner().unwrap();
        assert_eq!(seen.first(), Some(&(0, total)));
        assert_eq!(seen.last(), Some(&(total, total)));
        assert!(seen.windows(2).all(|w| w[0].0 <= w[1].0), "{seen:?}");
        // The second whisper model fetches its weights only.
        fetched.lock().unwrap().clear();
        install_model(&cache, turbo, &p, &fetch, &no, &|_, _| {}).unwrap();
        assert_eq!(*fetched.lock().unwrap(), vec![turbo.weights.unwrap().dir]);
        // Removing one keeps the engine the other uses; removing the last
        // takes it too.
        remove_model(&cache, small, &p).unwrap();
        assert!(!installed(&cache, small, &p) && installed(&cache, turbo, &p));
        let removed = remove_model(&cache, turbo, &p).unwrap();
        assert_eq!(removed.len(), 2, "{removed:?}");
        assert!(!cache.join("engines/whisper-cli-v1.9.6").exists());
        // A model whose lock is held (installing) is not removed.
        install_model(&cache, small, &p, &fetch, &no, &|_, _| {}).unwrap();
        let _held = lock_item(&cache, small.weights.unwrap().dir, &no).unwrap();
        let e = remove_model(&cache, small, &p).unwrap_err();
        assert!(e.to_string().contains("being installed"), "{e}");
    }

    #[test]
    fn parakeet_is_desktops_default_where_its_helper_runs_and_never_a_nodes() {
        let app = tempfile::tempdir().unwrap();
        std::fs::write(app.path().join("axe-parakeet"), b"").unwrap();
        let bare = tempfile::tempdir().unwrap();
        let here = |p: &Platform, dir: &Path| {
            let m = supported_here(p, Some(dir));
            (m.iter().any(|m| m.id == PARAKEET), voice_default(&m))
        };
        for v in [14, 15, 26] {
            assert_eq!(here(&mac(v), app.path()), (true, PARAKEET), "{v}");
        }
        let intel = Platform {
            arch: "x86_64".into(),
            ..mac(15)
        };
        let no = (false, "sensevoice-small");
        assert_eq!(here(&mac(13), app.path()), no);
        assert_eq!(here(&intel, app.path()), no);
        assert_eq!(here(&linux(), app.path()), no);
        // `axe` installed by itself has no helper.
        assert_eq!(here(&mac(26), bare.path()), no);
        assert_eq!(supported_here(&mac(26), None).len(), 4);
        // Nodes and Telegram.
        assert_eq!(DEFAULT_MODEL, "sensevoice-small");
        assert!(supported(&mac(26)).iter().all(|m| m.id != PARAKEET));
    }

    #[test]
    fn a_model_of_several_files_installs_all_of_them_or_nothing() {
        let dir = tempfile::tempdir().unwrap();
        let cache = dir.path().join("cache");
        let (m, p) = (model(PARAKEET).unwrap(), mac(15));
        let w = m.weights.unwrap();
        let left = || {
            let all = std::fs::read_dir(&cache).unwrap();
            all.map(|e| e.unwrap().file_name().into_string().unwrap())
                .filter(|n| n.contains("parakeet"))
                .count()
        };
        let no = AtomicBool::new(false);
        // The big file's checksum is wrong: nothing stays.
        let bad = |f: &Pin, to: &Path, _: Watch| -> Result<()> {
            std::fs::write(to, b"x")?;
            let got = if f.bytes > 1 << 28 { "00" } else { f.sha256 };
            verify(f.url, got, f.sha256)
        };
        let e = install_model(&cache, m, &p, &bad, &no, &|_, _| {}).unwrap_err();
        assert!(
            format!("{e:#}").contains("does not match the pinned"),
            "{e:#}"
        );
        assert!(!installed(&cache, m, &p) && left() == 0);
        // Cancelled between two files: nothing stays.
        let stop = AtomicBool::new(false);
        let cancelling = |_: &Pin, to: &Path, w: Watch| -> Result<()> {
            w.cancel.store(true, Ordering::SeqCst);
            Ok(std::fs::write(to, b"x")?)
        };
        let e = install_model(&cache, m, &p, &cancelling, &stop, &|_, _| {}).unwrap_err();
        assert_eq!(e.to_string(), CANCELLED);
        assert!(!installed(&cache, m, &p) && left() == 0);
        // Whole: each file at its path, progress over all of them.
        let ok = |f: &Pin, to: &Path, w: Watch| -> Result<()> {
            (w.progress)(f.bytes);
            Ok(std::fs::write(to, b"x")?)
        };
        let seen = std::sync::Mutex::new(Vec::new());
        install_model(&cache, m, &p, &ok, &no, &|d, t| {
            seen.lock().unwrap().push((d, t))
        })
        .unwrap();
        let seen = seen.into_inner().unwrap();
        assert!(seen.windows(2).all(|w| w[0].0 <= w[1].0), "{seen:?}");
        assert_eq!(seen.last(), Some(&(w.bytes, w.bytes)));
        let to = cache.join(w.dir);
        assert!(to.join("Encoder.mlmodelc/weights/weight.bin").is_file());
        assert!(to.join("parakeet_vocab.json").is_file());
        assert_eq!(remove_model(&cache, m, &p).unwrap(), [to]);
    }

    #[test]
    fn an_earlier_sensevoice_install_counts() {
        let dir = tempfile::tempdir().unwrap();
        let sv = model(DEFAULT_MODEL).unwrap();
        // Where axe put them before models could be picked.
        std::fs::create_dir_all(dir.path().join("sherpa-onnx-v2.0.3")).unwrap();
        std::fs::create_dir_all(dir.path().join("sense-voice-int8-2024-07-17")).unwrap();
        assert!(installed(dir.path(), sv, &linux()));
    }

    /// A stand-in engine binary that records its arguments and prints
    /// `out`; installed for model `m` under `cache`.
    #[cfg(unix)]
    fn stub_engine(cache: &Path, m: &ModelSpec, script: &str) -> PathBuf {
        let p = Platform::current();
        let engine = m.engine.pin_for(&p.os, &p.arch).unwrap();
        let bin = cache.join(engine.dir).join(m.engine.binary());
        std::fs::create_dir_all(bin.parent().unwrap()).unwrap();
        if let Some(w) = m.weights {
            std::fs::create_dir_all(cache.join(w.dir)).unwrap();
        }
        let args = cache.join("args");
        crate::harness_cli::write_script(
            &bin,
            &format!(
                "#!/bin/sh\nprintf '%s\\n' \"$@\" > '{}'\n{script}\n",
                args.display()
            ),
        );
        args
    }

    #[cfg(unix)]
    #[test]
    fn a_chosen_language_reaches_the_engine_and_auto_passes_none() {
        if Platform::current().os != "linux" && Platform::current().os != "macos" {
            return;
        }
        let dir = tempfile::tempdir().unwrap();
        let sv = model(DEFAULT_MODEL).unwrap();
        let args = stub_engine(
            dir.path(),
            sv,
            "echo '{\"lang\": \"<|en|>\", \"text\": \"hello\"}'",
        );
        let mut e = Local::new(sv, dir.path().to_path_buf());
        e.language = Some("yue".into());
        let h = e.transcribe(&[0.0; 160]).unwrap();
        assert_eq!((h.text.as_str(), h.lang.as_deref()), ("hello", Some("en")));
        let a = std::fs::read_to_string(&args).unwrap();
        assert!(a.lines().any(|l| l == "--sense-voice-language=yue"), "{a}");
        e.language = None;
        e.transcribe(&[0.0; 160]).unwrap();
        let a = std::fs::read_to_string(&args).unwrap();
        assert!(!a.contains("--sense-voice-language"), "{a}");
        assert!(LANGUAGES.contains(&"yue") && LANGUAGES.contains(&"en"));
    }

    /// An engine still open for writing in a child forked while it was
    /// installed is run once that child has let go of it.
    #[cfg(unix)]
    #[test]
    fn an_engine_that_is_briefly_busy_still_runs() {
        let dir = tempfile::tempdir().unwrap();
        let bin = dir.path().join("bin/engine");
        crate::harness_cli::write_script(&bin, "#!/bin/sh\necho heard\n");
        let writer = std::fs::OpenOptions::new().append(true).open(&bin).unwrap();
        let run = std::thread::spawn(move || run_engine(&bin, &[], Duration::from_secs(10), None));
        std::thread::sleep(Duration::from_millis(100));
        drop(writer);
        assert_eq!(run.join().unwrap().unwrap().0, "heard\n");
    }

    #[cfg(unix)]
    #[test]
    fn whisper_runs_without_context_and_reads_its_json() {
        if Platform::current().os != "linux" && Platform::current().os != "macos" {
            return;
        }
        let dir = tempfile::tempdir().unwrap();
        let w = model("whisper-small").unwrap();
        // whisper-cli writes `<-of>.json`.
        let args = stub_engine(
            dir.path(),
            w,
            r#"while [ "$1" != "-of" ]; do shift; done
printf '{"result":{"language":"en"},"transcription":[{"text":" Ask not"},{"text":" what."}]}' > "$2.json""#,
        );
        let mut e = Local::new(w, dir.path().to_path_buf());
        e.language = Some("en".into());
        let h = e.transcribe(&[0.0; 160]).unwrap();
        assert_eq!(
            (h.text.as_str(), h.lang.as_deref()),
            ("Ask not what.", Some("en"))
        );
        let a: Vec<String> = std::fs::read_to_string(&args)
            .unwrap()
            .lines()
            .map(String::from)
            .collect();
        let after = |f: &str| a[a.iter().position(|x| x == f).unwrap() + 1].clone();
        assert_eq!(after("-mc"), "0");
        assert_eq!(after("-l"), "en");
        assert!(after("-m").ends_with("models/whisper-small-q5_1/ggml-small-q5_1.bin"));
        // Nothing left behind in the cache.
        let left: Vec<_> = std::fs::read_dir(dir.path())
            .unwrap()
            .map(|e| e.unwrap().file_name().into_string().unwrap())
            .filter(|n| n.starts_with(".voice-"))
            .collect();
        assert!(left.is_empty(), "{left:?}");
    }

    #[cfg(unix)]
    #[test]
    fn a_model_not_installed_never_downloads_and_cancel_kills_the_engine() {
        if Platform::current().os != "linux" && Platform::current().os != "macos" {
            return;
        }
        let dir = tempfile::tempdir().unwrap();
        let sv = model(DEFAULT_MODEL).unwrap();
        let e = Local::new(sv, dir.path().to_path_buf());
        let err = e.transcribe(&[0.0; 160]).unwrap_err().to_string();
        assert!(
            err.contains("not installed (axe stt install sensevoice-small)"),
            "{err}"
        );
        // A long-running engine: a cancel kills it at once.
        let pid = dir.path().join("pid");
        stub_engine(
            dir.path(),
            sv,
            &format!("echo $$ > '{}'\nsleep 30", pid.display()),
        );
        let cancel = std::sync::Arc::new(AtomicBool::new(false));
        let mut e = Local::new(sv, dir.path().to_path_buf());
        e.cancel = Some(std::sync::Arc::clone(&cancel));
        let started = Instant::now();
        let t = std::thread::spawn(move || e.transcribe(&[0.0; 160]).map(|_| ()));
        while !pid.exists() {
            std::thread::sleep(Duration::from_millis(20));
        }
        cancel.store(true, Ordering::SeqCst);
        let err = t.join().unwrap().unwrap_err();
        assert_eq!(err.to_string(), CANCELLED);
        assert!(started.elapsed() < Duration::from_secs(10));
        let child: i32 = std::fs::read_to_string(&pid)
            .unwrap()
            .trim()
            .parse()
            .unwrap();
        // SAFETY: signal 0 only checks the pid.
        assert_ne!(unsafe { libc::kill(child, 0) }, 0, "the engine still runs");
    }

    #[test]
    fn parses_whisper_results() {
        let out =
            r#"{"result":{"language":"zh"},"transcription":[{"text":" 明天"},{"text":"开会"}]}"#;
        assert_eq!(
            parse_whisper(out).unwrap(),
            ("明天开会".to_string(), Some("zh".to_string()))
        );
        assert!(parse_whisper("{}").is_err());
    }

    #[test]
    fn every_pin_is_complete() {
        for (k, _, p) in ENGINES {
            match p.layout {
                Layout::TarBz2 { keep } => assert!(keep.contains(&k.binary())),
                _ => panic!("an engine is an archive"),
            }
            assert_eq!(p.sha256.len(), 64, "{}", p.url);
            assert!(p.bytes > 0, "{}", p.url);
        }
        for m in MODELS {
            if let Some(w) = m.weights {
                assert!(w.bytes > 0);
                let Layout::Files(files) = w.layout else {
                    assert_eq!(w.sha256.len(), 64, "{}", w.url);
                    continue;
                };
                assert_eq!(files.iter().map(|f| f.bytes).sum::<u64>(), w.bytes);
                for f in files {
                    assert_eq!(f.sha256.len(), 64, "{}", f.name);
                    assert_eq!(f.url, format!("{}{}", w.url, f.name));
                }
            }
            assert!(m.languages.iter().all(|l| LANGUAGES.contains(l)));
        }
    }
}
