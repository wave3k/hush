# Hush: design notes

How Hush is built and why: the principles, the key hierarchy, the agent token
and approval flows, the threat model summary and the roadmap. It describes intent
as much as the current implementation; for what works today, see the
[README](../README.md) and the [CHANGELOG](../CHANGELOG.md).

*[Version française](DESIGN.fr.md)*

---

## 1. The idea

AI agents have changed the game. Tools like **Hermes Agent** (Nous Research),
**OpenClaw**, Claude Code, OpenCode or Codex CLI run continuously on machines we
control, with memory, skills, scheduled tasks and dozens of tools. They have a
very concrete problem: **they need secrets**.

API keys, tokens, passwords, SSH access, database credentials, seed phrases.
Today those secrets end up in environment variables, in plaintext `.env` files,
in a terminal's history, or pasted straight into a prompt.

Existing vaults, such as 1Password and Bitwarden, are designed for **a human in
front of an interface**. They cannot tell an agent: "you may read this secret,
once, for ten minutes, and I will keep a record". And self-hosted solutions are
web applications, not machine tools.

**Hush fills that gap: a local, agent-native vault with a door for the human and
a door for the machine.**

### The one-line summary

> Hush is not a vault you open, it is a vault that answers.

The human and the agent knock on the same door, but not with the same rights.

---

## 2. Why now

- Self-hosted personal agents have gone from curiosity to daily use.
- They run on hardware you own and already reach the file system, the shell and
  the network.
- The secret has become the weak link in that chain: you either hand them
  everything or stop them from working.
- No tool today offers **access control over secrets for agents** that is local,
  auditable and simple.

---

## 3. What it is / what it is not

### It is

- A **local binary** that holds an encrypted vault.
- A **client** that can create a local vault or pair with a remote one.
- A complete **CLI** for the human, and a full-screen **TUI** to drive the vault.
- An **MCP server** and a scriptable API for agents.
- A system of **access requests** with human approval, limited scope and
  expiry.
- Autonomous **agent tokens**: scoped by tag and by type, with a lifetime and a
  quota, and revocable.
- A local **audit log** of every read.
- A verifiable **backup and recovery** tool.
- A spiritual successor to **QVault** (import of existing vaults is planned).

### It is not

- A cloud service or a SaaS.
- A web application like QVault (at least not at first).
- A multi-user team secrets manager (v0.1).
- A vault that "repairs" a compromised host.
- A product that phones home: there is no telemetry.

---

## 4. Principles

1. **Local-first.** The vault lives with its owner. The network is optional.
2. **Zero-knowledge.** The master password never leaves the machine and is never
   stored. Without it or the recovery key, the data is unreadable.
3. **Default deny.** An agent sees nothing by default, not even a value.
4. **Human in the loop.** Every privilege escalation goes through a human
   decision, or through an explicitly unlocked session.
5. **Auditable.** Every access is traced locally, append-only.
6. **Portable.** One file, one binary, no dependency on a vendor.
7. **Recoverable.** A backup and a recovery key, tested, with documented
   restoration.
8. **Agent-native.** The machine protocol is a first-class citizen, not an
   afterthought.
9. **One binary, many contexts.** The same command drives a local vault or a
   remote one, with no separate code path.

---

## 5. Mental model

```
                        ┌──────────────────────────────┐
   human (TUI/CLI)  ───▶│                              │
                        │            hush              │
   agent (CLI/MCP)  ───▶│  broker + encrypted vault    │──▶  secrets
                        │  pairing + policy            │
   app / extension  ───▶│  audit                       │
   (v0.5)               └──────────────────────────────┘
                                   │
                                   ▼
                        ~/.hush/vault.db
                        ~/.hush/audit.log
                        ~/.hush/config.toml
```

One vault, one source of truth, several doors.

The binary is the same everywhere. What changes is **what it is connected to**:

- on the vault's machine, it talks to the vault **locally**;
- on another machine, it talks to the same vault **through SSH**.

A local vault is therefore just a particular context: a `local` target. The rest
of the code does not tell the difference.

In **v0.1**, the daemon is internal to the binary: the CLI, the TUI and the MCP
server talk to the same core over a local Unix socket. There is **no network
server to expose**: SSH is enough for remote access.

---

## 6. Users and scenarios

### The human at the terminal

```bash
hush init
hush add github --type password --username enzo
hush get github --copy
hush list --tag dev
hush lock
```

### The human from another machine

```bash
hush            # first launch: create one here, or connect
hush connect    # paste the pairing code, then the address once
hush            # the TUI opens on the remote vault
```

Once paired, the CLI and the TUI drive the VPS's vault exactly as if they were
running on it.

### The agent via CLI or MCP

The agent runs `hush get github --json` locally, or `ssh vps hush get github
--json` remotely. Or it runs `hush mcp` over stdio, discovers the tools, and asks
for a secret.

By default the request is refused. It shows up on the human's side; an approval
turns it into limited, expiring access.

### The human in an app and in the browser (v0.5)

The same source of truth, but with a graphical interface and a Chrome extension
to fill in forms, a bit like 1Password or Bitwarden, but plugged into your own
daemon.

---

## 7. Architecture

### v0.1: one binary, one vault

| Element | Choice | Reason |
| --- | --- | --- |
| Language | **TypeScript** | Close to the QVault ecosystem, fast iteration |
| Runtime | **Bun** | `bun:sqlite`, compiles to a single binary |
| Storage | Local **SQLite** | Transactions, search, history, consistent backups |
| Encryption | **AES-256-GCM** | Standard, fast, already used by QVault |
| Derivation | **Argon2id** | Better than QVault's PBKDF2 for new vaults |
| Agent transport | **CLI (`--json`)**, then **MCP stdio** | MCP is an adapter, the CLI is the real API |
| Remote access | **SSH** | No network daemon, no home-grown auth to invent |
| Pairing | **12-word code**, single use | Easy to read out, safe, no encoded address |
| Agent token | **Partial keyring** (wrapped keys) | Autonomous without ever handing out the VMK |
| Human interface | **TUI** + CLI | One binary, two renderings depending on the TTY |
| Output | **JSON** (`--json`) | Scriptable, stable, testable |

