// SPDX-License-Identifier: AGPL-3.0-or-later
/** Renouveler un jeton à quota ne doit pas lui donner les secrets ajoutés ensuite. */
import { afterEach, describe, expect, test } from 'bun:test';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openDb } from '../src/db.ts';
import { checkIntegrity } from '../src/integrity.ts';
import { createToken, readWithToken, rotateToken } from '../src/tokens.ts';
import { addItem, initVault, unlockVault } from '../src/vault.ts';
import { removeDir } from './support/rm.ts';

const PASSWORD = 'correct horse battery staple';
const dirs: string[] = [];

afterEach(() => {
  for (const dir of dirs.splice(0)) removeDir(dir);
});

describe('renouvellement d’un jeton à quota', () => {
  test('ne lit pas un secret ajouté après la création', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'hush-rq-'));
    dirs.push(dir);
    const path = join(dir, 'vault.db');
    const db = openDb(path, { create: true });
    await initVault(db, path, PASSWORD);
    const ctx = await unlockVault(db, path, PASSWORD);
    addItem(ctx, { name: 'old-dev', type: 'note', value: 'OLD-VALUE', tags: ['dev'] });
    const { token, row } = createToken(ctx, {
      name: 'agent',
      tags: ['dev'],
      types: [],
      items: [],
      sensitiveOk: true,
      ttlSeconds: 3600,
      uses: 3,
    });
    addItem(ctx, { name: 'new-pass', type: 'password', value: 'NEW-SECRET', tags: ['dev'] });
    expect(() => readWithToken(db, token, { op: 'get', name: 'new-pass' })).toThrow();

    // L'agent écrit dans le fichier : il prétend détenir déjà le nouveau secret.
    db.query(
      "INSERT INTO token_keys (token_id, item_id, blob, mac) SELECT token_id, (SELECT id FROM items WHERE id != item_id), blob, mac FROM token_keys WHERE token_id = ?",
    ).run(row.id);

    const rotated = rotateToken(ctx, row.id);
    expect(rotated.items).toBe(1);
    expect(checkIntegrity(ctx)).toBe('ok');
    expect(() => readWithToken(db, rotated.token, { op: 'get', name: 'new-pass' })).toThrow();
    expect((readWithToken(db, rotated.token, { op: 'get', name: 'old-dev' }) as { value: string }).value).toBe('OLD-VALUE');
    db.close();
  });

  test('un jeton illimité continue de recevoir les secrets du tag', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'hush-ru-'));
    dirs.push(dir);
    const path = join(dir, 'vault.db');
    const db = openDb(path, { create: true });
    await initVault(db, path, PASSWORD);
    const ctx = await unlockVault(db, path, PASSWORD);
    addItem(ctx, { name: 'old-dev', type: 'note', value: 'OLD-VALUE', tags: ['dev'] });
    const { row } = createToken(ctx, {
      name: 'agent',
      tags: ['dev'],
      types: [],
      items: [],
      sensitiveOk: true,
      ttlSeconds: 3600,
      uses: null,
    });
    addItem(ctx, { name: 'new-pass', type: 'password', value: 'NEW-SECRET', tags: ['dev'] });
    const rotated = rotateToken(ctx, row.id);
    expect((readWithToken(db, rotated.token, { op: 'get', name: 'new-pass' }) as { value: string }).value).toBe('NEW-SECRET');
    db.close();
  });
});
