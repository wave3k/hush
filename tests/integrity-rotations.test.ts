// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * Les rotations en attente entrent dans le sceau : les effacer hors de Hush
 * laisserait un agent révoqué lire les valeurs écrites ensuite.
 */
import { afterEach, describe, expect, test } from 'bun:test';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { markRotation, openDb } from '../src/db.ts';
import { checkIntegrity, sealIntegrity } from '../src/integrity.ts';
import { maintainKeys } from '../src/tokens.ts';
import { addItem, initVault, unlockVault, type VaultContext } from '../src/vault.ts';
import { removeDir } from './support/rm.ts';

const PASSWORD = 'correct horse battery staple';
const dirs: string[] = [];

afterEach(() => {
  for (const dir of dirs.splice(0)) removeDir(dir);
});

async function setup(): Promise<{ ctx: VaultContext; itemId: string }> {
  const dir = mkdtempSync(join(tmpdir(), 'hush-rot-'));
  dirs.push(dir);
  const path = join(dir, 'vault.db');
  const db = openDb(path, { create: true });
  await initVault(db, path, PASSWORD);
  const ctx = await unlockVault(db, path, PASSWORD);
  const item = addItem(ctx, { name: 'k', type: 'note', value: 'v', tags: [] });
  return { ctx, itemId: item.id };
}

describe('rotations en attente et sceau', () => {
  test('effacer une rotation scellée est vu', async () => {
    const { ctx, itemId } = await setup();
    markRotation(ctx.db, itemId);
    sealIntegrity(ctx);
    expect(checkIntegrity(ctx)).toBe('ok');

    ctx.db.query('DELETE FROM pending_rotations').run();
    expect(checkIntegrity(ctx)).toBe('altéré');
  });

  test('une rotation ajoutée sans VMK (jeton expiré) ne casse pas le sceau', async () => {
    const { ctx, itemId } = await setup();
    markRotation(ctx.db, itemId);
    expect(checkIntegrity(ctx)).toBe('ok');
  });

  test('maintainKeys accomplit la rotation et rescelle : plus rien à signaler', async () => {
    const { ctx, itemId } = await setup();
    markRotation(ctx.db, itemId);
    sealIntegrity(ctx);

    expect(maintainKeys(ctx)).toBe(1);
    expect(checkIntegrity(ctx)).toBe('ok');
    expect(ctx.db.query('SELECT count(*) AS n FROM pending_rotations').get()).toEqual({ n: 0 });
  });

  test('une rotation scellée dont l’item a disparu n’est pas une altération', async () => {
    const { ctx, itemId } = await setup();
    markRotation(ctx.db, itemId);
    sealIntegrity(ctx);
    ctx.db.query('DELETE FROM pending_rotations').run();
    ctx.db.query('DELETE FROM item_versions WHERE item_id = ?').run(itemId);
    ctx.db.query('DELETE FROM items WHERE id = ?').run(itemId);
    // Le reste du contenu a changé : le sceau est altéré pour ces raisons-là, pas pour la rotation.
    sealIntegrity(ctx);
    expect(checkIntegrity(ctx)).toBe('ok');
  });
});