> QVault's historical format (`v2:600000`, PBKDF2) stays **readable for import
> only**. New writes use the Hush format.

### Contexts and pairing

The binary does not know "a" vault: it knows a list of **contexts**.

```bash
hush init                    # creates a local vault → `local` context
hush invite                  # generates a pairing code (on the vault)
hush connect                 # pairs this machine with a remote vault
hush contexts                # lists the known vaults
hush use vps                 # switches the current context
```

A context remembers: a name, a target (`local` or `ssh://…`), the paired local
identity, and the vault's fingerprint. It lives in `~/.hush/config.toml`, not in
the vault.

**Pairing.** `hush invite` produces a 12-word code (128 bits, single use, expires
after 10 minutes). On the client, `hush connect` asks for the code **then the
address, once** (`vps.example.com` or an IP). The code only authorizes the first
handshake; it is never reused.

At pairing time:

- the client shows the vault's fingerprint (`bleu-loup-42`), to compare with the
  one the vault shows;
- the client presents the code and a randomly generated identifier; the vault
  records it. `hush clients` lists them, `hush unpair <id>` cuts one off.

**What really authenticates is SSH.** The client runs `ssh` in `BatchMode`: a host
whose key is not already in `known_hosts` is refused. So connect once by hand and
check the host key. The vault fingerprint is derived from a public identifier: it
catches a **mistake** (wrong host, wrong vault), not a malicious server that
copies that identifier. The client identifier is not a secret either. `unpair`
closes Hush's door, but a machine that keeps SSH access to the account can read
the vault file: **also revoke its SSH key**. A real key pair per client, signed by
the vault, is being considered for later.

The code is deliberately **address-free**: 128 bits cannot hold a domain name and
a key. The address is typed once, then remembered in the context.

### Agent tokens

An agent that runs continuously cannot wait for a human to approve every read. It
receives a **token**, created once by the human, which carries its scope and its
lifetime.

```bash
hush token create --for claude-code \
  --tag dev --type api_token,password \
  --ttl 7d --uses 200
```

The token is a 128-bit secret, shown **only once**, stored hashed (salted
SHA-256) on the vault side. The agent presents it on every call.

**What it unlocks, and what it does not.** The token never gives the VMK. When it
is created, the vault wraps the key of each authorized item with a key derived
from the token (`KEK_token`). The agent therefore gets a **partial keyring**: it
can decrypt exactly its scope, and nothing else. For it, the rest of the vault is
encrypted noise.

**Scope.** A token is limited by:

- **tags** (`--tag dev`) and/or named items;
- **types** (`--type api_token,password`): a token must not be able to reach a
  `crypto_seed`, even a wrongly tagged one;
- a **lifetime** (`--ttl 7d`);
- a **usage quota** (`--uses 200`).

**Expiry and revocation.** On expiry, the vault **deletes** the wrapped keys: it is
not a refusal, the encryption itself disappears. And since an agent may have kept
an already-unwrapped key in memory, the content key of the affected items is
**renewed**: it will read no value written afterwards, even with a copy of the
file. The date is also checked on every use, so that restoring an earlier backup
does not resurrect a dead token. Revocation is immediate, for the same reason.

**The tag trap.** A tag-based scope is dynamic: adding `dev` to a secret exposes
it to every `tag:dev` token without a use quota (a token with `--uses` only holds
what matched when it was created). Sensitive types (passwords, API tokens, SSH keys,
seeds, env files, TOTP) are the exception: a tag alone never hands them over.
Create the token with `--allow-sensitive` to accept them, tag by tag, or name a
secret with `--item`. The type filter remains the safeguard.

Without `--ttl`, a token lives one hour. The rest of the lifecycle:

```bash
hush lend --for opencode            # pick secrets or tags from a list, get a short token
hush get deploy-key --wait 120 --reason "deploy"   # no token: ask, then wait for approval
hush token revoke --for opencode    # every token of one agent
hush token purge                    # drop revoked, expired and used-up tokens
```

To use a secret without ever displaying it:

```bash
# git push with a stored GitHub token the agent never reads on screen
hush exec --item gh-github --env GH_TOKEN -- \
  git -c credential.helper= \
      -c credential.helper='!f() { echo username=x-access-token; echo "password=$GH_TOKEN"; }; f' push

hush check gh-github --require repo   # is it valid, and can it write?
```

`hush exec` prevents accidental exposure (shell history, agent transcript,
temporary files). It does not stop an agent that chooses to print the variable:
the command receives the value. `hush check` is the one command that sends a
secret outside: to `api.github.com`, only for values shaped like GitHub tokens.
Fine-grained tokens do not expose their permissions, so they can only be checked
for validity.

An agent can ask what its token covers with `hush whoami`. A token is handed to
the agent through a single variable:

```bash
HUSH_TOKEN=hush_9f2a... hush get github --json
```

### Remote transport

The client opens no port: it runs `ssh <host> hush __rpc` and sends it a JSON
request on stdin. The remote side answers on stdout.

- Only one thing to install: the same binary.
- No network daemon, no TLS to manage, no home-grown authentication.
- Every request carries the paired client's identifier; a revoked client is
  refused **before** touching the vault.
