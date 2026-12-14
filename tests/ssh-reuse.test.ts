// SPDX-License-Identifier: AGPL-3.0-or-later
import { afterEach, describe, expect, test } from 'bun:test';
import { chmodSync, mkdtempSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { rpcTo, sshReuseOptions } from '../src/remote.ts';
import { WINDOWS } from './support/platform.ts';

const saved = { reuse: process.env.HUSH_SSH_REUSE, bin: process.env.HUSH_SSH_BIN };
afterEach(() => {
  if (saved.reuse === undefined) delete process.env.HUSH_SSH_REUSE;
  else process.env.HUSH_SSH_REUSE = saved.reuse;
  if (saved.bin === undefined) delete process.env.HUSH_SSH_BIN;
  else process.env.HUSH_SSH_BIN = saved.bin;
});

describe('connexion SSH réutilisée', () => {
  test.skipIf(WINDOWS)('options par défaut : maître partagé, socket dans un dossier privé', () => {
    delete process.env.HUSH_SSH_REUSE;
    const options = sshReuseOptions();
    expect(options).toContain('ControlMaster=auto');
    expect(options).toContain('ControlPersist=60');
    const path = options.find((option) => option.startsWith('ControlPath='))!;
    expect(path).toMatch(/\/cm-%C$/);
    const dir = path.slice('ControlPath='.length, -'/cm-%C'.length);
    expect(statSync(dir).mode & 0o077).toBe(0);
    // Un socket Unix tient dans ~104 caractères, avec le suffixe temporaire de ssh.
    expect(dir.length + 62).toBeLessThanOrEqual(104);
  });

  test('HUSH_SSH_REUSE=0 : une connexion par appel, comme avant', () => {
    process.env.HUSH_SSH_REUSE = '0';
    expect(sshReuseOptions()).toEqual([]);
  });

  test.skipIf(WINDOWS)('rpcTo passe les options avant « -- » et ne change pas le reste', async () => {
    delete process.env.HUSH_SSH_REUSE;
    const dir = mkdtempSync(join(tmpdir(), 'hush-ssh-test-'));
    const log = join(dir, 'args');
    const ssh = join(dir, 'ssh');
    writeFileSync(
      ssh,
      `#!/bin/sh
printf '%s\\n' "$@" > '${log}'
cat >/dev/null
printf '%s\\n' '{"ok":true,"data":1}'
`,
    );
    chmodSync(ssh, 0o755);
    process.env.HUSH_SSH_BIN = ssh;

    const reply = await rpcTo('fakehost', { op: 'status' });
    expect(reply.ok).toBe(true);

    const args = readFileSync(log, 'utf8').trim().split('\n');
    const sep = args.indexOf('--');
    expect(sep).toBeGreaterThan(0);
    expect(args.slice(sep)).toEqual(['--', 'fakehost', 'hush', '__rpc']);
    expect(args.slice(0, sep)).toContain('BatchMode=yes');
    expect(args.slice(0, sep)).toContain('ControlMaster=auto');
  });
});
