//! (scratch)
//! axe's Telegram gateway for bots (API-managed channels, `channels.rs`): an
//! adapter over axe-core. It acts through `core::Axe`, which the server
//! implements and hands it; it names no server, node or CLI code.

// The core modules the gateway uses, at the root so `crate::board` and the
// like read the same as in axe-core.
use axe_core::{
    ask, board, bot, channel, channels, core, db, failure, form, harness, messaging, notification,
    owner_views, provider, remote, routing, runtime, runtime_views, sealed, transcribe,
};

pub mod telegram;
pub mod tg_board;