- Every remote request carries the password, which travels inside the SSH tunnel
  for the length of one command. A paired client **never** benefits from the
  server's unlocked daemon: no password, refused.
- Only operations on secrets, tokens and devices go through remotely; `unlock`,
  `lock` and `shutdown` stay local.

### Key hierarchy

```
master password ──Argon2id──▶ KEK_master ──┐
                                           ├──▶ VMK (vault master key)
recovery key (24 BIP39 words) ─────────────┘
                                                    │
                    ┌───────────────────────────────┤
                    ▼                               ▼
        item content key                    item history key
        (random, wrapped by the VMK,        (derived from the VMK, never
         renewable, given to tokens)         given to a token)
                    │                               │
                    ▼                               ▼
              current value                     versions
```

- The **VMK** protects everything. It is wrapped twice: by the master password
  and by the recovery key.
- Each item has a random **content key**, wrapped by the VMK, which encrypts its
  current value. That key, and only that key, is what an agent token receives.
- **Versions** are encrypted by a separate history key, tied to the version
  number: a token never reads the history, and two versions are not
  interchangeable.
- **Rotation.** When a token loses access to an item (revocation, expiry,
  exhausted quota, tag or type removed), the item's content key is renewed and
  re-wrapped for the remaining tokens. If the VMK is not available at that moment
  (agent-side sweep), the rotation is noted and done at the next unlock,
  **before any new write**.
- Vaults created before schema 5 (item key derived from the VMK) are upgraded
  automatically, history included, on the first operation.
- Changing the master password only re-wraps the first envelope; secrets are not
  rewritten.
- Names, folders and tags are encrypted like the rest (inherited from recent
  QVault work), including the scope of tokens (agent name, tags, targeted secret
  names). Still in the clear: dates, the number of items and versions, and the
  host name of paired devices.
- The VMK's "password" envelope authenticates the Argon2id parameters and the
  salt: changing them in the file makes unlock fail. Out-of-range parameters are
  refused before any computation.
- An **integrity seal** (HMAC under a key derived from the VMK) covers the items
  and their history. It is checked before every operation: a deletion, a removal
  from the trash, a replaced value or a version removed outside Hush is refused.
  `hush doctor` describes them; `--reseal` accepts the current state when the
  change is known.

### Keys of an agent token

```
token (128 bits)
   ├──SHA-256(salt ‖ token)──▶ authentication hash (stored)
   └──HKDF───────────────────▶ KEK_token (never stored)
                                   │
                                   ▼
                             SK (scope key, random)
                                   │
                                   ├──▶ item A key, wrapped
                                   ├──▶ item B key, wrapped
                                   └──▶ item C key, wrapped

SK is itself wrapped twice: by the VMK (so the vault can wrap new items) and by
KEK_token (so the agent can unwrap it). On expiry, the item keys and both
envelopes are deleted.
```

Why an intermediate scope key? Because a tag-based scope is **dynamic**: when you
add a secret tagged `dev`, the vault must wrap it for the `tag:dev` tokens
without knowing their token. The SK, wrapped by the VMK, lets it do so.

The token hash is a salted SHA-256, not Argon2id: the token already has 128 bits
of randomness, there is nothing to stretch, and a slow KDF on every read would
ruin continuous use.

### Audit log

Every access leaves an entry: **who** (session, local password, remote device,
agent token), **what** (`get`, `edit`, `token.create`, `unlock`…), **on which
secret**, **when**, and the **outcome**, refusals and failures included: wrong
password, unknown or out-of-scope token, missing session, unpaired device. Never a
secret value or a token: only names and identifiers.

```
writers without the VMK (agent, failed attempt)     reader with the VMK
          │                                              │
          ▼                                              ▼
 audit public key (X25519) ──sealed box──▶ encrypted entry
                                                         │
 audit private key ◀──wrapped under the VMK──────────────┘

 hash n = SHA-256(seq ‖ date ‖ hash n-1 ‖ ciphertext)     chain
 anchor = HMAC_VMK(last seq ‖ hash ‖ public key)          set by every
                                                          human operation
```

An agent reads with its token, without the VMK: it could not encrypt under a key
derived from the VMK. Entries are therefore encrypted to an audit **public key**;
only the VMK opens the private key. The sequence number and date stay in the
clear.

A successful read and its entry are written **in the same transaction**: no read
without a trace. Every operation that holds the VMK **anchors** the chain, after
checking the previous anchor, so a tampered log is never vouched for. `hush audit`
and `hush doctor` report any break.

Deliberately left out of the log: `list` by a human (the TUI lists on every
refresh), inventories (`clients`, `token list`) and status reads. An agent's
`list`, on the other hand, is recorded.

### Where decryption happens

In v0.1, **on the vault side**. The client sends the password through the SSH
tunnel; the machine holding the vault derives the VMK, decrypts and returns the
value.

It is the simplest choice and it keeps grants and audit where the data is.
Client-side decryption (the vault returns ciphertext, the workstation decrypts) is
a possible evolution, not a prerequisite.

### Data model (sketch)

In the vault (`vault.db`):

- `vaults`: vaults
- `items`: typed secrets, encrypted metadata
- `item_versions`: history
- `trash`: trash with deferred purge
- `requests`: access requests, with content encrypted to the audit key and the
  granted token encrypted to the requester's ephemeral key (schema 7); a granted
  access is a token (`tokens`)
- `proposals`: secrets proposed by agents, encrypted to the audit key; the value is
  erased once answered or expired
- `clients`: paired devices (public key, name, fingerprint)
- `pairing_codes`: pending pairing codes
- `tokens`: agent tokens (name, hash, scope, types, expiry, quota)
- `token_keys`: item keys wrapped per token (deleted on expiry)
- `audit`: append-only log, hash-chained, entries encrypted to the audit public
  key (schema 6)
