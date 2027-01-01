// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * Le quota restant est écrit sans VMK, par l'agent lui-même : il ne peut pas
 * être authentifié. Un jeton à quota ne reçoit donc aucune clé après sa
 * création, et ne peut pas annoncer plus que ce qui a été accordé.
 */
import { afterEach, describe, expect, test } from 'bun:test';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { hkdf, seal, utf8 } from '../src/crypto.ts';
import { getToken, openDb } from '../src/db.ts';
import { checkIntegrity, sealIntegrityAt } from '../src/integrity.ts';
import { executeOp } from '../src/ops.ts';
import { createToken, getTokenFull, legacyLiveTagV3, maintainKeys, readWithToken, rotateToken } from '../src/tokens.ts';
import { addItem, initVault, unlockVault, type VaultContext } from '../src/vault.ts';
import { removeDir } from './support/rm.ts';

const PASSWORD = 'correct horse battery staple';
const dirs: string[] = [];

afterEach(() => {
  for (const dir of dirs.splice(0)) removeDir(dir);
});

async function setup(): Promise<{ ctx: VaultContext; path: string }> {
  const dir = mkdtempSync(join(tmpdir(), 'hush-quota-'));
  dirs.push(dir);
  const path = join(dir, 'vault.db');
  const db = openDb(path, { create: true });
  await initVault(db, path, PASSWORD);
  const ctx = await unlockVault(db, path, PASSWORD);
  addItem(ctx, { name: 'old', type: 'note', value: 'OLD', tags: ['dev'] });
  return { ctx, path };
}

const devToken = (ctx: VaultContext, uses: number | null) =>
  createToken(ctx, { name: 'agent', tags: ['dev'], types: [], items: [], sensitiveOk: true, ttlSeconds: 3600, uses });

const addLater = (ctx: VaultContext, name = 'later') =>
  executeOp(ctx, { op: 'add', options: { name, type: 'note', value: 'NEW', tags: ['dev'] } });

const read = (ctx: VaultContext, token: string, name: string) =>
  (readWithToken(ctx.db, token, { op: 'get', name }) as { value: string }).value;

const setUses = (ctx: VaultContext, id: string, uses: number | null) =>
  ctx.db.query('UPDATE tokens SET uses_left = ? WHERE id = ?').run(uses, id);

