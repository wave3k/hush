# Deploying Hush as a service

Tested on **Ubuntu 24.04, systemd 255** on 2026-11-21, with the published
`hush-linux-x64` 0.1.0 binary.

The unit is in [`contrib/systemd/hush.service`](../contrib/systemd/hush.service).
This page records what was actually run, and what it proved.

## Setup

As root:

```bash
useradd --system --home-dir /var/lib/hush --shell /usr/sbin/nologin hush
install -d -m 0700 -o hush -g hush /var/lib/hush
sudo -u hush env HUSH_HOME=/var/lib/hush /usr/local/bin/hush init
install -m 0644 contrib/systemd/hush.service /etc/systemd/system/hush.service
systemctl daemon-reload && systemctl enable --now hush
```

The vault must exist before the first start. `hush init` prints the 24-word
recovery key **once**: write it down before going further.

Humans and agents reach the vault over SSH as the `hush` account, or with a
token. The socket is `0600` and belongs to `hush` on purpose.

## What the test run proved

| Check | Result |
| --- | --- |
| `systemd-analyze verify` | syntax OK (only complains that the binary is not installed yet) |
| `systemctl enable --now` | `active (running)`, no manual step |
| Socket | `/var/lib/hush/session.sock`, `srw------- hush hush` |
| Hardening applied | `ProtectSystem=strict`, `ProtectHome=yes`, `PrivateTmp=yes`, `NoNewPrivileges=yes`, `UMask=0077` |
| Process identity | `Uid: 993 993 993 993` (the service account) |
| CRUD through the daemon | `add`, `get`, `doctor` → integrity ok, items readable |
| `systemctl restart` | socket recreated, vault still readable |
| SIGKILL then start | daemon comes back, no orphan socket to clean |
| Clean stop (`hush daemon stop`) | `inactive`, `NRestarts=0` — `Restart=on-failure` does not resurrect it |
| No vault file | daemon still listens; `unlock` fails cleanly, nothing silent |

## The boundary, measured

An agent account (`agentbot`) against the service account:

```text
cat /var/lib/hush/vault.db      → Permission denied
echo x >> /var/lib/hush/vault.db → Permission denied
ls /var/lib/hush                → Permission denied
test -S /var/lib/hush/session.sock → Permission denied
```

This is the whole point of the unit: encryption stops an agent from reading what
it was not granted, and the **account boundary** stops it from writing the vault
file at all. See [THREAT-MODEL.md](../THREAT-MODEL.md).

## What was not tested

- A **full machine reboot**. The test host ran unrelated services; `restart`,
  `stop`/`start`, kill recovery and re-enable were covered instead. Nothing in the
  unit depends on boot order beyond `After=network.target`.
- systemd versions other than 255, and distributions other than Ubuntu 24.04.
- Fail2ban, monitoring, log rotation: none is configured here.

## Notes on the unit

- `Restart=on-failure`, not `always`: `hush daemon stop` must stay stopped.
- `StateDirectory=hush` creates `/var/lib/hush` in 0700 owned by the account, so a
  fresh unit file is self-sufficient even without the `install` step.
- `ReadWritePaths=/var/lib/hush` is redundant with `StateDirectory` under
  `ProtectSystem=strict` — verified harmless without it — and is kept so the unit
  still works if `StateDirectory` is ever dropped.
- If you change `HUSH_HOME`, change `StateDirectory` and `ReadWritePaths` too.

## Automatic backups

`hush-backup.timer` runs `hush backup auto` once a day at 03:17, with up to 30
minutes of jitter, and catches up after a missed run (`Persistent=true`).

```bash
install -m 0644 contrib/systemd/hush-backup.service /etc/systemd/system/
install -m 0644 contrib/systemd/hush-backup.timer   /etc/systemd/system/
systemctl daemon-reload && systemctl enable --now hush-backup.timer
systemctl list-timers hush-backup.timer
systemctl start hush-backup.service      # run it once now
journalctl -u hush-backup.service -n 20  # what the last run said
```

**What it is, exactly.** The vault is already encrypted at rest, so a copy of the
file needs no password. `VACUUM INTO` reads the vault in `readonly` mode and
writes a coherent snapshot even while the daemon is writing. The unit then checks
that the copy reopens as a healthy SQLite database, carries the vault's
identifier and schema, and has a plausible size.

**What it is not.** It is not a cryptographic verification. Checking the seal,
every item and the audit chain requires the vault master key, and a service
account holding that key permanently would defeat the purpose of the vault being
locked. That is why the report says `kind: "cold"` and `healthy: null` rather than
`true`. Run the full check by hand from time to time:

```bash
hush backup verify /var/lib/hush/backups/hush-20261125-031700.db
```

**Retention.** 14 files by default, oldest removed first. Only files named
exactly `hush-<date>-<time>.db` (or with the collision suffix) are candidates — a
file you renamed or a `vault.db.avant-restauration-…` is never touched.

**Keep a copy off the disk.** By default the backup lands in the vault's own
folder, on the same disk: a dead disk takes both. Point it elsewhere:

```bash
sudo install -d -m 0700 -o hush -g hush /mnt/external/hush
sudo systemctl edit hush-backup.service
# [Service]
# Environment=HUSH_BACKUP_DIR=/mnt/external/hush
# Environment=HUSH_BACKUP_KEEP=30
sudo systemctl restart hush-backup.timer
```

Then add `/mnt/external` to `ReadWritePaths=` in the service, or `ProtectSystem`
will refuse the write.

### Restoring a cold backup

A cold backup has not been verified, so `restore-backup` re-checks it with the
password before swapping anything — a truncated copy is refused, and the vault in
place is kept:

```bash
systemctl stop hush
sudo -u hush env HUSH_HOME=/var/lib/hush hush restore-backup /var/lib/hush/backups/hush-….db
systemctl start hush
```

`restore-backup` writes `vault.db.avant-restauration-<date>` first, so the vault
you replaced can be put back. Tokens that were revoked after the backup become
valid again: `hush token list`, then revoke what should stay dead.

## What was not tested

- A **full machine reboot**. The test host ran unrelated services; `restart`,
  `stop`/`start`, kill recovery and re-enable were covered instead. Nothing in the
  unit depends on boot order beyond `After=network.target`.
- systemd versions other than 255, and distributions other than Ubuntu 24.04.
- Fail2ban, monitoring, log rotation: none is configured here.
- The backup timer, end to end, on a host with an external disk. The command and
  the rotation are covered by `tests/backup-cold.test.ts` and
  `tests/backup.test.ts`; the unit syntax was checked with
  `systemd-analyze verify`.