- `settings`: local configuration

On the client side (`~/.hush/config.toml`):

- `contexts`: known vaults (name, target, identity, fingerprint)
- `default`: current context
- `preferences`: workstation settings, chosen at setup or in the settings:

```toml
[preferences]
auto_lock_seconds = 900        # 0 = never; 1 day at most
clipboard_clear_seconds = 30   # 0 = never; 1 hour at most
# The lines below are written only when they differ from the default.
lang = "en"                    # French when absent
approval_window = true         # a terminal opens on an agent's request (off)
request_popup = false          # requests wait for `v` in the TUI (on)
mouse = false                  # clicks and wheel in the TUI (on)
animations = false             # TUI next only (on)
whats_new = false              # the panel shown after an update (on)
last_version = "0.2.6"         # last version opened here
```

  An out-of-range value falls back to the default. The `HUSH_AUTO_LOCK` and
  `HUSH_CLIPBOARD_CLEAR` variables, if set, take precedence over these settings.

Item types: `password`, `api_token`, `note`, `link`, `totp` (stores the secret;
code generation is planned), `crypto_seed`, `recovery_code`, `ssh_key`, `env`.

**Versions.** Every write adds an encrypted snapshot to `item_versions`.
`rollback` does not rewrite history: it creates a new version with the old
content. `rm` moves the item to the trash (`deleted_at`), `restore` brings it
back, `purge` deletes the item and its history.

---

## 8. Surfaces

### 8.1 TUI

Running `hush` with no argument, in a terminal, opens the full-screen interface
(or `hush tui --context <name>`). It renders the same operations as the CLI, but
navigable:

- **guided setup** on first launch: create a vault here or connect to a remote
  vault, write down the recovery key, choose the auto-lock and the clipboard
  clearing;
- list, search, item detail;
- copying a value to the clipboard, cleared after the chosen delay;
- add, edit, history and rollback, trash;
- agent tokens: creation (scope, lifetime, quota), list, revocation, rotation;
- known vaults: switching, pairing, invitation code; paired devices;
- **audit log** (`a`): chain status, who did what, detail of each entry, filter
  for refusals (`d`);
