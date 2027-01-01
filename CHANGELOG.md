# Changelog

All notable changes to Hush are documented here.
The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and the project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

Before `0.1.0`, Hush was named **ColdVault**. Those names survive only as protocol
identifiers, so existing vaults keep opening.

## [Unreleased]

## [0.3.4] — 2027-01-01

Security fixes, most of them against a program of your account that writes to the
vault file. After upgrading, run `hush lock` so that the new session daemon takes over,
and upgrade every machine that opens the same vault: once this version has opened it,
older ones report it as modified outside Hush.

### Upgrade notes

- `hush approve --yes` now requires `--digest`, shown by `hush pending`. Scripts that
  approve without reading must be updated.
- From a shell session, changing the auto-lock delay, revealing a proposed secret and
  `hush audit export` or `prune` ask for the master password. Scripts need
  `HUSH_PASSWORD`.
- A vault with no secret and no token that was never taken over counts as provisional: it
  asks for a password, gives a new recovery key and forgets its paired devices. Its
  marker may have been erased before this version.
- A quota token already rotated with an older version may hold secrets added after it was
  created, and nothing in the vault tells which. Revoke it and create a new one.

### Security

- The integrity seal (v6) also covers the audit public key, the audit-log anchor, the
  provisional marker, the recovery envelope and the answers to access requests. Each
  could be rewritten in the vault file while `hush doctor` still reported ok: to read
  new requests, hide deleted log entries, keep the installer's master key, break the 24
  recovery words, or put a denied request back to pending. A public key replaced before
  the upgrade is put back from the authenticated private key.
- While the session daemon is unlocked, `unlock` and owner checks require a password that
  opens the same master key. Replacing its envelope in the file used to give a session
  that can grant access.
- Revoking or expiring a token renews the keys of everything its scope covers, trash
  included, even if its key list was erased or the vault file modified outside Hush. The
  modification is still reported.
- Rotating a quota token no longer gives it the secrets added after it was created. A
  token from before 0.2.4 whose use count was missing stays refused, even if a count is
  written into the file later.
- Taking over a provisional vault removes the SQLite triggers, views and tables its
  installer may have left.
- `hush backup` and `hush audit export`, `prune` and `retention` refuse a vault modified
  outside Hush. They used to authenticate or delete log entries first.
- A forced recovery with a new recovery key, a denied request or an expired one no longer
  reseals a vault modified outside Hush.
- A backup, and the copy `hush restore-backup` keeps of the vault it replaces, no longer
  follow a symbolic link placed at their destination.
- `hush restore-backup` warns about the paired devices in the backup, which may have been
  unpaired since.
- On Linux, a command run by `hush exec` or `hush_exec` can no longer read the password,
  session or token of `hush` itself through `/proc`.
- `hush_add_secret` no longer returns the error output of a command that failed: it could
  contain the secret.
- A shell session can no longer turn auto-lock off, and wrong passwords no longer
  postpone it.
- A shell session can no longer reveal a proposed secret, nor export or prune the audit
  log, without the master password.
- `hush_exec` is off by default when only `SSH_TTY` tells that the session is over SSH.
- `hush get` refuses to print a value with a lone carriage return to a terminal: it could
  overwrite what the line shows. `--copy` and redirected output still work.
- The item name asked for with a token is shortened and cleaned before it enters the
  audit log.
- The new interface (`HUSH_TUI=next`) forgets new recovery words when the vault locks
  before you confirmed writing them down. The next unlock says so.

### Fixed

- A remote vault named after a built-in JavaScript property, such as `constructor`, is an
  unknown context instead of an unexpected error.

## [0.3.3] — 2026-12-28

Three security fixes for the secrets proposed by agents, added in 0.3.0, and for
remote vaults in the terminal interfaces. After upgrading, run `hush lock` so that the
new session daemon takes over, and upgrade the machine that holds a remote vault too.

### Security

- Accepting a proposed secret checks the vault's integrity first, like every other
  write. It used to reseal a file modified outside Hush, which hid the change from
  `hush doctor`, and to skip the pending key renewals.
- The terminal interfaces forget the master password of a remote vault again once the
  auto-lock delay has passed: polling for proposed secrets counted as activity.
- A proposed secret can be accepted from the terminal interfaces only once all of it has
  been on screen: a tag that gives existing tokens access to it could be cut off. Its
  type can no longer send control sequences to the terminal, `hush review` included.

## [0.3.2] — 2026-12-28

Security fixes for tokens, the audit log, backups and password attempts. After
upgrading, run `hush lock` so that the new session daemon takes over.

### Security

- `hush token rotate` refuses a token whose expiry or quota was changed outside Hush.
  It used to turn it into a valid token. The refused token also loses its access.
- A token created before 0.2.4 that has no use count in the vault file is no longer
  taken for unlimited on upgrade: the count may have been erased. It keeps its secrets,
  receives no new ones and cannot be rotated: create a new one. Vaults already upgraded
  are not changed: look in `hush token list` for unlimited tokens you do not expect.
- `hush backup verify`, `hush restore-backup` and the recovery key count their failed
  attempts on the vault's unlock limiter.
- `hush audit` no longer says `ok` when the vault's integrity seal is broken, for
  instance after the log and its key were erased together, and it reports entries
  slipped in before the start of the chain.
- An unpaired device can no longer write arbitrary text, or megabytes of it, to the
  audit log through the operation name or device identifier of a request.
- Backup copies are created with mode 0600. Other accounts could read them while they
  were being written, in a folder open to them.
- Taking over a provisional vault also unpairs every device paired before it.

### Fixed

