<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="assets/brand/hush-logo-dark.png">
    <img src="assets/brand/hush-logo-light.png" alt="Hush" width="420">
  </picture>
</p>

<p align="center"><strong>The self-hosted secrets vault, built for humans and for their AI agents.</strong></p>

<p align="center">
  <a href="https://github.com/wave3k/hush/actions/workflows/ci.yml"><img alt="CI" src="https://github.com/wave3k/hush/actions/workflows/ci.yml/badge.svg"></a>
  <a href="https://github.com/wave3k/hush/releases/latest"><img alt="Latest release" src="https://img.shields.io/github/v/release/wave3k/hush"></a>
  <a href="LICENSE"><img alt="License: AGPL-3.0-or-later" src="https://img.shields.io/badge/license-AGPL--3.0--or--later-blue"></a>
</p>

<p align="center"><a href="README.fr.md">Version française</a></p>

Hush keeps your API keys, tokens, passwords and SSH keys in one encrypted file on
a machine you own: your PC, a homelab or a VPS. You drive it from the terminal.
AI agents such as Claude Code, OpenCode, Codex CLI, Hermes or OpenClaw get **only
what you grant, for as long as you grant it**, and every read is written to an
audit log. No cloud, no account with a third party, no telemetry.

> **Not audited.** Hush has not been through an external security review. Read
> [THREAT-MODEL.md](THREAT-MODEL.md) before trusting it with anything you could
> not rotate in an afternoon.

## Why

Agents that run on your machines need secrets, and those secrets end up in `.env`
files, shell history or pasted into a prompt. Password managers are built for a
human in front of a screen: they cannot say "this agent may read this one secret,
once, for ten minutes, and keep a record".

Hush is a vault that **answers** instead of one you open. By default an agent
sees nothing, not even a value:

```text
agent ── "I need github, to deploy" ──▶ Hush
                                          │  nothing is granted by default
                                          ▼
                        you approve, in the TUI or with `hush approve`
                                          │  scope: one secret · 10 minutes · 1 use
agent ◀────────────── value ──────────────┘  every use goes to the audit log
```

## What you get

- **Strong encryption at rest.** Argon2id and AES-256-GCM, with a 24-word BIP-39
  recovery key. The master password never leaves the machine.
- **Typed secrets with history.** Passwords, API tokens, notes, SSH keys, seed
  phrases, env files; versions, rollback and a trash.
- **Two ways in for agents.** Access requests you approve one by one, and
  autonomous tokens scoped by tag and type, with a lifetime, a quota and
  revocation. A token only holds the keys of what it may read, never the master
  key.
- **`hush exec`.** Run a command with a secret in its environment or on its
  standard input, without printing it or writing it to disk.
- **An MCP server** for clients that cannot run a shell command (`hush mcp`).
- **An encrypted, chained audit log** of every read, refusals included.
- **A vault on a VPS, driven over SSH.** Pairing with a 12-word code; no port to
  open, no daemon exposed to the network.
- **Backups you can check.** Verified backups, automatic cold backups, restore,
  and `hush doctor` for integrity.
- **One binary.** CLI with `--json` everywhere, a full-screen TUI, French and
  English (`HUSH_LANG=en`).

## Install

One command. On Linux and macOS (x64 and arm64):

```bash
curl -fsSL https://raw.githubusercontent.com/wave3k/hush/main/install.sh | sh
```

On Windows (x64), in PowerShell:

```powershell
irm https://raw.githubusercontent.com/wave3k/hush/main/install.ps1 | iex
```

Both download the binary of your platform from the latest release and check it
against the release's `SHA256SUMS` before installing anything. The shell script
installs in `/usr/local/bin` (as root) or `~/.local/bin`; it never uses sudo and
never touches your shell files. The PowerShell script installs `hush.exe` in
`%LOCALAPPDATA%\Programs\Hush`, adds that folder to your user PATH (not the
machine PATH; `HUSH_NO_MODIFY_PATH=1` skips it) and never asks for administrator
rights. Read them first if you like: [install.sh](install.sh) and
[install.ps1](install.ps1). Pin a version with `HUSH_VERSION=0.3.4`, or choose the
folder with `HUSH_INSTALL_DIR`.