- **settings** (`s`): auto-lock (applied immediately and persisted), master
  password change, new recovery key,
  clipboard clearing, language, on/off switches (requests opening by themselves,
  approval window, mouse, what's new),
  forgotten password (`f` from the locked screen), diagnostics and resealing.
  Actions on the master key are performed on the vault's machine.
- **what's new**: the first opening after an update shows a few lines about the
  version, once. `s` opens the full changelog on the site, `g` the GitHub release;
  over SSH or without a browser, the address is shown instead. The lines ship in
  the program (`src/news.ts`): nothing is downloaded.
- **agent access requests**: they open by themselves (unless turned off), with the agent, the target
  secret and its reason; `o` grants (lifetime and uses adjustable with `← →`),
  `x` refuses, `esc` postpones, `v` reopens. Never Enter, and no key is taken for
  1.5 s after it opens: a keystroke already in flight grants nothing. The modal
  defaults to one use and ten minutes, and shows when the request itself expires.
  Credential types in the scope (passwords, API tokens, `env`, TOTP, keys,
  seeds, recovery codes) are flagged.

Planned next: TOTP generation.

The TUI is a client like any other: it talks to the current context, local or
remote. Without a TTY, `hush` switches to machine mode.

### 8.2 CLI

| Command | Role |
| --- | --- |
| `init` | Create the vault, the master password, the recovery key |
| `invite` | Generate a pairing code (run on the vault) |
| `connect` | Pair this machine with a remote vault |
| `contexts` / `use` | List and select the known vaults |
| `clients` / `unpair` | Paired devices and revocation |
| `token` | Create, list, revoke, rotate an agent token |
| `unlock` / `lock` / `status` | Manage the in-memory session |
| `passwd` | Change the master password (secrets not rewritten) |
| `recover` | Forgotten password: the recovery key sets a new password |
| `recovery-key` | Generate a new recovery key, the old one becomes invalid |
| `add` / `get` / `edit` / `rm` | Secret CRUD (`rm` = trash) |
| `list` | List secrets (metadata); filter with `--tag`, `--trash` |
| `history` / `rollback` | Versions of a secret and going back |
| `restore` / `purge` | Restore from the trash, delete permanently |
| `audit` | Audit log: who read or changed what, refusals included; filters `--item`, `--action`, `--actor`, `--denied`; `--out <file.json>` exports the whole log (with `--since`, `--until`, `--force`) |
| `audit retention` / `export` / `prune` | Log retention: show the plan, write a decrypted archive, then purge what the archive covers |
| `backup` / `backup verify` / `restore-backup` | Verified backup, re-read, restore |
| `pending` / `requests` / `approve` / `deny` | Agent access requests: pending, all, grant (`--ttl`, `--uses`), refuse |
| `review` | Answer pending requests one by one: approve (duration, uses), deny, later |
| `window` | Approval window: `on`, `off`, `test`; off by default |
| `doctor` | Diagnostics: integrity, readability, log, file permissions; `--reseal`, `--fix-permissions` |
| `mcp` | Start the MCP server (stdio) |
| `disconnect` | Forget a context |
| `daemon stop` | Stop the session daemon without locking |
| `version` | Print the version |

**Language: French by default, English with `HUSH_LANG=en` or in the settings
(`preferences.lang`). `LANG` is deliberately ignored.

**Planned, not implemented yet:** `search` in the CLI (the TUI already filters),
`totp` (code generation), `generate` (password or seed phrase), `health`
(strength and reuse audit), `import qvault`.

Names: compared case-insensitively, normalized to NFC ("café" composed or
decomposed is the same secret), with no invisible or control characters.
Compatibility forms (full-width, ligatures) and Latin/Cyrillic/Greek mixes are
refused. Context names follow the same rules. Tags: NFC, **case-sensitive**
(`dev` does not cover `Dev`). Limits: name 256
characters, 32 tags of 64, value 1 MiB, notes 64 KiB, token scope 128 items. A
value should preferably go through `--value-stdin` (or `--value -`) or hidden
input: `--value <v>` stays visible in `ps` and in shell history.

Conventions: `--json` everywhere, `--copy` for the clipboard, masking by default,
stable exit codes.

### 8.3 MCP

`hush mcp` starts an MCP server over stdio (JSON-RPC, one line per message).
Exposed tools:

| Tool | Description |
| --- | --- |
| `hush_status` | Access mode (token or requests), active grants, pending requests |
| `hush_list` | Secrets accessible **right now**: names, types, tags, never values |
| `hush_get_secret` | Value of a secret; without access, creates a request and waits for the decision |
| `hush_request_access` | Asks for a secret (`item`) or a tag (`tag`), with a justification |
| `hush_add_secret` | Proposes a new secret: a value, or a command whose output becomes the value and is not returned |
| `hush_list_grants` | The agent's requests since it started, granted accesses and remaining uses |

Names use `_` and not `.`: some tool APIs reject dots.

MCP is an **adapter**, not the core. It serves clients that cannot run a shell
command. An agent able to run `hush get --json` does not need MCP. The server
reads the default vault: a local one directly, a remote one over SSH with the paired
device. For a remote vault the server stays on this machine. An access request is
filed on the vault (`request.create`, `request.poll`: a paired device, no password,
no token, 20 pending at most), the human approves from here (`hush approve`, TUI)
or there, and the granted token comes back sealed for the requester's key, which
never leaves this machine. `hush_exec` runs its command here, never on the vault
machine. Running the server on the vault machine is still possible:
`ssh vps hush mcp`.

Declaring the server in an MCP client, for example Claude Code:

```bash
claude mcp add hush -- hush mcp
```

With `HUSH_TOKEN` in the server's environment, the agent token is used directly,
within its scope; outside the scope, the agent must give a reason to ask the
human.

### 8.4 Authorization flow

```
agent ──hush_get_secret(github, "deploy")──▶ hush mcp
                                               │  request 8b59a686, encrypted
                                               │  to the audit key
                                               ▼
                                 TUI (opens by itself) / hush pending
                                               │
                       human ──o or hush approve 8b59a686 --ttl 10m --uses 1
                                               │
                                 limited token, encrypted to the MCP
                                 server's ephemeral key + audit
                                               │
agent ◀──────────── value ─────────────────────┘
```

`hush approve` shows the request and asks before granting (in a script, `--yes` with the
`--digest` shown by `hush pending`).
The approval is bound to what was read: if the request or the requester's key
changes in the file in between, it is refused.

`hush review` goes through the pending requests one by one. With `hush window on`,
`hush mcp` opens it in a new terminal each time it files a request, never while it
waits for the answer. The setting is `approval_window` in `config.toml`, read again
at each request; `hush_status` reports it. The window handles the vault the server
reads, local or remote, on the machine where `hush mcp` runs.

- An **approval is an ordinary agent token**, limited to what was requested (one
  secret, or one tag): scope, quota, expiry, key destruction and revocation
  (`hush token revoke`) all come from tokens, and every use writes an audit
  entry.
- The MCP server draws an **ephemeral key pair** at startup, kept in memory. The
  granted token is encrypted to it: it can only be used by that process, not by
  another one reading the file.
- What is requested, and why, is encrypted to the **audit public key**: only the
  human, with the vault open, reads it. Secret names are not in the clear.
- Defaults: **10 minutes**, **1 use** for a secret, unlimited uses for a tag. A
  request with no answer expires after 10 minutes.
- Without a token or a granted access: **refused**. A vault unlocked by the
  human opens nothing to an agent: it has to ask.
- The agent waits for the decision (`wait_seconds`, 60 s by default, 600 at most),
  or receives "pending" and calls back later.
- The TUI only shows requests live for the machine's own vault (through the
  session daemon); for a remote vault: `hush pending --context vps`.
- **Proposed secrets** (`hush_add_secret`) follow the same path: encrypted to the audit
  key, answered in the TUI, `hush review`, `hush approve` or `hush deny`, and bound to
  what was read. Accepting asks for the master password like an approval. They live in
  their own table, so a version that does not know them cannot take them for access
  requests. They wait 24 hours, 10 at most.
- No `hush_get_totp` yet: it will come with TOTP codes.

### 8.5 Session

- `unlock` starts a **local session daemon** and hands it the password; the
  daemon derives the VMK and keeps it **in memory only**.
- In exchange, the daemon hands back a **session token** (`hushs_…`), like
  `ssh-agent`: `eval "$(hush unlock)"` exports it into `HUSH_SESSION` for this
  shell (`--shell fish` for fish, `--shell powershell` for PowerShell; `hush lock` takes the same option). The TUI does not inherit it: it asks for the
  password and keeps its own session in memory.
- A session handed to a shell **cannot grant**: `approve`, `token.create`,
  `token.rotate`, `proposal.accept`, `proposal.reveal`, `audit.export`,
  `audit.prune` and `auto-lock` also carry the master password, checked by the daemon (and
  counted by the brute-force limiter). Only the TUI's session is exempt.
- **Without a session token, the daemon refuses** anything that touches secrets,
  even when unlocked: an agent launched elsewhere under the same account gets
  nothing. It needs an agent token. Limitation: a process launched from the shell
  that holds the session inherits the variable.
