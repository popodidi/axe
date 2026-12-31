//! Voice input on any channel, keyed on the bot wake: a Telegram voice note
//! (`bot_messages.kind = 'voice'`) and an `axe_chat` message with a voice note
//! attached (`chat_messages`, [`is_voice_note`]) take one path. The node fetches a
//! wake's audio (`GET /api/bots/<bot>/wakes/<wake>/voice`, [`audio`]),
//! transcribes it (`transcribe.rs`) and stores the result on the source row
//! with [`set_transcript`]; the prompt line (`transcribe::prompt_text`) and
//! the channel's display (the Telegram ack, `transcribe::ack_text`) show it.
use anyhow::{bail, Context, Result};
use rusqlite::{params, Connection, OptionalExtension};
use serde_json::Value;

use crate::bot::Message;
use crate::transcribe::Transcript;

/// Whether a chat attachment is a voice note: Opus in WebM or Ogg, by its
/// type or by a name a recorder gives (`isVoice` in packages/api-types). Any
/// other audio file is a plain attachment. [`chat_audio_sql`] is the same
/// rule in SQL.
pub fn is_voice_note(a: &Value) -> bool {
    let lower = |k: &str| a[k].as_str().unwrap_or("").to_ascii_lowercase();
    let mime = lower("mime");
    (mime.starts_with("audio/webm") || mime.starts_with("audio/ogg"))
        && (mime.contains("opus") || lower("name").starts_with("voice"))
}

/// The voice note of a chat message: its blob and mime.
pub fn audio_attachment(attachments: &Value) -> Option<(String, String)> {
    let a = attachments.as_array()?.iter().find(|a| is_voice_note(a))?;
    Some((a["sha256"].as_str()?.into(), a["mime"].as_str()?.into()))
}

/// Whether a wake's message is a voice input: a Telegram voice note, or an
/// `axe_chat` message with a voice note attached.
pub fn is_voice(m: &Message) -> bool {
    match m.chat {
        Some(_) => audio_attachment(&m.attachments).is_some(),
        None => m.kind == "voice",
    }
}

/// Whether a wake's message is a voice input still without a transcript.
pub fn needs_transcript(m: &Message) -> bool {
    is_voice(m) && m.flags.get("transcript").is_none_or(Value::is_null)
}

/// SQL: chat message `alias` (a `chat_messages` row) has a voice note
/// attached: [`is_voice_note`] (`LIKE` ignores ASCII case).
pub fn chat_audio_sql(alias: &str) -> String {
    format!(
        "EXISTS (SELECT 1 FROM json_each({alias}.attachments) a
          WHERE (a.value->>'$.mime' LIKE 'audio/webm%' OR a.value->>'$.mime' LIKE 'audio/ogg%')
            AND (a.value->>'$.mime' LIKE '%opus%' OR a.value->>'$.name' LIKE 'voice%'))"
    )
}

/// Where a wake's audio is.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Audio {
    /// A Telegram voice note: stored message `message` (`tg/file`).
    Telegram { message: i64 },
    /// An `axe_chat` attachment: a blob.
    Blob { sha256: String, mime: String },
}

/// The source row of wake `wake` of bot `bot_id`: its Telegram message or
/// its chat message.
fn source(conn: &Connection, bot_id: i64, wake: i64) -> Result<(Option<i64>, Option<i64>)> {
    conn.query_row(
        "SELECT message_ref, chat_message_ref FROM bot_wakes WHERE id=?1 AND bot_id=?2",
        params![wake, bot_id],
        |r| Ok((r.get(0)?, r.get(1)?)),
    )
    .optional()?
    .with_context(|| format!("no wake {wake} for this bot"))
}