To check the download by hand instead: each release carries one binary per
platform (`hush-linux-x64`, `hush-linux-arm64`, `hush-darwin-arm64`,
`hush-darwin-x64`, `hush-windows-x64.exe`), a `SHA256SUMS` file, an SBOM and a build provenance
attestation. **Verify the download before installing it.** The example below is
for Linux x64; on macOS, use the matching name and `shasum -a 256 -c SHA256SUMS`;
on Windows, `Get-FileHash -Algorithm SHA256 hush-windows-x64.exe`.

**Windows is new in 0.2.2.** The test suite passes there (14 tests that rely on POSIX features are skipped), but Hush cannot
check file permissions on Windows (there are no 0600 bits; the folder of your user
profile is private by default, and `hush doctor` says it did not check), and the
remote-vault path over `ssh.exe` is covered by fewer tests than on Linux. Tell us
what you find.

```bash
VERSION=0.3.4
curl -fLO "https://github.com/wave3k/hush/releases/download/v$VERSION/hush-linux-x64"
curl -fLO "https://github.com/wave3k/hush/releases/download/v$VERSION/SHA256SUMS"
sha256sum -c SHA256SUMS                # must print: hush-linux-x64: OK
sudo install -m 0755 hush-linux-x64 /usr/local/bin/hush
hush version
```

The checksum only proves the file matches the release page. To check that this
repository's workflow built it, use the GitHub CLI (`gh auth login` first):

```bash
gh attestation verify hush-linux-x64 --repo wave3k/hush
```