- The CLI never receives the key: it asks for operations over a Unix socket
  (`~/.hush/session.sock`, `0600`) and the daemon answers.
- `unlock` on an already-open vault re-checks the password before handing out a
  new session; `lock` invalidates all sessions.
- Auto-lock after inactivity: 15 min by default, adjustable at setup or in
  `[preferences]`, or through `HUSH_AUTO_LOCK` (takes precedence). `0` disables
  auto-lock; an unreadable value falls back to 15 min.
- `lock` zeroes the key and shuts the daemon down: no process holds a secret any
  more.
- The `~/.hush/` directory is `0700`, the vault `0600`.
- No VMK or derived key is ever written to disk.
- Future option: hardware key / passkey as a second factor at unlock.

---

## 9. Security and threat model

### Protected

- Secrets **at rest**, even if the vault file leaks.
- A lost or stolen PC that is **locked**.
- Backups, already encrypted.
- Unauthorized agent access: default deny.
- Unpaired remote access: single-use pairing code, then key.
- An agent's access beyond its scope: it only holds the keys of its items, never
  the VMK.
- Resurrection of an expired token from a backup: date checked on use.
- Traceability of accesses: log encrypted, chained and anchored under the VMK. An
  anchored entry cannot be modified, deleted or reordered without `hush audit` and
  `hush doctor` seeing it.
- Modifications to the file made outside Hush: items, trash, history (integrity
  seal) and unlock parameters (authenticated envelope).

### Not protected

- A compromised host with memory access while a session is unlocked.
- **An agent running under your account can write the vault file.** It obtains no
  secret outside its scope (token state authenticated under the VMK, schema 8),
  but it can exceed its quota or expiry to read what it already holds, until the
  next human operation. For a real boundary, run the agent under another account:
  see [THREAT-MODEL.md](../THREAT-MODEL.md).
- An agent that has been granted access: it can do what the access allows, for
  its duration.
- A process that holds the MCP server's memory (ephemeral key): it can use the
  accesses granted to that server.
- A weak or reused master password.
- The clipboard, shell logs, screenshots.
- Access metadata (times, volume), even though the contents are encrypted.
- Changing the master password does not change the VMK: whoever knew the old
  password **and** can write the file can put the old envelope back. After a
  password leak, restore a safe backup and rotate the secrets.
- A very old vault (v1 envelope) is sealed as it stands at its first unlock (trust
  on first use).
- Replacement of the **entire** file with an older copy: it is consistent with its
  own seal. Only an external reference could see it.
- Log entries **after the last anchor** (agent reads, failed attempts since the
  last human operation): whoever can write the file can erase them, or add fake
  ones, since the audit key is public. They are anchored at the next human
  operation.
- A pairing code stolen **before** use: it is only useful to someone who already
  has SSH access to the vault's account.
- A spoofed SSH server, if its host key was not checked: the vault fingerprint
  does not detect it.
- An unpaired machine that keeps its SSH key: `unpair` is not enough.
- An **autonomous token** plus the vault file: the secrets in its scope are
  readable without human intervention. That is the price of 24/7.
- A wrongly tagged token: `--tag dev` without `--type` can reach a `crypto_seed`
  tagged `dev`. The CLI warns at creation.

### Recommendations

- Full-disk encryption on the host machine.
- A long, unique master password.
- Short TTLs by default; approval per use rather than in bulk. A token lives 365
  days at most.
- A copied value is cleared from the clipboard after 30 s (adjustable at setup, in
  `[preferences]` or through `HUSH_CLIPBOARD_CLEAR`; 0 to disable) and when the
  TUI exits. The CLI has no such timer: `hush get --copy` copies without clearing
  it, and `hush get` refuses a value with terminal control characters on a real
  terminal (use `--copy` or a redirect).
- The TUI forgets a remote vault's password after `HUSH_AUTO_LOCK` seconds of
  inactivity (15 min by default).
- Never store the recovery key on the same machine as the vault.
- Periodically check that a backup really restores.
- Check the SSH host key at the first connection, then compare the vault
  fingerprint at the first pairing.
- After `unpair`, also remove the SSH key of the machine concerned.
- Short tokens, minimal scope, revocation as soon as an agent is no longer used.

---

## 10. Recovery and backups

There is no magic: two things must survive the loss of the PC.

1. **The vault file**, already encrypted, hence safe to copy.
2. **A key to open it**: master password or recovery key.

The master password is never stored, hence never recovered. The **recovery key**
(24 BIP39 words, shown only once at `init`) is the intended escape hatch.

### The recovery kit

- The recovery key, on paper, off the machine.
- An encrypted backup (`hush backup`), ideally somewhere else.
- The restore procedure, written down and tested.

### Scenarios

| Situation | Outcome |
| --- | --- |
| Dead disk, up-to-date backup | `restore-backup`, then a new master password |
| PC stolen, vault locked | File unreadable; restore elsewhere; rotate if in doubt |
| PC stolen, session open | Treat the secrets as exposed and rotate them |
| Forgotten password, recovery key available | `hush recover`, then a new password |
| Recovery key exposed or used | `hush recovery-key`: the old words are worthless |
| Password to change | `hush passwd` (the current password is required) |
| Forgotten password and lost key | **Data permanently lost** |
| Recovery key alone, without the file | **Nothing to recover** |
| Lost paired device | `hush unpair <id>`; the vault stays intact |

### Mechanics

- `hush recover`: asks for the 24 words (no echo), opens the vault with them, then
  sets a new master password. `--new-recovery-key` also replaces the recovery key.
  Outside a terminal: words on stdin, new password in `HUSH_NEW_PASSWORD`.
