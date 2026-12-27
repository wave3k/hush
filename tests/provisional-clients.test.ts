// SPDX-License-Identifier: AGPL-3.0-or-later
/** La reprise d'un coffre provisoire ne garde aucun appareil de l'installateur. */
import { afterEach, expect, test } from 'bun:test';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { removeDir } from './support/rm.ts';
import { insertClient, listClients, openDb } from '../src/db.ts';
import { initVault, setOwnerPassword, unlockVault } from '../src/vault.ts';

const dirs: string[] = [];

afterEach(() => {
  for (const dir of dirs.splice(0)) removeDir(dir);
});

test('les appareils appairés avant la reprise sont retirés', async () => {
  const home = mkdtempSync(join(tmpdir(), 'hush-prov-'));
  dirs.push(home);
  const path = join(home, 'vault.db');
  const db = openDb(path, { create: true });
  await initVault(db, path, 'mot de passe provisoire', { provisional: true });
  const ctx = await unlockVault(db, path, 'mot de passe provisoire');
  insertClient(db, { id: 'c1', label: 'installateur', fingerprint: null, pairedAt: Date.now(), lastSeenAt: null });

  await setOwnerPassword(ctx, 'correct horse battery staple');

  expect(listClients(db)).toEqual([]);
  db.close();
}, 60_000);
