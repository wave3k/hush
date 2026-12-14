# Security policy

Hush is a secrets vault: a flaw matters more here than elsewhere.

## Reporting a vulnerability

**Do not post the flaw in a public issue or discussion.**

- Use the repository's private reporting (GitHub → *Security* → *Report a
  vulnerability*, that is, GitHub Security Advisories).
- Describe: the version (`hush doctor`), the steps to reproduce, the expected
  impact. A failing test is worth more than a long story. Never send a real
  secret.

- If private reporting is unavailable, open a public issue that says only that
  you have found a security problem and need a private channel. Put **no detail**
  in it: no version, no steps, no impact. A maintainer will answer there with a
  way to talk privately. No PGP key is published yet.

## What to expect

- Acknowledgement within 7 days.
- A first assessment (confirmed, not reproducible, out of scope) within 14 days.
- Fix and advisory published together, after agreeing on the disclosure date (90
  days at most by default). The reporter is credited if they wish.

## Scope

See [THREAT-MODEL.md](THREAT-MODEL.md): what Hush protects, and what it does not
(for example an agent running under the same account as the vault). Limits that
are already documented are not vulnerabilities, but a better defense is always
welcome.

## Supported versions

Before v1.0, only the latest published version receives fixes. Hush has not yet
been through an external audit.