- `hush passwd` and `recovery-key` only re-wrap the relevant VMK envelope: no
  secret is rewritten. `passwd` also renews the Argon2id salt and applies the
  current default parameters.
- These three commands are run on the machine that holds the vault.
- `hush backup [file]`: copy of the vault (default: `~/.hush/backups/`). The file
  is already encrypted: the copy opens with the password in force at the time of
  the backup, or with the recovery key. The snapshot is made by `VACUUM INTO`,
  consistent even if an agent writes at the same moment, then **re-read
  immediately** with the VMK: seal, every item and every version, log. A copy that
  cannot be re-read is deleted. Hush warns if it is on the same disk as the vault.
- `hush backup verify <file>`: re-reads a backup with its password, on a temporary
  copy; the file is not modified.
- `hush backup auto`: the copy a timer can make with no password. The vault is
  already encrypted, so `VACUUM INTO` reads it in `readonly` mode and writes a
  coherent snapshot; the copy is then checked as SQLite (structure, vault id,
  schema, size). It is **not** a cryptographic check — the seal needs the VMK,
  which a service account must not hold — so the report says `kind: "cold"` and
  `healthy: null` rather than `true`. Keeps 14 files by default (`--keep`,
  `HUSH_BACKUP_KEEP`), only ever removing files it named itself. Shipped with
  `contrib/systemd/hush-backup.{service,timer}`; see [docs/DEPLOY.md](DEPLOY.md).
- `hush restore-backup <file>`: verifies the backup, closes the session, keeps the
  current vault alongside (`vault.db.avant-restauration-…`), then replaces it.
  Also works on a brand-new machine. The restore is recorded in the restored
  vault's log. A damaged vault is kept as it is under that name; while a delay is
  running after wrong passwords, nothing is replaced.
- After a restore, a token revoked **after** the backup becomes valid again: Hush
  lists the active tokens so they can be revoked.
- Forgotten password **and** lost vault: `restore-backup` requires the backup's
  password. Copy the file by hand to `~/.hush/vault.db`, then run `hush recover`
  with the recovery key.
- The workstation configuration (contexts, preferences) is not backed up: it holds
  no secret and is rebuilt with `hush connect`.

---

## 11. Parity with QVault

QVault is the web application whose DNA Hush inherits. Goal: recover **all** of its
useful features, in a different form.

> Status: secret types, tags, search in the TUI, history and trash are done.
> Generators, TOTP codes, the strength/reuse audit and QVault import are **not
> implemented yet** (see the roadmap).

### Carried over directly

- Secret types: passwords, links, notes, TOTP, crypto seeds, recovery codes
- Password and seed phrase generator (BIP39)
- Multiple vaults, folders, tags, favorites, search, history
- Trash with deferred purge
- Local strength and reuse audit
- Encrypted import/export, **import of `.qvault` backups**
- Encrypted vault, folder and tag names

### Transformed

| QVault | Hush |
| --- | --- |
| Accounts + verified email | Local identity, multi-user later |
| Web sessions | Unlock sessions with auto-lock |
| TOTP 2FA at login | Second factor at unlock (TOTP, passkey, hardware key) |
| Revocable extension token | Revocable paired devices + scope-limited agent tokens |
| PBKDF2 (600,000 iterations) | Argon2id for new vaults, legacy read-only |
| FR/EN interface | Localizable CLI messages |

### Dropped

Support page and affiliate links, SEO, `llms.txt`, sitemap, email verification,
Vercel deployment, server sessions. These are website needs, not local-vault
needs.

---

## 12. Roadmap

Each phase must be usable on its own.

### v0.1: the core

- [x] Single binary, `init`, `add` / `get` / `list`
- [x] Argon2id + AES-256-GCM encryption, BIP-39 recovery key
- [x] Basic types: password, note, token
- [x] Compiled binary (`bun build --compile`)
- [x] Crypto, vault and CLI tests
- [x] `unlock` / `lock` / `status`, session daemon, auto-lock
- [x] Session tests (locked refusal, auto-lock, shutdown)
- [x] `edit` / `rm` / `restore` / `purge`, versions and `rollback`
- [x] Schema migration (v1 → v2 without loss)
- [x] **Contexts**, `invite` / `connect`, remote access over SSH
- [x] Paired devices, revocation, verified fingerprint
- [x] **Autonomous agent tokens**: tag/type scope, TTL, quota, destruction on
  expiry, revocation, rotation
- [x] MCP server and authorization flow: encrypted requests, approval in the TUI
  or with `hush approve`, access = limited token
- [x] Audit log: encrypted to a public key, chained, anchored under the VMK;
  `hush audit`
- [x] **TUI**: list, search, detail, copy, edit, versions, trash, tokens,
  contexts and devices
- [x] Tests: sessions, default deny, approval, pairing
- [x] Guided first run in the TUI, two interface languages (fr/en)

### v0.2: agents at work

- [x] `exec`, `check`, `lend`, `whoami`, `get --wait`, token cleanup
- [x] Tighter token scopes and integrity seal
- [x] Automatic backups, audit log retention
- [x] New colours, and an experimental TUI built with OpenTUI

### v0.3: functional parity

- All types (TOTP, seeds, recovery codes, SSH, env)
- Generators, folders, tags, favorites, search, history, trash
- Encrypted metadata
- Strength/reuse audit
- Complete TUI (editing, generation, audit)

### v0.4: trust and portability

- ~~Verified backups, tested restore~~ — done ahead of schedule (`hush backup`,
  `restore-backup`)
- ~~`doctor`~~ — done
- `.qvault` import (not done yet)
- Hardening, security documentation, internal penetration tests

### v0.5: the other doors

