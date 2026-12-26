# Contributing to Hush

Thanks for your interest. Hush protects secrets: changes are reviewed with care,
especially in `src/crypto.ts`, `src/tokens.ts`, `src/integrity.ts`,
`src/audit.ts`, `src/db.ts` and `src/requests.ts`.

## Before opening a pull request

Use the Bun version pinned in `.bun-version` (1.4.4 or later): Bun 1.4.2 has a
`bun:sqlite` regression that breaks most of the suite.

```bash
bun install --frozen-lockfile
bun run typecheck
bun test --timeout=60000
```

- A security or cryptography fix comes with a regression test (see
  `tests/security.test.ts`).
- No new dependency without discussion: the attack surface matters.
- No real secret in the repository, even in tests; fake data only.
- Documentation is written in English. The program's messages are written in
  French in the code and translated in `src/i18n.ts` (see [docs/I18N.md](docs/I18N.md));
  code and identifiers follow the rest of the repository.

## Vulnerabilities

Do not open a public issue for them: see [SECURITY.md](SECURITY.md).

## License and Developer Certificate of Origin (DCO)

The code is under **AGPL-3.0-or-later** (see `LICENSE`). Every commit carries a
`Signed-off-by: Name <email>` line (`git commit -s`), which certifies the
[Developer Certificate of Origin 1.1](https://developercertificate.org/): you
have the right to submit this code under the project's license. There is no CLA.

Every source file starts with `// SPDX-License-Identifier: AGPL-3.0-or-later`.
