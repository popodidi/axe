# Sealed forms: secrets, codes and files

How to get a secret, code or file from the owner, or send them one. A sealed
form is the recommended way: the value is encrypted in the owner's browser and
never enters chat history or a prompt.

## Ask the owner

```bash
axe form ask --channel chat --purpose "Token for the deploy" \
  --field token:secret:required:env=DEPLOY_TOKEN:chars=nospace --wait
```

- `--channel` is required: use the one the owner talks to you on.
  - `chat`: a form card in the run's axe chat, or in `--chat <id>` (you must be a
    member; a task run posts as its owner bot). The owner fills it in in Axe Desktop.
  - `tg --bot <sender>`: a Telegram button from a bot that can write to the owner's
    private chat, such as yourself or the task's owner bot.
- `--field <name>:<secret|text|code|choice=A|B|file>[:required][:env=VAR][:prefix=TEXT][:len=MIN..MAX][:chars=digits|nospace]`,
  once per value. Declare a format for tokens and ids, so the page catches a bad paste.
- `--wait` waits for the reply. A bot never waits inside a run: leave it out, and since
  an answered form wakes nobody, book `axe bot wake --in 10m --note "form <form>"` and
  look with `axe form show <form>` then.
- `--git <host>` stores a git credential that the node's clones use. It is the
  owner's: a bot or task run asks only for its own bot's or task's secrets.

The values land as 0600 files in `$AXE_SECRETS_DIR/<name>`; with `env=VAR` they are
also set on later runs. Read them only inside commands
(`"$(cat "$AXE_SECRETS_DIR/token")"`), never print them.

To test forms, never prompt the owner on Telegram: ask with `--channel chat --chat
<test chat>`, then open the printed link in a browser or use `axe form submit`.

## The owner pasted a secret in chat

- Raise it once: the secret now sits in chat history. Suggest rotating it and using
  a form next time, and offer one.
- If the owner wants it stored as is, do that: write it to a 0600 file in
  `$AXE_SECRETS_DIR`, read it only inside commands and never echo it back.
- A standing preference about this ("store what I paste, do not ask") goes in your
  conduct's "Owner preferences", so you do not raise it every time.

## Send the owner a secret, link or small file

`axe form send --bot <sender> --purpose "<shown in chat, never secret>"` with
`--secret-file <f|->`, `--link <url>` or `--file <f>`, and `[--ttl 15m]`, on the node
host. It is encrypted there and arrives as an "Open sealed message" button; the owner
decrypts it in the form page with a passphrase. It needs the owner's reply key once:
`axe form reply-key --bot <sender> --wait` (they type a passphrase in a sealed form).
