# Hush threat model

What Hush protects, what it does not, and how to deploy it so that the boundary
is real. Complements the "Security" section of the README.

## The boundary that matters: the user account

Hush runs under your account. The vault file (`vault.db`, `0600`) and the
daemon's socket (`session.sock`, `0600`) are only accessible to that account, and
to root. **An agent launched under the same account can read and write the vault
file.** Encryption stops it from reading what it was not given; it cannot stop it
from modifying the rows of the file.

### What holds even against an agent that writes the file

- **Secrets outside its scope.** It has neither the VMK nor the keys of the other
  items. Since schema 8, token state is authenticated under the VMK:
  - each token carries an HMAC tag over its fields fixed at creation (hash, salt,
    scope keys, dates);
  - each wrapped key (`token_keys`) carries a MAC;
  - the integrity seal covers the tags: putting back an old token row is
    detectable;
  - a rotation only re-wraps for an authentic, live token whose scope covers the
    item. An injected row is deleted, never honored.
- **Items and their history**: integrity seal; any modification made outside Hush
  blocks operations until `hush doctor`.
- **The anchored log**: modifying, deleting or reordering an anchored entry is
  detectable; so is erasing the audit key. Since 0.3.4 the seal also covers the anchor,
  the audit public key, the recovery envelope, the provisional marker and the answers to
  access requests. Putting back an older anchor together with the seal that matched it
  stays possible as long as nothing sealed has changed since.
- **Secrets sent to the trash**: `rm` removes their keys from every token and
  renews the content key.

### What does not hold against an agent that writes the file

- **Its usage quota, for what it already holds.** The count is written by the
  agent itself, without the VMK, so it cannot be authenticated. It can be put
  back to any value up to the one granted, and the token keeps **reading the
  items it received when it was created**, including their later values, until
  it expires or you revoke it. For that reason a token with a quota **never
  receives a key after its creation**: secrets added later under its tags are not
  given to it. Raising the count above the grant is detected and destroys the
  token. A token holder who can read the file does not even have to spend a use:
  it can decrypt those items itself.
- **Its expiry, for what it already holds.** Pushing back `expires_at` breaks the
  token's tag: the next human operation destroys its keys and renews the content
  keys. Until then it can read what it holds.
- Quota and lifetime are therefore **safeguards against an agent that respects
  the tool**, not a barrier against a hostile agent of the same account.
- **Recent log entries** (before the next anchor): it can erase them or add fake
  ones.
- **Replacing the entire file** with an older copy, consistent with its own seal.
- **Availability**: it can corrupt or delete the file. Backups (`hush backup`)
  are the answer.
