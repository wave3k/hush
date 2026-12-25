// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * Deux garde-fous : aucun mot de passe du parent n'est transmis aux processus
 * fils, et un jeton se révoque même sur un coffre modifié hors de Hush.
 */
import { afterEach, describe, expect, test } from 'bun:test';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { brokerEnv } from '../src/broker/spawn.ts';
import { openDb } from '../src/db.ts';
import { childEnv } from '../src/exec.ts';
import { createToken, readWithToken, revokeAndRotate } from '../src/tokens.ts';
import { addItem, initVault, unlockVault } from '../src/vault.ts';
import { removeDir } from './support/rm.ts';

const PASSWORD = 'correct horse battery staple';
const dirs: string[] = [];

afterEach(() => {
  for (const dir of dirs.splice(0)) removeDir(dir);
});

describe('environnement des processus fils', () => {
  const parent = { PATH: '/bin', HUSH_PASSWORD: 'a', HUSH_NEW_PASSWORD: 'b', COLDVAULT_NEW_PASSWORD: 'c' };

  test('hush exec ne transmet aucun mot de passe', () => {
    expect(childEnv(parent)).toEqual({ PATH: '/bin' });
  });

  test('le démon n’en hérite d’aucun', () => {
    expect(brokerEnv(parent, '/x')).toEqual({ PATH: '/bin', HUSH_HOME: '/x' });
  });
});

describe('révocation sur un coffre altéré', () => {
  test('les clés du jeton sont détruites malgré le sceau rompu', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'hush-revoke-'));
    dirs.push(dir);
    const path = join(dir, 'vault.db');
    const db = openDb(path, { create: true });
    await initVault(db, path, PASSWORD);
    const ctx = await unlockVault(db, path, PASSWORD);
    addItem(ctx, { name: 'a', type: 'note', value: 'v', tags: ['dev'] });
    const { token, row } = createToken(ctx, { name: 'agent', tags: ['dev'], types: [], items: [], ttlSeconds: 60, uses: null });
    db.query('UPDATE items SET updated_at = updated_at + 1').run();

    expect(revokeAndRotate(ctx, row.id)).toBe(true);
    expect(() => readWithToken(db, token, { op: 'get', name: 'a' })).toThrow();
    expect(db.query('SELECT COUNT(*) AS n FROM token_keys').get()).toEqual({ n: 0 });
    db.close();
  });
});
