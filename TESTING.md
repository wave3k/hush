# Trying Hush at home

This guide follows the order in which things were built. Each step can be tested
on its own.

> **Status: v0.3.1, and not audited.** Use throwaway values, not your
> real secrets.

---

## 1. Prerequisites

- [Bun](https://bun.sh) to build (the resulting binary does not need it).
- A terminal.
- For the remote part: **key-based** SSH access to a machine (VPS, homelab).

```bash
bun install
bun run build          # → dist/hush, ≈125 MB on Linux x64, self-contained
```

The binary embeds Bun: you can copy it to the VPS without installing anything
there.

```bash
sudo mv dist/hush /usr/local/bin/hush
hush version
```

While testing, isolate the data:

```bash
export HUSH_HOME=/tmp/hush-test
export HUSH_PASSWORD='test password'   # avoids repeated prompts
```

Without `HUSH_PASSWORD`, the password is asked for without echo.
Default `HUSH_HOME`: `~/.hush`.

---

## 2. Create a vault

```bash
rm -rf "$HUSH_HOME"

hush init
```

Expected:

- the vault path and the fingerprint (e.g. `rouge-tigre-21`);
- 24 recovery words, shown **only once**.

Write them on paper, even for a test: it is the only way to test recovery. In
script mode:

```bash
hush init --json | bun -e 'const j=await Bun.stdin.json(); console.log(j.recovery_words.join(" "))'
```

Check the permissions:

```bash
ls -ld "$HUSH_HOME"              # drwx------
ls -l  "$HUSH_HOME/vault.db"     # -rw-------
```

---

## 3. CRUD and versions

```bash
hush add github --type password --username enzo --url https://github.com \
  --value 'gl-test-1234' --tag dev --tag git
hush add openai --type api_token --value 'sk-test' --tag dev
hush add seed --type crypto_seed --value 'test test test' --tag dev

hush list
hush list --tag dev
hush get github                 # prints the value only
hush get github --json
```

Expected: `get` without `--json` writes **only the value** to stdout, so
`$(hush get github)` works.

Edits and history:

```bash
hush edit github --value 'gl-test-9999'
hush edit github --tag prod --clear-tags
hush history github             # v1 creation, v2 value, v3 tags
hush rollback github --version 1
hush get github                 # → gl-test-1234
```

Trash:

```bash
hush rm github --yes
hush list                       # github is gone
hush get github                 # exit 1
hush list --trash               # github (trash)
hush restore github
hush purge github --yes         # permanent, versions included
```

Confidentiality check:

```bash
strings "$HUSH_HOME/vault.db" | grep -c 'gl-test'   # → 0
```

No name, tag or value must appear in the clear in the file.

---

## 4. In-memory session

```bash
unset HUSH_PASSWORD           # otherwise every command unlocks by itself
eval "$(hush unlock)"         # exports HUSH_SESSION into this shell
hush status                   # "this shell: valid session"
hush get github               # no password asked
```

Default deny: another process of the same account, without the session token,
gets nothing, even with the vault open.

```bash
env -u HUSH_SESSION hush get github </dev/null   # code 2, default deny
eval "$(hush lock)"           # locks and removes the variable
hush status                   # no session
```

To see the auto-lock:

```bash
eval "$(HUSH_AUTO_LOCK=5 hush unlock)"
hush status              # unlocked
sleep 6
hush status              # locked
```

The daemon is a separate process; `lock` erases the key and shuts it down.
`hush daemon stop` stops it without locking.

---

## 5. Remote vault (SSH + pairing)

**On the machine that holds the vault:**

```bash
hush init
eval "$(hush unlock)"    # or HUSH_PASSWORD, to create a code
hush invite              # → 12 words, valid for 10 minutes
```

**On your PC:**

```bash
hush connect vps.example.com
# → vault fingerprint, to confirm
# → 12-word pairing code
```

Then:

```bash
hush contexts            # * vps
hush get github
hush status
```

Switching between vaults:

```bash
hush use local
hush use vps
hush --context local get github
```

Prerequisites:

- a configured **SSH key** (`BatchMode=yes`: no password prompt);
- the binary must be named `hush` in the remote `PATH`, otherwise:
  `HUSH_REMOTE_BIN=/path/hush`.

Check revocation:

```bash
# on the server
hush clients             # id truncated to 8 characters
hush unpair ab12cd34

# on the PC
hush get github          # exit 2: client not paired or revoked
```

---

## 6. Agent tokens

```bash
hush token create --for claude-code --tag dev --type api_token,password \
  --ttl 7d --uses 100 --json
```

Take the returned `token`, then:

```bash
export TK='hush_…'

HUSH_TOKEN=$TK hush get github      # ✅
HUSH_TOKEN=$TK hush list            # ✅ only the scope
HUSH_TOKEN=$TK hush get seed        # ❌ forbidden type, exit 2
HUSH_TOKEN=$TK hush add x --value y # ❌ read-only, exit 2
HUSH_TOKEN=hush_invalid hush get x  # ❌ exit 2
```

Dynamic scope:

```bash
hush add new --type password --value 'n' --tag dev
HUSH_TOKEN=$TK hush list            # new shows up

hush edit new --clear-tags
HUSH_TOKEN=$TK hush list            # new disappears
```

Management:

```bash
hush token list
hush token rotate ab12cd34   # new token, old one revoked
hush token revoke ab12cd34   # keys destroyed
```

Without `--type`, a `--tag dev` token still does not reach a `crypto_seed` tagged
dev: sensitive types need `--allow-sensitive`, or `--item` with the secret's name.
The CLI lists what was left out at creation.

---

## 7. TUI

`hush` with no argument in a terminal opens the full-screen interface. It talks
to the **real** vault, never to fake data: local vault through the session
daemon, remote vault through SSH.

```bash
hush                     # current vault
hush tui --context vps   # force a context
```

First launch without a vault: a **guided setup** offers to create a vault here
or to connect to an existing one (same pairing as `hush connect`). It shows the
recovery key, then asks for the auto-lock and the clipboard clearing delay (`←` /
`→` to change, `↵` to finish). The choices are written to `config.toml`:

```bash
rm -rf "$HUSH_HOME" && unset HUSH_PASSWORD
hush                                   # guided setup
grep -A2 '\[preferences\]' "$HUSH_HOME/config.toml"
```

Walkthrough to test:

1. `n`: add a secret (name, type, value, tags…), `tab` to change field, `↵` to
   save.
2. `↵`: open the detail, `g` to reveal, `y` to copy.
3. `e`: edit: a new version is created (`h` for the history, `↵` on a version to
   go back).
4. `x`: trash; in the "Trash" folder, `r` restores and `x` purges.
5. `/`: filter by name, type or tag; `←` / `→` change folder.
6. `t`: agent tokens: `n` creates (agent, tags, items; types, lifetime and quota
   with `←` / `→`), `o` renews, `x` revokes.
7. `c`: known vaults: `↵` switches, `i` shows a pairing code.
8. `p`: paired devices: `x` revokes.
9. `a`: audit log: chain status at the top, `↑` / `↓` for the detail of an entry,
   `d` shows only refusals, `r` reloads.
10. `s`: settings: auto-lock, clipboard, on/off switches, change the password, new recovery key, diagnostics
    (`s` in the diagnostics reseals a tampered vault, after confirmation).
11. `f`: from the locked screen: forgotten password, with the 24 words.
12. `^l`: locks; the daemon's auto-lock also closes the session.
13. `?`: help, `q`: quit.

Checks:

- the banner shows `auto-lock mm:ss` and the countdown goes down ("no auto-lock"
  if auto-lock is set to "never");
- a copied value disappears from the clipboard after the chosen delay;
- after removing `last_version` from `config.toml`, the next opening shows what's
  new, once; `s` and `g` open the changelog in the browser;
- settings actions on the master key are refused on a remote vault: they are run
  on the vault's machine;
- after `^l`, `hush status` must say "no session in progress";
- `strings "$HUSH_HOME/vault.db" | grep -c 'gl-test'` stays at `0`;
- after `q`, the terminal is intact (cursor and screen restored).

The clipboard uses `pbcopy` (macOS), `clip` (Windows), then `wl-copy`, `xclip` or
`xsel` (Linux). If it is unavailable, the TUI says so: the value can still be
shown with `g`.

---

## 8. Full scenario in one block

```bash
export HUSH_HOME=/tmp/hush-test
export HUSH_PASSWORD='test password'
rm -rf "$HUSH_HOME"

hush init --json > /dev/null
hush add github --type password --value 'gl-test' --tag dev
hush add seed   --type crypto_seed --value 'x' --tag dev

TK=$(hush token create --for test --tag dev --type password --ttl 1h --json \
  | bun -e 'const j=await Bun.stdin.json(); console.log(j.token)')

echo "allowed get:  $(HUSH_TOKEN=$TK hush get github)"
HUSH_TOKEN=$TK hush get seed && echo "PROBLEM" || echo "expected refusal (code $?)"

eval "$(hush unlock)"
hush status
eval "$(hush lock)"
```

Expected: `gl-test`, then `expected refusal (code 2)`, then a session state.

---

## 8a. Password and recovery key

```bash
# change the password (the current one is required)
hush passwd

# forgotten password: the 24 words from init, then a new password
hush recover
hush recover --new-recovery-key      # and replace the recovery key

# new recovery key (the old one stops working)
hush recovery-key
```

In a script (no terminal): recovery words on stdin, new password in
`HUSH_NEW_PASSWORD`.

```bash
echo "word1 word2 … word24" | HUSH_NEW_PASSWORD='new' hush recover
```

Expected: the old password returns code 2, the new one opens the vault, and the
secrets are intact.

---

## 8b. Diagnostics and integrity

```bash
hush doctor            # integrity, readability of every item and version
hush doctor --json     # code 1 if anything is wrong
```

To see the seal at work, on a test vault only:

```bash
sqlite3 "$HUSH_HOME/vault.db" "UPDATE items SET deleted_at = NULL"
hush list              # refused: "integrity: … modified outside Hush"
hush doctor            # ✗ integrity tampered
hush doctor --reseal   # accepts the current state, after confirmation
```

---

## 8c. Audit log

```bash
hush get github                              # logged: local · get · github · ok
HUSH_TOKEN=hush_wrong hush get github        # logged: unknown token · refused
HUSH_PASSWORD=wrong hush get github          # logged: local · unlock · refused

hush audit                                   # the last 50 entries
hush audit --denied                          # refusals only
hush audit --actor token --item github       # what agents read of github
hush audit --limit 0 --json                  # everything, as JSON (chain status included)
```

The first line says whether the chain is intact and how many recent entries
(agents, refusals) are not yet anchored: the next human operation anchors them.
To see the detection, on a test vault only:

```bash
sqlite3 "$HUSH_HOME/vault.db" "DELETE FROM audit WHERE seq = 1"
hush audit             # ✗ log tampered · missing entries
hush doctor            # ✗ log tampered
```

There is no resealing of the log: a break stays visible.

---

## 8d. Backup and restore

```bash
hush backup                       # ~/.hush/backups/hush-<date>.db, re-read immediately
hush backup /mnt/usb/hush.db      # elsewhere, preferably
hush backup verify /mnt/usb/hush.db
hush add after --value x          # a change after the backup
hush restore-backup /mnt/usb/hush.db
hush get after                    # absent: the vault went back in time
ls ~/.hush/                       # vault.db.avant-restauration-… keeps the old one
hush audit --limit 3              # backup … restore-backup
```

If a token was revoked between the backup and the restore, it becomes active
again: `restore-backup` lists it, `hush token revoke <id>` removes it.

---

## 8e. MCP server and access requests

In one terminal, the TUI open and unlocked (`hush`). In another, declare the
server to an MCP client, for example:

```bash
claude mcp add hush -- hush mcp
```

Then ask the agent to read `github`. The TUI opens the request by itself: agent,
secret, reason. `← →` sets the lifetime and uses, `o` grants (never Enter, and
nothing for 1.5 s), `x` refuses. The agent receives the value; a second read asks
again (1 use by default).

Without an MCP client, by hand:

```bash
printf '%s\n' \
  '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-06-18"}}' \
  '{"jsonrpc":"2.0","id":2,"method":"tools/call","params":{"name":"hush_get_secret","arguments":{"name":"github","reason":"trial","wait_seconds":60}}}' \
  | hush mcp &
hush pending                      # the request, its reason
hush approve <id>                 # or --ttl 1h --uses unlimited ; hush deny <id>
hush review                       # or answer them one by one
# hush_add_secret with {"name":"trial","command":["openssl","rand","-hex","16"],"reason":"trial"}
# proposes a secret: same commands, and it enters the vault only once accepted
hush window test                  # the window `hush window on` opens for each request
hush audit --limit 4              # request · approve · get by "mcp… token"
hush token list                   # the granted access is a token, revocable
```

---

## 9. What does not exist yet

| Missing | Consequence |
| --- | --- |
| TOTP | no code generation, hence no `hush_get_totp` |
| Live requests over remote | the TUI only shows them for the local vault; elsewhere: `hush pending --context <name>` |

---

## 9a. Environment variables

| Variable | Role |
| --- | --- |
| `HUSH_HOME` | data directory (default `~/.hush`) |
| `HUSH_PASSWORD` | master password, for tests and scripts |
| `HUSH_NEW_PASSWORD` | new password for `passwd` / `recover` outside a terminal |
| `HUSH_SESSION` | session token, set by `eval "$(hush unlock)"` |
| `HUSH_TOKEN` | agent token |
| `HUSH_AUTO_LOCK` | inactivity before locking, in seconds (900, 0 = never); takes precedence over `[preferences]` |
| `HUSH_CLIPBOARD_CLEAR` | clipboard clearing, in seconds (30, 0 = never); takes precedence over `[preferences]` |
| `HUSH_SSH_BIN` | SSH client to use (default `ssh`) |
| `HUSH_BACKUP_DIR` | folder for `hush backup auto` (default `~/.hush/backups`) |
| `HUSH_BACKUP_KEEP` | how many cold backups to keep (default 14) |
| `HUSH_REMOTE_BIN` | binary name on the server (default `hush`) |
| `HUSH_LANG` | `fr` (default) or `en`; takes precedence over `[preferences]` |
| `HUSH_TUI` | `next` opens the experimental interface (Linux x64) |
| `HUSH_MOTION` | `0` turns off the animations of the experimental interface; takes precedence over `[preferences]` |
| `HUSH_MCP_EXEC` | `1` allows `hush_exec` when `hush mcp` runs over SSH on the vault's machine |
| `HUSH_SSH_REUSE` | `0` opens one SSH connection per remote call; by default one stays open for 60 s and is shared (about 0.4 s per call instead of 2–3 s) |

---

## 10. Troubleshooting

| Message | Cause | Fix |
| --- | --- | --- |
| `aucun coffre dans …` (no vault in …) | wrong `HUSH_HOME` | `hush init` or fix the variable |
| `mot de passe maître incorrect` (exit 2) | wrong password | check `HUSH_PASSWORD` |
| `aucune réponse du coffre distant` (no answer from the remote vault) | interactive SSH or missing binary | SSH key, `HUSH_REMOTE_BIN` |
| `client non appairé ou révoqué` (client not paired or revoked) | pairing missing or revoked | run `hush connect` again |
| `le démon de session n'a pas démarré` (the session daemon did not start) | orphaned socket | `hush daemon stop` then retry |
| `un jeton ne peut que lire` (a token can only read) | write with `HUSH_TOKEN` | tokens are read-only |

The table shows the messages in French, the default language; `HUSH_LANG=en`, or the
language in the settings, shows them in English. Exit codes: `0` success · `1` error ·
`2` authorization refused.