- **The program itself.** A process of your account can replace a `hush` binary
  installed in your home directory, or shadow any install with a shell alias, a
  function or an earlier entry in `PATH`. The next time you type your master
  password, it has it, and with it the whole vault. Nothing inside Hush can
  prevent this. If you keep a single account, install the binary where only root
  can write (`sudo install -m 0755 … /usr/local/bin/hush`; `install.sh` falls
  back to `~/.local/bin` without root): this stops the replacement of the file,
  not aliases or `PATH` changes. The boundary that holds is the
  [dedicated account](#deploying-so-that-the-boundary-is-real).

### What an agent gets from a shell you unlocked

`eval "$(hush unlock)"` puts the session token in `HUSH_SESSION`. Every program
started from that shell inherits it, an agent included: it reads, edits and
removes every secret without a password, until `hush lock` or auto-lock. So do
not start an agent from an unlocked shell. `hush mcp` warns when it finds the
variable in its environment.

Such a session cannot create or rotate a token, approve an access request, reveal or
accept a proposed secret, export or prune the audit log, nor change the auto-lock
delay, without the master password: an agent cannot turn it into an access that survives
the lock by approving itself. This does not take back what it can already read.

### What approving a request gives

An approval creates a token for the secret or the tag. It is not tied to the tool
or the command the agent announced, and `hush_exec` masks the value in the output
on a best-effort basis only. Treat an approval as giving the agent the secret.

### What accepting a proposed secret means

`hush_add_secret` lets an agent propose a secret. It is encrypted to the vault's audit
public key, stays out of the vault until you accept it, and only creates: a name already
taken, trash included, cannot be accepted. The agent is not told that a name is taken.

- **The value is the agent's choice.** It can propose a key it controls under a
  convincing name. Look at the name, and at the value if in doubt, before accepting.
- A value the agent passes itself has been through its context: treat it as known to
  the agent. With a command, Hush sends the output straight to the vault and never
  returns it, but an agent that can run commands could also have run that one itself.
- The command runs before you are asked, on the machine where `hush mcp` runs, under
  the same rule as `hush_exec` (`HUSH_MCP_EXEC`). Denying the proposal does not undo
  what it did, such as a key created at a provider.
- The agent gets no access to the secret it proposed. A live token by tag with **no
  limit on uses** does cover it if it carries that tag: check the tags. For a sensitive
  type, the token must also accept sensitive secrets or name that type. A token with a
  limited number of uses never covers a secret added after its creation.
- At most 10 proposals wait at a time. An answer, or 24 hours without one, erases the
  value.

### The approval window

With `hush window on`, `hush mcp` opens a terminal window when an agent files a
request, and that window asks for the master password. It is **off by default**:

- Any process of your account can open a window that looks the same and keep what
  you type. Hush cannot prevent it, and a window that appears by itself gets you
  used to answering. An agent of the same account can also turn the setting on.
  If you did not expect the window, or doubt it, close it and run `hush review`
  yourself. Someone who can do this can also replace the program (see above): the
  boundary is the dedicated account.
- The window receives the data directory and the vault name, nothing the agent
  wrote. The request is read from the vault after the password, and cleaned before
  it is shown. The password is always asked: a session or a token in the agent's
  environment is not passed on.
- What you type in the first second is dropped, in case the window took the focus
  while you were writing elsewhere. Nothing is approved without the password, then
  an explicit answer. After five minutes without an answer it closes.
- One window at a time. After a denial, a postponed request or a closed window,
  none opens for five minutes; requests still wait in `hush pending`.
- Nothing opens over SSH, nor without a graphical session.

### Out of Hush's reach

- A compromised host with memory access while a session is open.
- root.
- The clipboard, shell history, screenshots.
- A weak or reused master password.
- After a password leak: `hush passwd` re-wraps the same VMK. Whoever knew the
  old password **and** holds a copy of the file from that time (reading it is
  enough, and a backup counts) still has the VMK, and can decrypt everything they
  can read afterwards, including secrets added later. Create a new vault and
  rotate the secrets at their source. The one exception is a provisional vault:
  choosing the owner's password replaces the VMK, so the installer's copy opens
  nothing added after that.
- An unpaired machine that keeps its SSH key: remove the key too.

## Deploying so that the boundary is real

For an agent **not** to be able to write the vault, it must not run under the
same account as the vault. Two options, from the simplest to the strictest.

### 1. A dedicated account for the agent

The agent runs under another user; it receives a token (`HUSH_TOKEN`) or goes
through `ssh hush@localhost hush mcp`. The vault stays in the home directory of
the user who owns it (`0700`), out of the agent's reach.

### 2. A dedicated service (systemd)

The vault belongs to a service user; humans and agents go through SSH
(`hush connect`) or through the MCP server launched under that account.

```ini
# /etc/systemd/system/hush.service — sketch, to adapt
# (full example with setup steps: contrib/systemd/hush.service)
[Service]
User=hush
Group=hush
Environment=HUSH_HOME=/var/lib/hush
ExecStart=/usr/local/bin/hush __broker
StateDirectory=hush
StateDirectoryMode=0700
UMask=0077
NoNewPrivileges=yes
PrivateTmp=yes
ProtectSystem=strict
ProtectHome=yes
ReadWritePaths=/var/lib/hush
```

The daemon keeps default deny: without a session token, nothing.

## Checking

```bash
hush doctor               # integrity, log, directory and file permissions
hush doctor --json        # "permissions" field: ok | warn | danger
hush doctor --fix-permissions
```

`doctor` never changes a directory's permissions without confirmation:
`HUSH_HOME` may point at a shared directory.

## Known limits of the daemon

- The socket is `0600`: only your account and root can connect to it. Bun does
  not expose `SO_PEERCRED`, so the peer's UID is not checked on top of that.
- A process of your account that steals the session token (the `HUSH_SESSION`
  variable of a shell) reads and changes secrets as you until `hush lock`.
  Creating or rotating tokens and approving requests still need the password.

## Brute-forcing the master password

Every failed unlock is counted in `unlock-state.json`, next to the vault:

| Consecutive failures | What happens |
| --- | --- |
| 1–2 | accepted immediately |
| 3–9 | refused until the delay expires; it doubles from 1 s to 64 s, and the message gives the remaining time |
| 10+ | locked for 15 minutes, **even with the correct password** |

The delay is checked **before** Argon2id: a refused attempt derives nothing, so
an attacker gets no CPU or memory out of the server, and the password is not
even compared. A success clears the file. Password attempts on one vault take
turns, across processes, from the check to the recorded result, so attempts
started together cannot all slip past the delay.

On Windows, if another program keeps that file blocked, the attempt is refused: a
counter that cannot be read does not mean no failed attempts.

The state is a file rather than memory on purpose: the in-process counter was
lost on every daemon restart, and a CLI run outside a session (`hush get` with
`HUSH_PASSWORD`) started from a fresh process each time. The same limiter covers
the recovery key.

**What it does not do.** A process running under the vault's own account can
delete `unlock-state.json` and start over. This is the same boundary as the rest
of the vault: the limiter slows down an automated attempt that goes through
Hush, and the real defence against a hostile same-account process is the
dedicated service account above. It also does not make a weak password strong:
Argon2id (64 MiB, 3 passes) raises the cost of each attempt, nothing more.

## Audit log retention

The log is append-only and grows without limit. Deleting from its head breaks
two independent things: the **chain** (each entry hashes the previous one) and
the **anchor** (an HMAC under the VMK over the last hash). `doctor` would report
the log as tampered — correctly, since a real attacker deleting evidence looks
exactly the same.

Hush therefore never purges without leaving a verifiable **base point**:

```text
base = { seq, hash, ts, savedAt }        authenticated by HMAC under the VMK
```

- `seq` and `hash` are those of the **last removed entry**. The chain is then
  verified as starting from `seq + 1`, linked to `hash`: the log still proves
  itself, from the oldest entry kept.
- The HMAC (`hush/audit-base/v1:<vaultId>`, derived from the VMK) means an agent
  that can write the file cannot move the base point to hide a deletion. Forging
  one is the same problem as forging the anchor.
- `seq` keeps increasing: there is no numbering gap in the kept part, and a hole
  between the base point and the first kept entry is reported as missing entries.

The workflow is deliberately three separate commands:

```bash
hush audit retention                    # shows the plan, changes nothing
hush audit export archive.json          # decrypted archive, written 0600, re-read
hush audit prune --archive archive.json # verifies the archive, asks, purges
```

`prune` refuses if the archive does not match, row for row, what would be
deleted — another vault's archive, or one taken before new entries aged in.
Deletion is always the consequence of a verified archive, never the other way
round. Only the unbroken head of the log is purged, up to the first entry to
keep, and nothing is exported or purged while the log is reported as tampered.

### What this does and does not protect

- **Detects**: an entry removed from the kept part; an entry modified; the base
  point moved, deleted or emptied; a gap between the base point and the first
  kept entry.
- **Does not detect**: an attacker who deletes entries **and** has the VMK, and
  can therefore compute a fresh base point. That is the same boundary as
  everything else in this document — with the VMK in hand, the vault is theirs.
- **Does not protect the archive**: it is decrypted on purpose (it has to survive
  losing the vault), so it says who read what. It is written `0600`, and the
  command says so. Encrypt it yourself before storing it off the machine.

Unlimited growth remains the default: `hush audit retention` reports how much
*is* purgeable, and nothing happens until you run the three commands. A deployment
that prefers "grow forever, archive manually" can simply never run them.
