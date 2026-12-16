/**
 * CLI command text the UI must never show (owner rule: Desktop never asks
 * for a terminal): `axe <verb>` as a command, or an instruction to run one.
 * Prose about "your axe server" is fine.
 */
export const CLI_TEXT = /\baxe (chat send|token create|upgrade|mono|node|server --|bot add|login)\b|\b(run|start it with|from) axe\b/i;
