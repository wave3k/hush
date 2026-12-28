// SPDX-License-Identifier: AGPL-3.0-or-later
/** Renouveler un jeton retouché dans le fichier en ferait un jeton authentique. */
import { afterEach, describe, expect, test } from 'bun:test';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openDb } from '../src/db.ts';
import { executeAdminOp } from '../src/ops.ts';
import { createToken, listTokensFull, readWithToken, rotateToken } from '../src/tokens.ts';
import { addItem, initVault, unlockVault } from '../src/vault.ts';
import { removeDir } from './support/rm.ts';

const PASSWORD = 'correct horse battery staple';
const dirs: string[] = [];

afterEach(() => {
  for (const dir of dirs.splice(0)) removeDir(dir);
});

describe('rotation d’un jeton modifié hors de Hush', () => {
  for (const [label, column, value, uses] of [
    ['échéance repoussée', 'expires_at', Date.now() + 365 * 86_400_000, null],
    ['quota relevé', 'uses_left', 1000, 1],
    ['quota effacé', 'uses_left', null, 1],
  ] as const) {
    test(label, async () => {
      const dir = mkdtempSync(join(tmpdir(), 'hush-rotate-'));
      dirs.push(dir);
      const path = join(dir, 'vault.db');
      const db = openDb(path, { create: true });
      await initVault(db, path, PASSWORD);
      const ctx = await unlockVault(db, path, PASSWORD);
      const { row } = createToken(ctx, { name: 'agent', tags: ['dev'], types: [], items: [], sensitiveOk: true, ttlSeconds: 3600, uses });
      db.query(`UPDATE tokens SET ${column} = ? WHERE id = ?`).run(value, row.id);

      expect(() => rotateToken(ctx, row.id)).toThrow();
      expect(listTokensFull(ctx)).toHaveLength(1);
      db.close();
    });

    test(`${label} : le refus lui retire aussi ses clés`, async () => {
      const dir = mkdtempSync(join(tmpdir(), 'hush-rotate-'));
      dirs.push(dir);
      const path = join(dir, 'vault.db');
      const db = openDb(path, { create: true });
      await initVault(db, path, PASSWORD);
      const ctx = await unlockVault(db, path, PASSWORD);
      addItem(ctx, { name: 'cle', type: 'note', value: 'v', tags: ['dev'] });
      const { row, token } = createToken(ctx, { name: 'agent', tags: ['dev'], types: [], items: [], sensitiveOk: true, ttlSeconds: 3600, uses });
      db.query(`UPDATE tokens SET ${column} = ? WHERE id = ?`).run(value, row.id);

      await expect(executeAdminOp(ctx, { op: 'token.rotate', id: row.id }, { kind: 'local' })).rejects.toThrow(/modifié hors de Hush/);
      expect(() => readWithToken(db, token, { op: 'get', name: 'cle' })).toThrow();
      db.close();
    });
  }
});