- An unlock lock file that cannot be read no longer makes Hush spin at full CPU for
  ever: it waits, removes the lock if it is stale, then gives up (#70).
- `hush connect` and the terminal interface refuse an empty, invisible, too long or
  reserved (`local`) context name before using the pairing code. The name used to be
  saved, and every command then failed to load `config.toml` (#77).
- `hush audit --json` counts entries in `anchored` and `unanchored`: after a purge,
  `anchored` could exceed `total`. The number of the last covered entry is in
  `anchor_seq`.
- Two messages stayed in French in English: the symbolic link note of `hush doctor`
  and the "message too large" error of `hush mcp`.

## [0.3.1] — 2026-12-27

Two security fixes: `hush_exec` could return part of a secret when its output was cut,
and on Windows the wait after too many wrong passwords could be lifted. After
upgrading, run `hush lock` so that the new session daemon takes over.

### Security

- `hush_exec` no longer returns the start of a secret when the output is cut at the
  1 MiB capture limit or by the timeout: only whole copies were masked.
- Windows: unlocking is refused, with a message naming the file, when the file that
  counts password attempts stays blocked. It used to count as no failed attempts,
  which lifted the wait after too many wrong passwords (#73).

## [0.3.0] — 2026-12-27

Approve a request from a window that opens by itself, let agents propose new
secrets, and see what's new after an update. After upgrading, run `hush lock` so
that the new session daemon takes over.

### Added

- `hush window on`: `hush mcp` opens a terminal window when an agent asks for
  access, for a local or a remote vault. It asks for the master password, shows the
  request, and lets you approve, deny or postpone it. Off by default, see
  THREAT-MODEL.md (#59).
- `hush review` answers the pending requests one by one (#59).
- `hush_add_secret`: agents can propose a new secret, as a value or as a command whose
  output goes to the vault without being returned to them. It enters the vault only
  once you accept it, and never replaces an existing secret (#59).
- Terminal interfaces: the first opening after an update shows what's new in a few
  lines, with a button to the full changelog on the site and one to GitHub.
- Terminal interfaces: new on/off settings for the approval window, requests opening
  by themselves, the mouse and the what's-new panel, plus the animations in the
  experimental one. The classic one can also set the clipboard clearing.
- Classic TUI: the number of pending requests stays visible at the top.

## [0.2.6] — 2026-12-26

Hush now follows the chosen language everywhere, warns about a short master
password, and fixes a rollback that could duplicate a name. If `HUSH_LANG` is set,
it now decides the language of the terminal interfaces too.

### Changed

- `HUSH_LANG` now wins over the language saved in the settings, in the terminal
  interfaces too. It used to be the other way round there (#19).

### Added

- First launch: a master password under 12 characters is reported, and needs a
  second `Enter` (#44).
- `hush help` starts with `HUSH_LANG`, and lists the variables, commands and
  options it left out (#26).

### Fixed

- `hush rollback` is refused when the old version's name now belongs to another
  secret. It used to leave two secrets with the same name (#68).
- Commands use the language chosen in the settings or the first launch, not only
  `HUSH_LANG` (#19).
- Messages and labels that stayed in French in English: `hush use`, an unreadable
  config, a wrong recovery phrase, and several titles and labels of the classic
  TUI and of the diagnostics (#20, #37).
- TUI next: confirmations accept `y` as well as `o`, and show `y` in English (#45).
- TUI next: under the minimum terminal size, keys and pastes are ignored (only
  lock and quit work), so nothing can be confirmed blind (#61).
- Windows: unlocking tries again for a quarter of a second when the file that
  counts password attempts is busy, instead of failing at once.

### Documentation

- TESTING, DEPLOY, the French README, the translation notes and the backup unit
  match the program again (#25).

## [0.2.5] — 2026-12-26

Mostly fixes: mistyped options, backups, remote vaults, `hush_exec`, Windows and
the terminal interfaces. Some scripts need a change, see below. After upgrading,
run `hush lock` so that the new session daemon takes over.

### Changed

- **From an unlocked shell, `hush approve`, `hush token create`, `hush token
  rotate` and `hush lend` ask for the master password again** (or take it from
  `HUSH_PASSWORD`). A program started from that shell inherits `HUSH_SESSION`
  and could approve its own requests. Scripts that create tokens with only a
  session need `HUSH_PASSWORD`. Run `hush lock` after upgrading, so that the new
  session daemon takes over (#51).
- The terminal interface no longer opens with the session inherited from the
  shell: it asks for the master password (#51).
- `hush list --trash` lists the trash only. It used to list live secrets too,
  `--json` included: scripts that relied on that need a second `hush list` (#22).
- `hush daemon` with an unknown action and `hush unlock --shell` with an unknown
  shell exit with code 1 (#21, #27).

### Added

- Access requests show what the agent announced: the `hush_exec` command, or that
  it will read the value. It is shown as unverified, and it is covered by the
  approval (#52).
- `hush unlock` says not to start an agent from that shell, and `hush mcp` warns
  when `HUSH_SESSION` is in its environment (#51).

### Fixed

- **A mistyped option no longer creates a wider token.** Unknown options, a
  repeated option with two different values, `--flag=value` on a switch and, for
  `token create` and `approve`, extra words are refused. Scripts that passed an
  ignored option now fail with exit code 1 (#33).
- `token create` refuses an unknown or empty `--type` and an empty `--item`, and
  `token list` shows the whole scope, types included (#48).
- `edit --tag` with `--clear-tags` and `--value` with `--value-stdin` are refused
  instead of silently dropping one of the two (#49).
- A password or value piped with a CRLF line ending no longer keeps the carriage
  return. A vault created that way has a password that ends with one: change it
  once with `HUSH_PASSWORD=$'old\r' hush passwd`, or use `hush recover` (#17).
- `restore-backup` replaces a damaged vault, and no longer reports a failure after
  it has already replaced the vault (#12, #13).
- Classic TUI: a new recovery key stays on screen until you press `n`. Auto-lock,
  `Ctrl-L`, a held `Enter` or a paste no longer discard it (#29, #54).
- Classic TUI: `Ctrl`, `Shift` and function keys no longer act as `Esc` and
  discard the open form (#32).
- Both TUIs: the selection stays on the same secret when the list is reordered
  (#36).
- Remote commands ask for the master password when the server runs in English
  (#11).
- `hush audit` and `hush backup` no longer fail after 1.5 s on a large audit log,
  and a write that gets no answer in time is reported as possibly done (#14).
- `hush_exec`: the timeout and the output limit stop the whole process tree, and
  a subprocess that keeps the output open no longer hangs the call (#15).
- `token revoke`, `token rotate`, `unpair` and `audit prune` work with the local
  vault when the password is piped on stdin (#16).
- The Windows binary can start its session daemon (#18).
- `hush lock` accepts `--shell` and writes the line for fish or PowerShell. Under
  `eval` with no session running, it no longer prints a sentence the shell would
  try to execute (#21).
- `hush disconnect` and `hush daemon stop` honour `--json` (#27).
- Classic TUI: a new access request opens even after a postponed one was handled
  elsewhere (#30); `Enter` revokes a paired device, as the footer says (#39); the
  tab keys work from the Vaults screen (#40).
- Classic TUI: readable on a light terminal theme, the whole screen has its own
  background (#34); the new token form follows the focused field on a short
  terminal (#31); the first-launch introduction and two hints no longer run off
  the screen (#42, #43); a remote vault says it is loading instead of empty
  (#46); the end of a typed pairing code stays visible (#47).
- Both TUIs: long values and notes can be read in full, with `PgUp`/`PgDn` or
  the wheel on the secret page (#41).
- TUI next: the pending request indicator stays at 80 columns (#35), and long
  names end with `…` instead of being overwritten (#38).

### Documentation

- Threat model and README: what an agent inherits from an unlocked shell, what
  approving `hush_exec` really gives, and that a same-account process can replace
  the `hush` program (#51, #52, #53).

## [0.2.4] — 2026-12-25

A security release. Update every machine that uses the vault, the server and the
paired ones alike: an older client can no longer approve access requests.

**If a vault was created with `hush init --provisional` and 0.2.3 or earlier**,
whoever installed it may have kept a copy that still gives them its master key,
and `hush passwd` does not change that. Create a new vault (`hush init`) and
replace the secrets at their source.

### Security

- Taking over a provisional vault only re-wrapped the master key, so the
  installer, with a copy of the file, could read every secret added later.
  Choosing the owner's password now creates a new master key, audit key and
  recovery key.
- A token that had used up its quota could be given new keys again after its
  count was rewritten in the vault file. A token with a use quota no longer
  receives any key after its creation: secrets added later under its tags are
  not given to it. A count raised above the grant destroys the token.
- An access request could be replaced in the file between the moment you read it
  and your approval, and a secret added under the requested tag in that time
  was granted without being shown. The approval is now bound to the content, the
  requester's key and the secrets it would open; `hush approve` shows the
  request and asks first (`--yes` in a script).
- Exporting then pruning the audit log could turn a tampered log into an intact
  one, the archive was not compared with the entries, and a back-dated entry
  could move the base point past entries that were kept.
- Password attempts started together all passed the unlock delay.
- The experimental TUI (`HUSH_TUI=next`) never auto-locked while open, and
  reading access requests postponed the daemon's auto-lock.
- Classic TUI: a pasted newline acted as Enter, so a multi-line key spilled into
  other fields in clear and only its first line was saved. The secret value is
  now masked while typing, and the mask no longer reveals its length. Typing or
  pasting `t`, `c`, `p`, `a`, `s` or `?` in the search field no longer switches
  tabs.
- `HUSH_NEW_PASSWORD` was passed to the commands run by `hush exec`.
- `hush audit export` overwrote an existing file and kept its permissions. It now
  needs `--force`, and writes `0600`.
- A token could not be revoked while the vault was reported as tampered, and a
  damaged token scope blocked the whole vault.

### Fixed

- With a remote vault selected (`hush use`, or `--context`), `hush token …`,
  `invite`, `clients` and `unpair` acted on the vault of this machine and
  reported success. They now act on the remote vault. `hush audit retention`
  now refuses, like `audit export` and `audit prune`: run it on the vault's
  machine. If you ran `token revoke` or `unpair` against a remote vault with
  0.2.3 or earlier, check it there: it may not have been done.
- New TUI (`HUSH_TUI=next`): choosing your password on a provisional vault
  replaced the recovery key without showing the 24 new words. They are now shown
  until you confirm you wrote them down, and choosing a password is required at
  the first sign-in. If you did this with 0.2.3 or earlier, you have no known recovery key:
  run `hush recovery-key`.
- TUI: on a locked vault, the recovery, password, recovery key and diagnostic
  forms closed at the first key typed, as did the vault pairing, creation and
  removal dialogs. The new recovery key shown after a recovery now stays on
  screen until you close it.

## [0.2.3] — 2026-12-22

### Fixed

- `hush <command> --help` now prints the help instead of running the command.
  Before, `hush init --help` created a vault and `hush passwd --help` asked for
  a password.
- `hush init` printed the French word « empreinte » in English; it now says
  « fingerprint » (also for `hush init --provisional`).

## [0.2.2] — 2026-12-20

The first release built from the public repository, so the binary carries a
build provenance attestation (`gh attestation verify`), which 0.2.0 could not
have. 0.2.1 was prepared but never published: its changes are part of this
release. The repository's earlier history was not carried over. Upgrading from
0.2.0 needs no step; from 0.1.0, read the 0.2.0 section of CHANGELOG.md first
(back up the vault before upgrading).

### Added

- `hush init --provisional`: an agent can set the vault up with a simple password
  (`HUSH_PASSWORD`, or three random words printed back). The vault refuses writes
  until its owner chooses their own password; the TUI asks for it at the first
  sign-in, and the recovery key is created then, so the installer never sees it.
  `hush passwd` does the same on the command line, and `hush status` flags a
  provisional vault.
- TUI: when a vault of this machine and at least one remote vault exist, `hush`
  opens on a start page to choose which one to open (arrows or 1–9, `n` to
  link another). It is skipped with `--context` or `HUSH_PASSWORD`. The choice
  applies to that session only: the default vault, which `hush get`, `hush exec`
  and the MCP server use, changes only with `hush use <name>`.
- TUI: a welcome after the first vault is created, which offers to make a first
  agent token (Enter) or to do it later from Tokens.
- `llms.txt`: how an agent asks for a secret, in the llmstxt.org format.

- Remote vaults: calls share one SSH connection kept open for 60 s instead of
  opening a new one each time. Over a 175 ms link, a call drops from 2–3 s to
  about 0.5 s. The socket lives in a private folder (`$XDG_RUNTIME_DIR/hush`, or
  a checked one in the temporary directory); the master password is not kept
  on it. `HUSH_SSH_REUSE=0` turns it off.

- Releases now carry a binary for Linux x64 and arm64, macOS arm64 and x64, and
  Windows x64, each built and tested on its own system. On Windows the session
  daemon works (the first runs failed on one call: reading the inode of a socket
  file is refused there), and the suite passes (14 tests that rely on POSIX features are skipped). Hush cannot check file
  permissions on Windows and `hush doctor` says so.
- `install.ps1`: install on Windows with
  `irm https://raw.githubusercontent.com/wave3k/hush/main/install.ps1 | iex`.
  Same checksum check as `install.sh`; it adds the install folder to the user
  PATH unless `HUSH_NO_MODIFY_PATH=1`.
- Install in one command on Linux and macOS: `curl -fsSL
  https://raw.githubusercontent.com/wave3k/hush/main/install.sh | sh`. It
  downloads the binary of the platform, checks it against `SHA256SUMS`, and
  installs it without sudo.
- A remote vault now works for agents, from your PC. `hush mcp` reads the default
  vault over SSH when it is on a server; access requests (`hush get --wait`,
  `hush exec --wait`, `hush_request_access`) are filed there and approved from your
  PC; `hush_exec` runs its command on your PC, never on the server. The server
  accepts `request.create` and `request.poll` from a paired device (no password,
  no token, 20 pending at most), and the granted token comes back sealed for the
  requester's key.
- MCP: a `hush_exec` tool runs a command with a secret and returns its exit code
  and output with the value masked, without handing the value to the agent. The
  server, `llms.txt` and the tool descriptions recommend it over
  `hush_get_secret`. Over SSH it is off unless `HUSH_MCP_EXEC=1` is set on the
  server, because it runs commands on the vault machine.
- The audit log can be exported to a JSON file: `hush audit --out audit.json`
  (the whole log, with `--since 7d`, `--until <date>`, `--force`), or `e` in the
  Audit tab. The file holds an integrity block, a summary and the entries
  oldest first, with no secret value, and is written 0600. `llms.txt` explains
  how an agent can audit it. Not to be confused with `hush audit export`, the
  retention archive that precedes a purge.
- Remote vaults can be renamed: `r` on the start page or in the Vaults tab, or
  `hush contexts rename <old> <new>`. The name is only a local label; the
  remote vault is untouched. The vault of this machine keeps `local`, which is an
  identifier.

### Fixed

- The first-run screens follow `HUSH_LANG=en` instead of starting in French.
- TUI forms: a value longer than its field shows its end, after a `…`, while
  you type (the cursor used to hide the `…`, so a long token looked cut off), and
  its start followed by `…` when the field is not selected.
- TUI: the Tags field of a secret, and the Tags and Items fields of a token, offer
  the existing ones with ← →; typing a new one, or `,` for another, still works.
- A token by tag never gave **sensitive** secrets (passwords, keys, API tokens,
  env, TOTP, recovery codes) without the human's consent, and nothing told the
  agent: `hush list` looked complete and `hush get` said only "no access". The
  token form now has a **Sensitive** option (like `--allow-sensitive`), `hush list`
  tells a token holder that sensitive secrets are not covered, and the refusal says
  what to ask for. The rule itself is unchanged.

## [0.2.0] — 2026-12-05

Vaults created with 0.1.0 open as they are: the schema does not change, and the
integrity seal and token tags are upgraded at the first unlock. Stop the running
daemon after installing (`hush daemon stop`).

**Take a backup before upgrading** (`hush backup before-0.2.0.db`). Once 0.2.0 has
opened a vault, 0.1.0 reports it as tampered with. To go back, reinstall 0.1.0 and
run `hush restore-backup before-0.2.0.db` with it; later changes are lost.

Still **not audited**.

### Security

- **Tag scopes no longer hand out sensitive secrets by themselves.** A token
  scoped by tag with no `--type` used to receive the key of every secret later
  tagged under it, including passwords, API tokens, SSH keys and seeds, with no
  further approval. Sensitive types now reach such a token only if it was created
  with `--allow-sensitive` (or an access request approved with it). A secret named
  with `--item`, or a token with an explicit `--type`, is a deliberate choice and
  is unaffected. Tokens created before this change keep the access they had.
- **`hush lock` and `hush daemon stop` no longer report success when the daemon
  does not answer.** A daemon busy for more than 1.5 s was read as "no session" and
  the vault stayed unlocked. They now exit 1 and say the state is unknown.
- **`hush doctor --reseal` needs a typed answer.** `--yes` no longer re-seals a
  vault modified outside Hush; the word `reseal` must be typed at a terminal. The
  audit entry records the seal before and after.
- **Pending key rotations are covered by the integrity seal (v5).** Deleting them
  after a revocation, so that the revoked agent kept a working key, is now detected.
- **A forged token scope is no longer honoured.** A process able to write the
  vault file could erase a token's encrypted scope, write tags of its choosing
  in clear, and receive the keys of matching secrets at the next change. The
  scope is now part of the token's authentication tag.
- **The unlock rate limit survives a restart.** The failure count lived in the
  daemon's memory, so restarting it, or running the CLI outside a session,
  started over. It is now stored next to the vault, checked before Argon2id, and
  also covers the recovery key.

### Added

- **Experimental new TUI (`HUSH_TUI=next hush`)**, built with OpenTUI: lock
  screen; secrets with folders, search, add, edit, history, trash and purge;
  agent tokens with their remaining lifetime; the log as a timeline; paired
  devices; settings, password change and diagnostics; access requests over the
  current page. Short animations never block a key (`HUSH_MOTION=0` turns them
  off), and only changed cells are sent to the terminal. First launch, remote
  vaults, the recovery key and resealing stay in the classic TUI, which remains
  the default. The native library is copied into `~/.hush/lib` and checked at
  every launch instead of being unpacked in `/tmp`. Linux x64 only.
- **`hush exec --item <name> [--env VAR | --stdin] -- <command>`**: run a command
  with a secret in its environment or on its standard input. Hush never prints it
  or writes it to disk, and the command does not inherit `HUSH_TOKEN`,
  `HUSH_PASSWORD` or `HUSH_SESSION`. The command itself can still print what it
  receives.
- **`hush check <name> [--require repo,workflow]`**: ask GitHub whether a stored
  token is valid and which scopes it has, before using it. The value is sent to
  `api.github.com` only, and only if it looks like a GitHub token.
- **`hush lend`**: pick secrets or tags from a numbered list and get a short
  token (10 minutes, 3 uses by default). The scope comes from the selection, so
  it cannot be mistyped.
- **`hush get <name> --wait <seconds> [--reason …]`**: an agent without a token
  files an access request and blocks until the human approves, denies, or the
  time runs out (exit 2 in the last two cases).
- **`hush token revoke --for <agent>`** and **`hush token purge`** (remove
  revoked, expired and used-up tokens; old audit entries keep their id only).
- **`hush whoami`** (also `hush token info`): what the current `HUSH_TOKEN` covers
  (tags, items, types, expiry, uses left, secrets), without consuming a use. A
  refused read now says what the token does cover. Older tokens gain this after
  the next human operation.
- **Automatic backups** (`hush backup auto`): a copy a timer can make with no
  password, plus `contrib/systemd/hush-backup.{service,timer}`. The vault is
  already encrypted, so `VACUUM INTO` takes a coherent snapshot in `readonly`
  mode and the copy is checked as SQLite (structure, vault id, schema, size).
  It is explicitly **not** a cryptographic check — the seal needs the VMK, which
  a service account must not hold — hence `kind: "cold"` and `healthy: null` in
  the report. Rotation keeps 14 files by default and only removes files it named.
- **Audit log retention** (`hush audit retention` / `export` / `prune`): the log
  is chained and anchored, so deleting from its head broke both. Purging now
  leaves an authenticated **base point** (HMAC under the VMK over the last
  removed entry), and the chain is verified from there — a deleted, modified or
  moved base point is reported as tampering. Deletion always follows a verified
  archive, never precedes it.

### Changed

- **New colours, "Signal"**: black, white and yellow in the CLI, both TUIs and
  the terminal logo, replacing the warm "Braise" palette. Warnings are orange so
  they do not read as the yellow accent.
- **Tokens now last one hour by default** (CLI and TUI), instead of seven days.
  Pass `--ttl` for longer.
- **New item names cannot contain spaces**, on creation and rename; the error
  suggests a hyphenated name. Existing names keep working until renamed.
- CI runs `check-i18n.py`, so a missing translation fails the build.
- The Bun version is pinned (`.bun-version`, `engines`): 1.4.2 has a
  `bun:sqlite` regression that breaks the test suite.

### Fixed

- **A vault written by a newer Hush is now refused** before anything is
  changed, instead of being opened silently. Cold backups still work, and an
  older backup can still be restored over it.
- **The MCP server announces the same version as the CLI** instead of
  `0.1.0-dev`.
- **A wrong key derivation can no longer lock a vault.** Under heavy load,
  Argon2id has been seen to return a wrong key. `init`, `passwd` and recovery
  now derive the key twice and write nothing if the two differ; a refused
  password is derived once more before it is reported as incorrect.
- **A secret copied while locking or quitting no longer stays on the
  clipboard**: it is cleared as soon as the pending write lands.
- **`HUSH_LANG=en` is now English throughout**: many errors, usage lines, TUI
  dialogs and MCP replies were still in French, and the MCP tool descriptions
  and some table labels were translated before the language was set.
- **The audit log is usable at 56×15**: `maxRows` fell to 1 and the detail
  panel was never drawn (`bh >= 5` was always false), so the screen showed a
  single entry with no way to read its result. The detail gets a compact
  three-row box and the list keeps the rest; the filter label shortens to
  `· refus` instead of being cut mid-word.
- **The version history is ordered newest first**: `reverse()` showed the
  client's oldest-first list in the same order, so the selection started on v1
  while the current version sat at the bottom. `actuelle` is now placed before
  the changes column instead of on top of it at 56 columns.
- **Abbreviated tabs all have the same width**: `rootOf()` cut at the first
  vowel, producing labels of 5 to 7 cells (`Secr…`, `Jetons…`). They are now
  cut to a constant width, on a word boundary when one exists.
- **The audit CIBLE column names the object of an action**: actions with no
  secret (`unlock`, `token.create`, `backup`) showed `—`, which reads as missing
  data. They now show `coffre`, `jeton`, `sauvegarde`.
- **The filter is visible while typing**: the sidebar only showed it after
  validation, so during the search the only echo was a bar that used to be
  covered. It is shown for the whole edit.
- **The locked screen says one thing once**: the badge said `verrouillé`, then
  the panel title repeated it, then the message below. The panel now carries
  what the badge cannot — the context and the real secret count
  (`local · 12 secrets`) — instead of repeating the state.
- **The folder counter is no longer labelled `CONTEXTE`**: `1/10` counted
  folders (tags plus the trash) but sat on the context line, so the sidebar
  read `CONTEXTE 1/10` while the word meant the vault name. It moved to the
  folder band, and steps aside when a filter is displayed so it cannot write
  over `filtre : gi`.
- **No action without a target is announced**: an empty list still showed
  `↵ ouvrir`, `y copier`, `x corbeille`, and an empty device or token list
  showed `↵ révoquer`. The bar now builds only the actions that have a target,
  and `verrouiller` moved first so it survives the cut at 56 columns.
- **Long notes say how many lines are hidden**: the detail wrapped the note
  and silently kept only what fit. It now prints `… n lignes de plus`, and
  reserves that row so the counter cannot fall onto the action bar.
- **A short terminal no longer erases the item ID**: at 56×15 the `Notes …`
  marker was written on the ID line, which disappeared without a word. Once
  the note has no room, the value line carries `notes hors champ` instead, and
  every metadata field keeps its row.
- **The `g` key follows the reveal state**: the pill said `g révélé` whether
  the value was hidden or visible. It now reads `g révéler` or `g masquer`.
- **The capture harness no longer builds an impossible locked state**: the
  `05-locked` scene kept the item list while `unlocked` was false, which the
  real app never does (locking calls `clearData()`). That fixture is what made
  an earlier audit report a ghost inventory leak.
- **The token detail panel scrolls**: at 56×15 it showed three of seven fields
  and announced `… 4 de plus` with no way to reach them. `↑`/`↓` scroll the
  panel whenever it does not fit, with a gutter arrow for each direction, and
  the geometry comes from one exported `tokenPanel()` shared by the render and
  the key handler.
- **The detail action row never cuts a label**: at 56 columns the row ended
  mid-word (`h historiqu`) and `x corbeille` was unreachable. `esc retour` is
  now placed first and never truncated, a `+n` counter stays readable, and
  actions are ordered so the destructive one is not the first to be hidden.
- **`dimBehind()` blacks out every cell**: only cells holding a character were
  dimmed, so the action bars and the selection row — drawn as a background on
  spaces — survived as brown bands behind a modal or the locked screen. The
  characters are cleared too, so nothing stays in the buffer for a terminal
  with a different palette to reveal.
- **An altered vault is visibly altered**: `hush doctor` lines were all drawn
  in the same grey, including `intégrité altéré` and the unreadable-item
  counts. `doctorLines()` now returns a level per line, the modal title takes
  the worst one, and a bad line is red.
- **A locked vault no longer claims to be empty**: after locking, the list is
  empty because the data was cleared, and the empty-state said "aucun secret
  dans ce coffre". It now reports the real count from `status.items`
  ("3 secrets — déverrouille pour les voir") when the panel is not covering it.
- **TUI tabs answer the keyboard on every screen**: `t`/`c`/`p`/`a`/`s`/`?`
  were only wired in the main list and the contexts screen, so from the detail
  or the audit log the tab stayed drawn and clickable while its key did
  nothing. One `openTabForKey` now runs before the per-screen dispatch, and
  `handleMain` no longer duplicates it. In the contexts screen `a` still means
  "create a vault" — that local reading wins.
- **Every TUI action toast is translated**: 17 success messages were French
  template literals with no `t()` (`{name} ajouté`, `jeton {name} révoqué`,
  `coffre « {host} » appairé`…), so in English every completed action answered
  in French. They now go through `t()` with named placeholders and have
  dictionary entries, which also makes `check-i18n.py` able to see them.
- **Screen titles interpolate instead of building a key**: ``t(`${context} ·
  jetons d'agents`)`` passed the context as part of the lookup key, so no
  dictionary entry could ever match and the title stayed French. Now
  `t('{contexte} · jetons d\'agents', { contexte })`.
- **Detail and empty states are translated**: `Identifiant` and `Valeur` were
  literals, and `aucun jeton`, `n pour créer un jeton`, `aucun appareil
  appairé` and `journal vide` bypassed `t()`.
- **Token table headers no longer collide**: `USAGES` (right-aligned on 7)
  ended exactly on `ÉTAT`, so the header read `USAGESÉTAT` from 96 columns up.
- **TUI list columns no longer touch at 56 columns**: the type column took
  every cell up to the date, so `api_token` ran into the relative time
  (`api_tokenil y a 10 min`). The type now stops at the next separator that is
  actually drawn — tags when they fit, the date otherwise — the name margin is
  only trimmed when the type would not fit, and a scroll gutter separates the
  date from the `↓` marker. Verified at 56, 60, 64, 68, 72, 80, 96 and 120
  columns.
- **TUI search field is visible again**: the search bar was drawn at `H-2` and
  then overwritten by the preview box occupying the same row, so the typed
  filter never appeared. The preview moves up one row while filtering and the
  search line is painted last. Regression test at 56×15, 80×24 and 100×30.
- **TUI "token created" modal fits its box**: `attention : …` was written at
  `box.y + 8` while the key row sat at `box.y + h - 2`, which is the same line
  at 56×15 — the warning and `y copier` overwrote each other
  (`ytcopiern : aws-prod, ledger`). Every row is now derived from `box.h`, the
  warning always sits on its own row above the keys, and the expiry line is the
  first to go when space is short.
- **TUI list window**: the list reserved more rows than it drew, so past a
  screenful of `j` the selected secret was never rendered. One exported
  `listWindow()` now drives both the cursor clamp and the rendering (`End`,
  wheel and page keys included).
- **TUI modals fit their box**: every modal derives its rows from the real
  height and truncates with `… n de plus` instead of writing over its own
  buttons. The 24-word recovery key uses one column below 70 columns and is
  explicitly refused — with `↵` ignored — when it cannot be shown in full; the
  12-word pairing code fits at 56 × 15.
- **TUI locking really clears**: manual lock and auto-lock erase the terminal
  scrollback (`\x1b[2J\x1b[3J\x1b[H`) and flush the clipboard. When the
  clipboard tool is unavailable, the toast says the copied value may still be
  there instead of promising an erasure.
- **TUI locking closes secret-bearing modals**: `clearData()` now closes every
  modal except the unlock prompt and zeroes its fields (form value, token, key
  words, passwords), and resets `revealed`.
- **TUI tabs no longer vanish**: below their full width they abbreviate, keep
  the active tab visible, and show `‹ n` / `› n` counters for hidden ones.
- **English interface**: settings labels, token form fields and the "unlimited"
  quota were translated once at module load, before `HUSH_LANG` was read, so
  they stayed French in English. They are now translated when displayed.
- Token status is compared to the French domain literal (via `isRevoked()`), not
  to the translated label: revoking or rotating an already-revoked token now
  behaves the same in English and French.
- **TUI request approval is no longer blind**: `allowSensitive` is no longer
  hard-coded. The request is re-read just before `o` — a secret added between the
  display and the decision forces a second look — and approval is refused when
  the list of sensitive secrets does not fit on screen in full.
- **TUI ignores input below 56 × 15**: while the terminal only shows "Terminal
  too small", keys and pasted text no longer reach an undrawn modal, so a paste
  cannot approve or deny an access request.
- **`hush get --copy`**: the flag was declared and documented but never read. It
  now copies through the platform clipboard, writes nothing on stdout, and says
  the CLI copy is not cleared automatically. On a real terminal, a value with
  terminal control characters (ESC, BEL, C0/C1) is refused with a pointer to
  `--copy` or a redirect; pipes still receive the raw value.
- **TUI click zones are clipped to the canvas**: a long device or vault list
  declared invisible zones below the footer, so a click in empty space could
  target a row that was never drawn. `Canvas.zone()` now intersects with the
  screen, and the client/context/sidebar loops stop before the action bar.
- **TUI help is scrollable and fully translated below 96 columns**: at 56×15 the
  old section layout drew nothing at all. Narrow widths now use a scrolling
  column (`↑`/`↓`, page keys), the section titles and mouse labels go through
  `t()`, and the settings screen uses one word everywhere (`Réglages` /
  `Settings`) instead of mixing it with `paramètres`.
- **Token rotation no longer extends a token's life**: rebuilding the expiry
  from whole remaining seconds could add a few milliseconds. Rotation now
  reuses the exact previous expiry.
- **TUI hover works as documented**: `?1003h` is enabled instead of
  button-motion-only `?1002h`, and the parser reads bit 32 as motion (real
  modifiers are bits 4/8/16). Moving the mouse lights the target under the
  cursor without clicking; leaving it clears the highlight.
- **First `TuiApp` behavioural tests**: with the terminal size injected, input
  below 56 × 15 is ignored instead of filling an undrawn modal, and a motion
  event updates hover without acting.
- **TUI polish on narrow and wide screens**: the action bar measures every
  action and shows `… +n` instead of silently dropping the ones that do not
  fit; token, device and context tables compute their columns from the width,
  keep the right border, right-align usage counts and translate their headers
  and token detail labels; settings scroll around the selected item with a
  `n/6` counter and `↑`/`↓`; password fields get a real frame when there is
  room and an underline plus cursor when there is not; confirmations use
  `modalKeys` and derive their height from the message; notices no longer
  reserve empty rows; the detail screen reserves the shortcut column before
  truncating a value and puts the primary pills first; toasts are framed above
  the preview; the too-small terminal screen is framed and centered; the busy
  indicator says `chargement…`; the search count is singular/plural correct
  and empty/no-result states say the same thing in the list and the preview.
  The capture fixture also keeps its toasts alive long enough for the PNG.
- **TUI cell width, plurals and safety text**: the canvas measures grapheme
  clusters in terminal cells (CJK/emoji 2, combining marks 0), truncates wide
  text without splitting a glyph, and clears both halves when a wide cell is
  overwritten; the audit header, request modal and token-created modal use real
  singular/plural; onboarding safety warnings wrap at 56 columns; the modal
  backdrop is dimmed below 2:1.
- **Security P1s from the TUI audit**: sensitive requests now cover passwords,
  API tokens, `env` and TOTP seeds as well as keys, seeds and recovery codes;
  names and requesters reject `Default_Ignorable_Code_Point`, interlinear
  annotations, NFKC compatibility forms and Latin/Cyrillic/Greek mixes; request
  targets use the same rules and the modal title carries the request id;
  `hush status` sanitizes a remote vault path; `audit.export` stays 0600 and is
  now journaled; an external SIGINT or uncaught error restores the terminal;
  Ctrl-L locks from any modal; the normal screen is cleared on exit even when
  `?1049` is ignored; the daemon no longer inherits `HUSH_PASSWORD` or
  `COLDVAULT_PASSWORD`.
- **TUI auto-lock setting actually applies**: `Réglages → Appliquer maintenant`
  now sends a session-authenticated `auto-lock` operation to the running daemon,
  which updates the live timer, journals the change and persists it in
  `config.toml`. The previous path restarted the daemon and could race with its
  shutdown (or refuse when the password was no longer in memory), so the old
  value often came back. No lock/unlock is needed anymore.
- **Residual TUI P0s from the regenerated visual report**: the folder, context,
  device and token lists are windowed around the selection (no more selected
  but invisible rows), with counters and scroll arrows; the audit header shows
  `n/total` and its list has arrows; the main list carries a `▎` marker; the
  action bar prioritizes `^l`/help and makes the `… +n` counter clickable; token
  details paginate with `… n de plus` and keep `EXPIRE` at 80 columns; hidden
  detail actions get `…`; hidden notes say `Notes …`; the invite intro is
  truncated; the frame junctions, the 256-color palette and the selected audit
  glyph were corrected.
- **Remaining TUI P1s and quick P2s**: modals black out the backdrop instead of
  leaving ghost letters/bands; the locked panel names the context, drops the lit
  tabs and pins `q`; `modalKeys` pins `esc` at the right and marks hidden keys;
  the validated filter is shown in the sidebar; busy shows its label at 56;
  modals no longer start on the header rule; help shows `n/total`; the audit
  table uses the full width; the action bar highlights `q`; confirmations show
  three keys; the created-token expiry date is not cut; the welcome subtitle
  fits; dead `faded`/`TYPE_COLOR` removed.
- **TUI P1.4/P1.6/P1.8**: a dedicated title row now carries the context and
  screen (`HEADER_ROWS = 4`); token rows stack scope and uses on a second row at
  72–95 columns (80 included), while `EXPIRE` stays on the first; the locked
  panel redraws a readable `verrouillé` badge after dimming. The extra title row
  forced compact onboarding, detail and settings layouts at 56×15 so fields,
  warnings and the selected value stay inside the frame.
- **Remaining TUI P2s (15 of them)**: `doctor` uses real plurals instead of
  `(s)`; client rows stack the device id on a second row and remove the blank
  between label and date; the passwd modal frames correctly at 56×15; empty and
  filtering states no longer leave five blank rows; the fingerprint column keeps
  its separators; the notice keeps a blank row before its keys; the onboarding
  recovery step has keys; truncation cuts on `·`/`_`/`; the action bar grid is
  language-independent at ≥80 columns; settings infos leave the list.
- **Settings → Language and French typography**: the TUI settings screen now
  toggles FR/EN live, persists `preferences.lang`, and keeps working while the
  vault is locked. French text gets non-breaking spaces before `: ; ? !`, inside
  `« »` and after `n°` centrally in `t()`, before interpolation.
- **CLI/TUI P2 residuals**: real plurals in `doctor`, CLI audit/backup/token
  output, the unlock limiter and audit details; curly apostrophes in TUI copy;
  NBSP in the filter/fingerprint/audit number; main table right edge aligned;
  tab labels abbreviated on the word root. All P2 residuals are now closed.
- **Security P2s from the TUI audit**: a tag request now defaults to one use
  and shows its own expiry; a stale secret-bearing modal is neither drawn nor
  fed keys while the vault is locked; context names go through `cleanName` at
  config load; the request reason in the audit is prefixed `déclaré :`; the
  reveal/copy exemption is documented; regression tests cover the 56 × 15
  long-reason modal, the locked form, `get --copy` and a trapped remote status.
- **Detail, audit and locked-screen polish**: the detail title carries its type,
  the actions are a single row with their keys (no duplicate shortcut line),
  the audit detail box is anchored at the bottom of the screen, and the locked
  panel uses the same `f clé de secours` label as the key bar.
- Hard-coded French in the TUI and the CLI help that never went through `t()`:
  the pairing and recovery modals, the empty-trash and no-result messages, the
  "terminal too small" notice, and the `--notes` / `--name` / `--yes` help lines.
- `check-i18n.py` only matched `t('…')`, silently ignoring `t("…")` and hiding
  five live messages; it now reads both.
- **`hush restore-backup` refuses to run while the daemon still holds the
  vault** instead of replacing the file under it, which could lose writes.
- **`hush audit` exits with an error on a tampered log**, so a script or timer
  no longer reads it as a success.

## [0.1.0] — 2026-11-21

First release. Feature-complete for the core: a vault, a CLI, a TUI, an MCP
server and agent tokens.

**Not audited.** The beta is closed for that reason, and the documentation asks
for fake secrets only. See [SECURITY.md](SECURITY.md) and
[THREAT-MODEL.md](THREAT-MODEL.md).

### Added

- **Vault**: `init`, `unlock` / `lock` / `status`, a session daemon (ssh-agent
  style) with auto-lock, Argon2id + AES-256-GCM, a BIP-39 recovery key, master
  password change and forgotten-password recovery.
- **Secrets**: full CRUD with versions, a trash (`rm` / `restore` / `purge`),
  `history` and `rollback`, typed items and tags.
- **Contexts and pairing**: several vaults (local or over SSH), pairing with a
  12-word single-use code, a verified fingerprint, paired devices and revocation.
- **Agent tokens**: scope by tag, type or item, TTL, quota, destruction of the
  wrapped keys on expiry, revocation and rotation. An agent never holds the VMK,
  only the keys it was granted.
- **MCP server** over stdio, with default deny: an agent *asks*, the human
  approves in the TUI or with `hush approve`, and the approval creates a limited
  token encrypted to the server's ephemeral key.
- **Audit log**: encrypted to a public key, hash-chained, anchored under the VMK,
  with `hush audit` and its TUI screen.
- **Integrity seal** (`hush doctor`, `--reseal`), file permission checks and
  `--fix-permissions`.
- **Backups**: `hush backup` writes a verified copy and re-reads it immediately,
  `backup verify` and `restore-backup` keeps the vault it replaces.
- **TUI**: list, search, detail, copy, edit, versions, trash, tokens, contexts,
  devices, audit and settings — the default interface for a human.
- **Guided first run** in the TUI: welcome, what Hush does, what to know before
  creating a vault, then the vault, the recovery key and the settings.
- **Two interface languages**: French (default, and the reference) and English,
  chosen with `HUSH_LANG` or in the settings.
- **Single binary**: `bun build --compile`, no runtime needed on the target.

### Security

- Token state authenticated under the VMK (schema 8, seal v3): an injected token
  row is never honoured, and rotation never creates a right.
- Argon2id parameters read from the file are bounded, so a tampered copy cannot
  exhaust memory before the password is even checked.
- Names and tags normalized to NFC with no control, zero-width or bidi
  characters.

### Known limits

- **Not audited.** The closed beta asks for fake secrets only.
- Linux x64 only. macOS and ARM builds are planned.
- A single master password per vault, no multi-user.
- An agent running as the same Unix account can write the vault file: encryption
  stops it from reading what it was not granted, not from corrupting the rows.
  See [THREAT-MODEL.md](THREAT-MODEL.md); run the daemon under a dedicated
  account to make the boundary real.
- The interface is in French and English; the documentation is in English with a
  French README.
- Planned and **not** implemented yet: `search` and `totp` in the CLI,
  `generate`, `health` (strength and reuse audit), `.qvault` import.