- Graphical app (desktop and/or mobile)
- Chrome extension paired with the daemon
- Optional network access (tailnet, HTTPS) and a separate daemon, if SSH is no
  longer enough

### v0.6: pooling

- Extraction of a shared `crypto` / `vault` / `items` core with QVault
- Local multi-user if the need exists

---

## 13. Out of scope

- SaaS, managed hosting, cloud accounts
- Multi-device synchronization at first
- Sharing secrets between users
- Marketing, SEO, affiliate page
- Telemetry or analytics

---

## 14. Decisions made

| Date | Decision |
| --- | --- |
| 2026-11-03 | The product is **CLI-first**, not a web app |
| 2026-11-03 | It runs **at the user's place** (PC, homelab, VPS) |
| 2026-11-03 | Three doors in the long run: terminal, app, extension, plus the agent |
| 2026-11-03 | Agent access through **MCP or CLI** |
| 2026-11-03 | Two modes: **authorization** with limited scope, or a **session unlocked** by the master password |
| 2026-11-03 | **Default deny**: the agent reads nothing without a decision |
| 2026-11-03 | v0.1 limited to **CLI + agent** |
| 2026-11-03 | Parity target: **all useful QVault features** |
| 2026-11-04 | One binary, several vault **contexts** (local or remote) |
| 2026-11-04 | Remote access over **SSH** from v0.1, no network daemon |
| 2026-11-04 | **Pairing with a 12-word code**, single use; the address is typed once |
| 2026-11-04 | **TUI** as the default human interface, CLI for scripting |
| 2026-11-04 | MCP is an **optional adapter** on top of the CLI |
| 2026-11-04 | Decryption on the **vault side** in v0.1 |
| 2026-11-09 | License **AGPL-3.0-or-later** (code), CC BY 4.0 (docs), trademark reserved; DCO, no CLA |
| 2026-11-04 | An unlocked vault grants nothing to an agent without a grant |
| 2026-11-04 | **Mode B**: the agent token is a real key, it works without a human |
| 2026-11-04 | The token never receives the VMK: **partial keyring** of wrapped keys |
| 2026-11-04 | Token scope: **tag + type + TTL + quota** |
| 2026-11-04 | On expiry, wrapped keys are **deleted** (not merely refused) |
| 2026-11-05 | Unlocked daemon: access reserved to holders of a **session token** (ssh-agent style) |
| 2026-11-05 | Remote access: **password on every request**, operation allowlist |
| 2026-11-05 | **Random, renewable** content key per item; history under a separate key (schema 5) |
| 2026-11-05 | Encrypted token scope; VMK envelope v2 (authenticated parameters); **integrity seal** of the items |
| 2026-11-05 | **Audit log** encrypted to a public key (agents write without the VMK), chained, anchored under the VMK; `hush audit` |
| 2026-11-05 | **Backup** = copy of the encrypted vault, re-read immediately; restore that keeps the old vault |
| 2026-11-08 | **Authenticated token state** under the VMK (schema 8, seal v3): rotation never creates a right; `rm` revokes; "same account" threat model documented |
| 2026-11-06 | **MCP**: an approval creates a limited token, encrypted to the MCP server's ephemeral key; requests encrypted to the audit key |
| 2026-11-05 | The project becomes **Hush** (formerly ColdVault), **Braise** palette; compatibility with the old names |

## 15. Open questions

1. **Backups**: manual to external media, or automatic from the start?
2. **App**: native application (Tauri), or a web interface served by the daemon?
3. **Extension**: native messaging or localhost with origin checks?
4. **Multi-user**: never, or later?
5. **Shared core** with QVault: from v0.3 or after stabilization?
6. **CLI language**: English only, or FR/EN?
7. **Request notifications** outside the TUI: email, webhook, or polling only?

*Settled on 2026-11-04: delivery order (successive phases), remote access (SSH +
pairing), human interface (TUI first, graphical app in v0.5).*

---

## 16. Conventions

- Product name: **Hush**
- Binary name: `hush`
- Identity: "Shush" logo and Signal palette (black, white, yellow); files in `assets/brand/` (wordmark and
  symbol only)
- Data directory: `~/.hush/` (overridable with `HUSH_HOME`)
- Client configuration: `~/.hush/config.toml` (contexts, preferences)
- Backup format: `.hush`
- Former name: **ColdVault**. The `COLDVAULT_*` variables, the `~/.coldvault`
  directory and the `cv_…` tokens are still accepted; the internal `coldvault/…`
  encryption labels are protocol identifiers and do not change (changing them
  would make existing vaults unreadable)
- Pairing code: 12 words, single use, expires after 10 minutes
- Machine output: stable JSON, one line per object
- Exit codes: `0` success, `1` error, `2` authorization refused

---

## 17. References

- **QVault**: the original web application, same author, MIT license
- **Hermes Agent** (Nous Research): self-hosted agent, memory, skills, cron
- **OpenClaw**: self-hosted gateway between chat apps and agents
- **Model Context Protocol (MCP)**: tool protocol for agents
- **Claude Code, OpenCode, Codex CLI**: targeted terminal agents

---

## 18. License

- **Code**: [AGPL-3.0-or-later](../LICENSE). If you modify Hush and offer it as a
  network service, you publish your modifications.
- **Documentation**: CC BY 4.0.
- **Name and logo**: reserved, see [TRADEMARK.md](../TRADEMARK.md).
- Contributing: [CONTRIBUTING.md](../CONTRIBUTING.md) (DCO, no CLA). Reporting a
  vulnerability: [SECURITY.md](../SECURITY.md). Third-party components:
  [NOTICE](../NOTICE).

---

*Living document. It describes intent, not the state of the implementation.*