/// The audio of bot `bot`'s wake `wake`, whatever its channel. Fails when
/// the wake is not a voice input.
pub fn audio(conn: &Connection, bot: &str, wake: i64) -> Result<Audio> {
    let b = crate::bot::get(conn, bot)?;
    match source(conn, b.id, wake)? {
        (Some(msg), _) => {
            let voice: bool = conn.query_row(
                "SELECT EXISTS(SELECT 1 FROM bot_messages WHERE id=?1 AND kind='voice'
                   AND direction='in')",
                [msg],
                |r| r.get(0),
            )?;
            if !voice {
                bail!("wake {wake} is not a voice input");
            }
            Ok(Audio::Telegram { message: msg })
        }
        (None, Some(cm)) => {
            let att: String = conn.query_row(
                "SELECT attachments FROM chat_messages WHERE id=?1",
                [cm],
                |r| r.get(0),
            )?;
            let att: Value = serde_json::from_str(&att).unwrap_or(Value::Null);
            let (sha256, mime) =
                audio_attachment(&att).with_context(|| format!("wake {wake} has no audio"))?;
            Ok(Audio::Blob { sha256, mime })
        }
        (None, None) => bail!("wake {wake} is not a voice input"),
    }
}

/// Stores transcript `t` of wake `wake` on its source row
/// (`flags.transcript`), whatever its channel: a wake of bot run `run`, or
/// one still queued for that run's context while `run` is live
/// (transcribed on arrival, so a hook can take it mid-run).
pub fn set_transcript(conn: &Connection, run: i64, wake: i64, t: &Transcript) -> Result<()> {
    let ours: Option<(Option<i64>, Option<i64>)> = conn
        .query_row(
            "SELECT w.message_ref, w.chat_message_ref FROM bot_wakes w
             WHERE w.id=?1 AND (w.run_id=?2 OR (w.run_id IS NULL AND w.context_id=(
               SELECT context_id FROM bot_runs WHERE id=?2 AND ended_at IS NULL)))",
            params![wake, run],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )
        .optional()?;
    let json = serde_json::to_string(t)?;
    let n = match ours {
        Some((Some(msg), _)) => conn.execute(
            "UPDATE bot_messages SET flags=json_set(flags,'$.transcript',json(?1))
             WHERE id=?2 AND kind='voice' AND direction='in'",
            params![json, msg],
        )?,
        Some((None, Some(cm))) => conn.execute(
            &format!(
                "UPDATE chat_messages SET flags=json_set(flags,'$.transcript',json(?1))
                 WHERE id=?2 AND {}",
                chat_audio_sql("chat_messages")
            ),
            params![json, cm],
        )?,
        _ => 0,
    };
    if n == 0 {
        bail!("wake {wake} is not a voice input of bot run {run}");
    }
    Ok(())
}

/// The chat message (`(chat, id)`) wake `wake` is about, if any: where a
/// stored `axe_chat` transcript shows.
pub fn chat_message_of(conn: &Connection, wake: i64) -> Result<Option<(i64, i64)>> {
    Ok(conn
        .query_row(
            "SELECT cm.chat_id, cm.id FROM bot_wakes w
             JOIN chat_messages cm ON cm.id=w.chat_message_ref WHERE w.id=?1",
            [wake],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )
        .optional()?)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn msg(kind: &str, chat: Option<i64>, attachments: Value) -> Message {
        Message {
            id: 1,
            kind: kind.into(),
            text: String::new(),
            reply_to: None,
            reply_text: None,
            edit_of: None,
            attachments,
            flags: json!({}),
            at: "2026-12-12T00:00:00Z".into(),
            chat,
            sender: None,
            refs: Vec::new(),
            client: None,
            client_version: None,
            thread_root: None,
        }
    }

    #[test]
    fn a_voice_input_is_one_check_for_every_channel() {
        assert!(is_voice(&msg("voice", None, json!([]))));
        assert!(!is_voice(&msg("text", None, json!([]))));
        let audio = json!([{"sha256":"ab","name":"voice.ogg","mime":"audio/ogg"}]);
        assert!(is_voice(&msg("text", Some(3), audio.clone())));
        assert!(!is_voice(&msg(
            "text",
            Some(3),
            json!([{"sha256":"ab","name":"a.png","mime":"image/png"}])
        )));
        let mut done = msg("text", Some(3), audio);
        done.flags = json!({"transcript": {"text": "hi", "engine": "e"}});
        assert!(!needs_transcript(&done));
    }
}