Or from source (needs [Bun](https://bun.sh)):

```bash
git clone https://github.com/wave3k/hush.git
cd hush
bun install --frozen-lockfile
bun run build                       # → dist/hush, self-contained (embeds Bun)
sudo install -m 0755 dist/hush /usr/local/bin/hush
```

Upgrading from 0.1.0? Back up first and read the 0.2.0 section of the
[CHANGELOG](CHANGELOG.md).

## Quick start

```bash
hush                      # first run: guided setup (vault, password, recovery key)

hush add github --type api_token --tag dev      # the value is asked without echo
hush get github                                 # --copy puts it on the clipboard
hush list --tag dev

eval "$(hush unlock)"     # an in-memory session for this shell, like ssh-agent
eval "$(hush lock)"
```

**Do not start an agent from an unlocked shell.** The session lives in the
`HUSH_SESSION` environment variable, which every program started from that shell
inherits: the agent could read every secret, without a password. Creating or
rotating a token and approving a request still ask for the master password there.

Write the recovery key down and keep it **off** the machine that holds the vault.
For a throwaway vault while you try things, set `HUSH_HOME=/tmp/hush-test`.

### Let an agent set it up

An agent can install Hush and create the vault for you, with a password you
will replace at once:

```bash
HUSH_PASSWORD=simple hush init --provisional   # or without HUSH_PASSWORD: three random words are printed
```

Until you pick your own, the vault refuses every write, and no recovery key is
shown to anyone. Open `hush` and sign in with the provisional password: the TUI
immediately asks you to choose your password, then shows your recovery key once
(the one from the installation is replaced). The vault also gets a new master
key, so a copy kept by whoever installed it opens nothing you add afterwards.
`hush passwd` does the same from the command line.

### Give an agent access

```bash
# a short token: pick what the agent may read from a list
hush lend --for opencode

# or say it explicitly
hush token create --for claude-code --tag dev --type api_token --ttl 1h --uses 20
HUSH_TOKEN=hush_… hush get github --json

# use a secret without ever showing it
hush exec --item github --env GH_TOKEN -- gh api user

# let an agent that has no token ask, and wait for your decision
hush get github --wait 120 --reason "deploy"
```

For an MCP client, for example Claude Code:

```bash
claude mcp add hush -- hush mcp
```

The server offers `hush_exec` first, which runs a command with the secret and
does not hand the value back to the agent, and `hush_get_secret` for the cases
where the agent has to read it.

**Approving `hush_exec` amounts to giving the agent the secret.** The value is
masked in the output on a best-effort basis: a command that transforms it gets it
through. The approval request shows the command the agent announced; read it, but
it is not enforced, since the access granted is a token for the secret, not for
that command. Grant only what you would let the agent read.

Requests can also come to you: after `hush window on`, `hush mcp` opens a terminal
window for each new request, on Linux, macOS and Windows. It asks for the master
password, shows the request, and you approve, deny or leave it for later. It is off
by default, because another program of your account can draw a similar window; [the
threat model](THREAT-MODEL.md#the-approval-window) says what that means. `hush review`
asks the same questions in the terminal you are in.

Agents can also propose new secrets, with `hush_add_secret`: a key they just created,
or the output of a command such as `openssl rand -hex 32`, which then goes to the
vault without going through the agent. Nothing enters the vault until you accept it,
in the same places as an access request, and a proposal never replaces an existing
secret.

With a vault on a server as your default (`hush use vps`), `hush mcp` still runs
on your PC and reads that vault over SSH. The agent's access requests land on the
server, you approve them from your PC (`hush approve`, or the terminal interface),
and `hush_exec` runs its command on your PC, never on the server. The same goes
for `hush get --wait` and `hush exec --wait`. To run the MCP server on the server
itself (`ssh vps hush mcp`), `hush_exec` is off unless you set `HUSH_MCP_EXEC=1`
there, since it would run commands on the vault machine.

A token that is tagged and typed reaches only what matches, and sensitive types
(passwords, API tokens, SSH keys, seeds) never come from a tag alone unless you
say so with `--allow-sensitive`. Tokens last one hour unless you pass `--ttl`.

### Put the vault on a server

```bash
# on the VPS
hush init
hush invite               # a 12-word code, valid for 10 minutes

# on your machine
hush connect me@vps vps   # paste the code, compare the fingerprint
hush use vps              # `hush use local` to come back
```

The client runs `ssh <host> hush __rpc`: connect once by hand to check the host
key, and use an SSH key (no password prompts). To keep agents on the server away
from the vault file, run the daemon under its own account: see
[docs/DEPLOY.md](docs/DEPLOY.md).

## Security at a glance

**Protected:** secrets at rest even if the vault file leaks; a locked lost PC;
agents beyond their scope (default deny, per-token keys); resurrection of an
expired token from a backup; tampering with the file outside Hush (integrity
seal); the audit log (encrypted, chained, anchored).

**Not protected:** a compromised host while a session is unlocked; **an agent
running under your own account can write the vault file** (it still gets no
secret outside its scope, but run it under another account for a real boundary);
what an agent was granted, for as long as it was granted; an agent started from an
unlocked shell; an agent of your account that replaces the `hush` program or
shadows it to capture your password; a weak master password; the clipboard, shell
logs and screenshots.

The full list, with what each limit means in practice, is in
[THREAT-MODEL.md](THREAT-MODEL.md). To report a vulnerability, follow
[SECURITY.md](SECURITY.md) and do not open a public issue.

## Documentation

| | |
| --- | --- |
| [TESTING.md](TESTING.md) | A step-by-step walkthrough to try Hush at home |
| [llms.txt](llms.txt) | For AI agents: how to ask Hush for a secret, and the rules to follow |
| [docs/DEPLOY.md](docs/DEPLOY.md) | Running Hush as a service, with automatic backups |
| [THREAT-MODEL.md](THREAT-MODEL.md) | What Hush protects, and what it does not |
| [docs/DESIGN.md](docs/DESIGN.md) | Design notes: principles, keys, token and approval flows, roadmap |
| [docs/I18N.md](docs/I18N.md) | How translations work |
| [CHANGELOG.md](CHANGELOG.md) | What changed in each release |

## Status

Version **0.2**. The core works: encryption, vault, versions and trash, remote
access, agent tokens, MCP, audit log, backups. The new full-screen interface
(`HUSH_TUI=next hush`) is experimental; the classic one stays the default.

Next: more secret types (TOTP, generators), a strength and reuse audit, import
from QVault, then a desktop app and a browser extension. See the roadmap in
[docs/DESIGN.md](docs/DESIGN.md). Releases cover Linux and macOS (x64 and arm64) and Windows (x64).

## Contributing and license

Contributions are welcome: see [CONTRIBUTING.md](CONTRIBUTING.md) (DCO, no CLA).
Hush is licensed under [AGPL-3.0-or-later](LICENSE); the documentation under
CC BY 4.0. The name and the logo are reserved ([TRADEMARK.md](TRADEMARK.md)).
Third-party components are listed in [NOTICE](NOTICE).
