// SPDX-License-Identifier: AGPL-3.0-or-later
/** Ce que la TUI interroge seule ne doit pas retarder l'oubli du mot de passe distant. */
import { afterAll, describe, expect, test } from 'bun:test';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { upsertContext } from '../src/config.ts';
import { TuiClient } from '../src/tui/client.ts';
import { removeDir } from './support/rm.ts';

const home = mkdtempSync(join(tmpdir(), 'hush-remote-lock-'));
const previous = process.env.HUSH_SSH_BIN;
process.env.HUSH_SSH_BIN = '/bin/false';

afterAll(() => {
  if (previous === undefined) delete process.env.HUSH_SSH_BIN;
  else process.env.HUSH_SSH_BIN = previous;
  removeDir(home);
});

describe('coffre distant', () => {
  test('relire les demandes et les propositions ne compte pas comme une activité', async () => {
    upsertContext(home, { name: 'vps', target: 'ssh://vps', clientId: 'c', label: 'l', fingerprint: 'f' });
    const client = new TuiClient(home, 'vps');
    const inside = client as unknown as { password: string | null; lastActivity: number; autoLockSeconds: number };
    inside.autoLockSeconds = 60;

    for (const poll of [() => client.proposals(), () => client.requests(true)]) {
      inside.password = 'mot de passe';
      const before = Date.now() - 30_000;
      inside.lastActivity = before;
      await poll().catch(() => {});
      expect(inside.lastActivity).toBe(before);

      inside.lastActivity = Date.now() - 61_000;
      await poll().catch(() => {});
      expect(inside.password).toBeNull();
    }
  });

  test('ouvrir la file à la main compte, sans ranimer un mot de passe expiré', () => {
    const client = new TuiClient(home, 'vps');
    const inside = client as unknown as { password: string | null; lastActivity: number; autoLockSeconds: number };
    inside.autoLockSeconds = 60;
    inside.password = 'mot de passe';
    inside.lastActivity = Date.now() - 30_000;
    client.touch();
    expect(inside.password).not.toBeNull();
    expect(Date.now() - inside.lastActivity).toBeLessThan(5_000);
    inside.lastActivity = Date.now() - 61_000;
    client.touch();
    expect(inside.password).toBeNull();
  });
});
