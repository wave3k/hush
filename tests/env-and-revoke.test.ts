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
import { getStoredItem, openDb } from '../src/db.ts';
import { childEnv } from '../src/exec.ts';
import { checkIntegrity } from '../src/integrity.ts';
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

  test('remettre le jeton et l’ancien sceau après une révocation sur coffre altéré ne relit plus', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'hush-revoke-restore-'));
    dirs.push(dir);
    const path = join(dir, 'vault.db');
    const db = openDb(path, { create: true });
    await initVault(db, path, PASSWORD);
    const ctx = await unlockVault(db, path, PASSWORD);
    addItem(ctx, { name: 'openai', type: 'note', value: 'avant', tags: [] });
    const created = createToken(ctx, {
      name: 'agent',
      tags: [],
      types: [],
      items: ['openai'],
      ttlSeconds: 3600,
      uses: 3,
    });

    const mac = db.query("SELECT value FROM meta WHERE key = 'integrity.mac'").get() as { value: Uint8Array };
    const tokenRow = db.query('SELECT * FROM tokens WHERE id = ?').get(created.row.id) as Record<string, unknown>;
    const keyRows = db.query('SELECT * FROM token_keys WHERE token_id = ?').all(created.row.id) as Array<
      Record<string, unknown>
    >;

    db.query("UPDATE meta SET value = ? WHERE key = 'integrity.mac'").run(new Uint8Array(32));
    expect(revokeAndRotate(ctx, created.row.id)).toBe(true);

    db.query('DELETE FROM pending_rotations').run();
    db.query('DELETE FROM tokens').run();
    db.query('DELETE FROM token_keys').run();
    const bind = (value: unknown) => value as string | number | bigint | Uint8Array | null;
    const tokenCols = Object.keys(tokenRow);
    db.query(`INSERT INTO tokens (${tokenCols.join(',')}) VALUES (${tokenCols.map(() => '?').join(',')})`).run(
      ...tokenCols.map((col) => bind(tokenRow[col])),
    );
    for (const key of keyRows) {
      const cols = Object.keys(key);
      db.query(`INSERT INTO token_keys (${cols.join(',')}) VALUES (${cols.map(() => '?').join(',')})`).run(
        ...cols.map((col) => bind(key[col])),
      );
    }
    db.query("UPDATE meta SET value = ? WHERE key = 'integrity.mac'").run(mac.value);

    expect(() => readWithToken(db, created.token, { op: 'get', name: 'openai' })).toThrow();
    db.close();
  });


  test('une altération sans rapport reste signalée, et un item illisible ne bloque ni la révocation ni les autres', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'hush-revoke-seal-'));
    dirs.push(dir);
    const path = join(dir, 'vault.db');
    const db = openDb(path, { create: true });
    await initVault(db, path, PASSWORD);
    const ctx = await unlockVault(db, path, PASSWORD);
    const good = addItem(ctx, { name: 'bon', type: 'note', value: 'v', tags: ['dev'] });
    const bad = addItem(ctx, { name: 'abime', type: 'note', value: 'v', tags: ['dev'] });
    const { row } = createToken(ctx, { name: 'agent', tags: ['dev'], types: [], items: [], ttlSeconds: 60, uses: null });
    const second = createToken(ctx, { name: 'autre', tags: ['dev'], types: [], items: [], ttlSeconds: 60, uses: null }).row.id;
    const wrapOf = (id: string) => Buffer.from(getStoredItem(db, id)!.keyWrap!).toString('hex');
    const before = wrapOf(good.id);
    db.query("UPDATE items SET payload = x'00' WHERE id = ?").run(bad.id);

    expect(revokeAndRotate(ctx, row.id)).toBe(true);
    expect(wrapOf(good.id)).not.toBe(before);
    expect(db.query('SELECT item_id FROM pending_rotations').all()).toEqual([{ item_id: bad.id }]);
    expect(checkIntegrity(ctx)).toBe('altéré');

    // Sceau effacé : il ne réapparaît pas non plus.
    db.query("DELETE FROM meta WHERE key = 'integrity.mac'").run();
    expect(revokeAndRotate(ctx, second)).toBe(true);
    expect(checkIntegrity(ctx)).toBe('absent');
    db.close();
  });
});