describe('quota d’un jeton', () => {
  test('un jeton épuisé puis « rechargé » ne reçoit pas les nouveaux secrets', async () => {
    const { ctx } = await setup();
    const { token, row } = devToken(ctx, 1);
    expect(read(ctx, token, 'old')).toBe('OLD');
    setUses(ctx, row.id, 1); // ce que ferait un agent qui écrit le fichier

    await addLater(ctx);

    expect(() => read(ctx, token, 'later')).toThrow();
    ctx.db.close();
  });

  for (const [label, forged] of [['relevé', 1000], ['effacé', null]] as const) {
    test(`un quota ${label} dans le fichier détruit le jeton`, async () => {
      const { ctx } = await setup();
      const { token, row } = devToken(ctx, 2);
      setUses(ctx, row.id, forged);

      await addLater(ctx);

      expect(() => read(ctx, token, 'later')).toThrow();
      expect(() => read(ctx, token, 'old')).toThrow();
      expect(checkIntegrity(ctx)).toBe('ok');
      ctx.db.close();
    });
  }

  test('un jeton sans quota garde son périmètre dynamique', async () => {
    const { ctx } = await setup();
    const { token } = devToken(ctx, null);
    await addLater(ctx);
    expect(read(ctx, token, 'later')).toBe('NEW');
    ctx.db.close();
  });

  test('un jeton antérieur : le quota restant est figé au premier déverrouillage', async () => {
    const { ctx, path } = await setup();
    const { row } = devToken(ctx, 3);
    // Périmètre sans le champ « uses », étiquette et sceau d'une version ancienne.
    const meta = { name: 'agent', tags: ['dev'], types: [], items: [], sensitiveOk: true };
    const key = hkdf(ctx.vmk, `coldvault/token-meta/v1:${ctx.meta.vaultId}`);
    const scope = seal(key, utf8(JSON.stringify(meta)), Buffer.from(`coldvault:token-meta:v1:${row.id}`));
    ctx.db.query('UPDATE tokens SET scope_enc = ?, uses_left = 2 WHERE id = ?').run(scope, row.id);
    ctx.db.query('UPDATE tokens SET auth_tag = ? WHERE id = ?').run(legacyLiveTagV3(ctx, getToken(ctx.db, row.id)!), row.id);
    sealIntegrityAt(ctx, 3);

    const upgraded = await unlockVault(ctx.db, path, PASSWORD);
    maintainKeys(upgraded);

    expect(getTokenFull(upgraded, row.id)!.quota).toBe(2);
    expect(checkIntegrity(upgraded)).toBe('ok');
    ctx.db.close();
  });

  test('un jeton antérieur au quota effacé avant la mise à niveau ne reçoit rien', async () => {
    const { ctx, path } = await setup();
    const { token, row } = devToken(ctx, 2);
    // Jeton à quota d'une version ancienne (périmètre sans « uses »), dont le
    // décompte a été effacé dans le fichier avant le premier déverrouillage.
    const meta = { name: 'agent', tags: ['dev'], types: [], items: [], sensitiveOk: true };
    const key = hkdf(ctx.vmk, `coldvault/token-meta/v1:${ctx.meta.vaultId}`);
    const scope = seal(key, utf8(JSON.stringify(meta)), Buffer.from(`coldvault:token-meta:v1:${row.id}`));
    ctx.db.query('UPDATE tokens SET scope_enc = ?, uses_left = NULL WHERE id = ?').run(scope, row.id);
    ctx.db.query('UPDATE tokens SET auth_tag = ? WHERE id = ?').run(legacyLiveTagV3(ctx, getToken(ctx.db, row.id)!), row.id);
    sealIntegrityAt(ctx, 3);

    const upgraded = await unlockVault(ctx.db, path, PASSWORD);
    maintainKeys(upgraded);
    await addLater(upgraded);

    // Le renouveler en ferait un jeton illimité.
    expect(() => rotateToken(upgraded, row.id)).toThrow(/usages inconnu/);
    // Il garde ce qu'il avait, mais plus aucun secret neuf.
    expect(read(upgraded, token, 'old')).toBe('OLD');
    expect(() => read(upgraded, token, 'later')).toThrow();
    expect(checkIntegrity(upgraded)).toBe('ok');
    ctx.db.close();
  });


  test('un uses_left écrit après coup ne débloque pas le renouvellement', async () => {
    const { ctx, path } = await setup();
    const { token, row } = devToken(ctx, 2);
    const meta = { name: 'agent', tags: ['dev'], types: [], items: [], sensitiveOk: true };
    const key = hkdf(ctx.vmk, `coldvault/token-meta/v1:${ctx.meta.vaultId}`);
    const scope = seal(key, utf8(JSON.stringify(meta)), Buffer.from(`coldvault:token-meta:v1:${row.id}`));
    ctx.db.query('UPDATE tokens SET scope_enc = ?, uses_left = NULL WHERE id = ?').run(scope, row.id);
    ctx.db.query('UPDATE tokens SET auth_tag = ? WHERE id = ?').run(legacyLiveTagV3(ctx, getToken(ctx.db, row.id)!), row.id);
    sealIntegrityAt(ctx, 3);

    const upgraded = await unlockVault(ctx.db, path, PASSWORD);
    maintainKeys(upgraded);
    await addLater(upgraded);
    expect(() => rotateToken(upgraded, row.id)).toThrow(/usages inconnu/);

    // L'agent remet un décompte dans le fichier après la mise à niveau.
    upgraded.db.query('UPDATE tokens SET uses_left = 1 WHERE id = ?').run(row.id);
    expect(() => rotateToken(upgraded, row.id)).toThrow(/usages inconnu/);
    maintainKeys(upgraded);
    expect(() => rotateToken(upgraded, row.id)).toThrow(/usages inconnu/);
    expect(() => read(upgraded, token, 'later')).toThrow();
    expect(checkIntegrity(upgraded)).toBe('ok');
    ctx.db.close();
  });

  test('un périmètre de jeton abîmé ne bloque pas le coffre', async () => {
    const { ctx } = await setup();
    const { token, row } = devToken(ctx, null);
    ctx.db.query('UPDATE tokens SET scope_enc = randomblob(64) WHERE id = ?').run(row.id);

    await addLater(ctx);

    expect(() => read(ctx, token, 'old')).toThrow();
    expect(checkIntegrity(ctx)).toBe('ok');
    ctx.db.close();
  });
});
