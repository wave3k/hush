// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * Un agent qui a perdu l'accès ne lit plus les valeurs futures,
 * même s'il a gardé en mémoire la clé d'un item et dispose du fichier du coffre.
 */
import { afterEach, describe, expect, test } from 'bun:test';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AAD, deriveKek, open, seal, utf8 } from '../src/crypto.ts';
import { getStoredItem, insertTokenKey, listStoredVersions, listTokenKeys, openDb, SCHEMA_VERSION, setMeta } from '../src/db.ts';
import { executeOp } from '../src/ops.ts';
import {
  authenticateToken,
  createToken,
  maintainKeys,
  openTokenRead,
  readWithToken,
  revokeAndRotate,
  scopeKeyFromVmk,
} from '../src/tokens.ts';
import {
  addItem,
  findItem,
  initVault,
  legacyItemKey,
  openWithKey,
  unlockVault,
  type VaultContext,
} from '../src/vault.ts';
import type { ItemFull } from '../src/ops.ts';
import { removeDir } from './support/rm.ts';

const PASSWORD = 'correct horse battery staple';
const dirs: string[] = [];

afterEach(() => {
  for (const dir of dirs.splice(0)) removeDir(dir);
});

async function setup(): Promise<VaultContext> {
  const dir = mkdtempSync(join(tmpdir(), 'coldvault-rot-'));
  dirs.push(dir);
  const path = join(dir, 'vault.db');
  const db = openDb(path, { create: true });
  await initVault(db, path, PASSWORD);
  return unlockVault(db, path, PASSWORD);
}

const scope = (tags: string[], items: string[] = []) => ({
  name: 'agent', tags, types: [], items, ttlSeconds: 3600, uses: null, sensitiveOk: true,
});

/** Ce que ferait un agent malveillant : déballer et garder la clé de contenu. */
function stealKey(ctx: VaultContext, token: string, itemId: string): Uint8Array {
  const read = openTokenRead(ctx.db, authenticateToken(ctx.db, token)!);
  const wrapped = listTokenKeys(ctx.db, read.row.id).find((entry) => entry.itemId === itemId)!.blob;
  return open(read.sk, wrapped, Buffer.from(`coldvault:token-item:v1:${read.row.id}:${itemId}`));
}

/** Lecture « hors ligne » de la valeur courante, avec une clé gardée en cache. */
function readWithCachedKey(ctx: VaultContext, itemId: string, key: Uint8Array): string {
  const stored = getStoredItem(ctx.db, itemId)!;
  return openWithKey(key, itemId, stored.keyWrap, stored.payload).value;
}

/**
 * Remet l'en-tête du coffre dans l'état d'un coffre v4 : enveloppe au format 1,
 * pas de sceau d'intégrité. Les tests de migration modifient ensuite les items
 * à la main, comme les aurait laissés une ancienne version.
 */
async function downgradeHeader(ctx: VaultContext): Promise<void> {
  const kek = await deriveKek(PASSWORD, ctx.meta.kdfSalt, ctx.meta.kdf);
  setMeta(ctx.db, 'wrap.master', seal(kek, ctx.vmk, AAD.vmk));
  ctx.db.query("DELETE FROM meta WHERE key IN ('wrap.master.v', 'integrity.mac')").run();
  ctx.meta.wrapVersion = 1;
}

const edit = (ctx: VaultContext, name: string, value: string) =>
  executeOp(ctx, { op: 'edit', name, patch: { value } });

describe('la perte d’accès renouvelle la clé', () => {
  test('révocation : la clé gardée ne lit plus rien, ni maintenant ni après', async () => {
    const ctx = await setup();
    const item = addItem(ctx, { name: 'k', type: 'api_token', value: 'v1', tags: ['dev'] });
    const { token, row } = createToken(ctx, scope(['dev']));
    const cached = stealKey(ctx, token, item.id);
    expect(readWithCachedKey(ctx, item.id, cached)).toBe('v1');

    revokeAndRotate(ctx, row.id);
    expect(() => readWithCachedKey(ctx, item.id, cached)).toThrow();

    await edit(ctx, 'k', 'v2-après-révocation');
    expect(() => readWithCachedKey(ctx, item.id, cached)).toThrow();
    expect(findItem(ctx, 'k')!.payload.value).toBe('v2-après-révocation');
  });

  test('tag retiré : la clé gardée ne lit plus la valeur suivante', async () => {
    const ctx = await setup();
    const item = addItem(ctx, { name: 'k', type: 'api_token', value: 'v1', tags: ['dev'] });
    const { token } = createToken(ctx, scope(['dev']));
    const cached = stealKey(ctx, token, item.id);

    await executeOp(ctx, { op: 'edit', name: 'k', patch: { tags: [] } });
    await edit(ctx, 'k', 'v2');
    expect(() => readWithCachedKey(ctx, item.id, cached)).toThrow();
  });

  test('expiration : la rotation a lieu avant la prochaine écriture', async () => {
    const ctx = await setup();
    const item = addItem(ctx, { name: 'k', type: 'api_token', value: 'v1', tags: ['dev'] });
    const { token, row } = createToken(ctx, scope(['dev']));
    const cached = stealKey(ctx, token, item.id);

    ctx.db.query('UPDATE tokens SET expires_at = ? WHERE id = ?').run(Date.now() - 1, row.id);
    await edit(ctx, 'k', 'v2-après-expiration');
    expect(() => readWithCachedKey(ctx, item.id, cached)).toThrow();
  });

  test('quota épuisé côté agent (sans VMK) : rotation au déverrouillage suivant', async () => {
    const ctx = await setup();
    const item = addItem(ctx, { name: 'k', type: 'api_token', value: 'v1', tags: ['dev'] });
    const { token } = createToken(ctx, { ...scope(['dev']), uses: 1 });
    const cached = stealKey(ctx, token, item.id);

    // L'agent consomme son dernier usage : le balayage se fait sans VMK.
    expect((readWithToken(ctx.db, token, { op: 'get', name: 'k' }) as ItemFull).value).toBe('v1');
    expect(() => readWithToken(ctx.db, token, { op: 'list' })).toThrow();

    expect(maintainKeys(ctx)).toBe(1);
    expect(() => readWithCachedKey(ctx, item.id, cached)).toThrow();
  });

  test('les autres jetons gardent l’accès après une rotation', async () => {
    const ctx = await setup();
    addItem(ctx, { name: 'k', type: 'api_token', value: 'v1', tags: ['dev'] });
    const a = createToken(ctx, scope(['dev']));
    const b = createToken(ctx, scope(['dev']));

    revokeAndRotate(ctx, a.row.id);
    await edit(ctx, 'k', 'v2');
    expect((readWithToken(ctx.db, b.token, { op: 'get', name: 'k' }) as ItemFull).value).toBe('v2');
  });

  test('la clé de contenu n’ouvre pas l’historique', async () => {
    const ctx = await setup();
    const item = addItem(ctx, { name: 'k', type: 'api_token', value: 'ancien-secret', tags: [] });
    await executeOp(ctx, { op: 'edit', name: 'k', patch: { value: 'actuel', tags: ['dev'] } });
    const { token } = createToken(ctx, scope(['dev']));
    const cached = stealKey(ctx, token, item.id);

    const versions = listStoredVersions(ctx.db, item.id);
    expect(versions).toHaveLength(2);
    for (const entry of versions) {
      expect(() => open(cached, entry.payload, AAD.version(item.id, entry.version))).toThrow();
      expect(() => open(cached, entry.payload, AAD.item(item.id))).toThrow();
    }
  });

  test('deux versions d’historique ne sont pas interchangeables', async () => {
    const ctx = await setup();
    const item = addItem(ctx, { name: 'k', type: 'password', value: 'v1', tags: [] });
    await edit(ctx, 'k', 'v2');
    const [v1] = listStoredVersions(ctx.db, item.id);
    ctx.db.query('UPDATE item_versions SET payload = ? WHERE item_id = ? AND version = 2').run(v1.payload, item.id);
    // Le sceau d'intégrité l'attrape avant même le déchiffrement.
    await expect(executeOp(ctx, { op: 'history', name: 'k' })).rejects.toThrow(/intégrité/);
  });
});

describe('migration schéma 4 → 5', () => {
  test('un item hérité est mis à niveau sans perte, jetons compris', async () => {
    const ctx = await setup();
    const item = addItem(ctx, { name: 'k', type: 'api_token', value: 'v1', tags: ['dev'] });
    await edit(ctx, 'k', 'v2');
    const { token, row } = createToken(ctx, scope(['dev']));

    // Retour à l'état v4.
    await downgradeHeader(ctx);
    const legacy = legacyItemKey(ctx, item.id);
    const current = findItem(ctx, 'k')!.payload;
    ctx.db
      .query('UPDATE items SET payload = ?, key_wrap = NULL WHERE id = ?')
      .run(seal(legacy, utf8(JSON.stringify(current)), AAD.item(item.id)), item.id);
    for (const entry of listStoredVersions(ctx.db, item.id)) {
      const old = entry.version === 1 ? { ...current, value: 'v1' } : current;
      ctx.db
        .query('UPDATE item_versions SET payload = ?, scheme = 1 WHERE item_id = ? AND version = ?')
        .run(seal(legacy, utf8(JSON.stringify(old)), AAD.item(item.id)), item.id, entry.version);
    }
    const sk = scopeKeyFromVmk(ctx, row);
    insertTokenKey(ctx.db, row.id, item.id, seal(sk, legacy, Buffer.from(`coldvault:token-item:v1:${row.id}:${item.id}`)));
    expect((readWithToken(ctx.db, token, { op: 'get', name: 'k' }) as ItemFull).value).toBe('v2');

    // Première opération avec la VMK : mise à niveau.
    await executeOp(ctx, { op: 'list' });

    const stored = getStoredItem(ctx.db, item.id)!;
    expect(stored.keyWrap).not.toBeNull();
    expect(listStoredVersions(ctx.db, item.id).every((entry) => entry.scheme === 2)).toBe(true);
    expect(() => readWithCachedKey(ctx, item.id, legacy)).toThrow();

    expect(findItem(ctx, 'k')!.payload.value).toBe('v2');
    const history = (await executeOp(ctx, { op: 'history', name: 'k' })) as { versions: unknown[] };
    expect(history.versions).toHaveLength(2);
    await executeOp(ctx, { op: 'rollback', name: 'k', version: 1 });
    expect(findItem(ctx, 'k')!.payload.value).toBe('v1');

    expect((readWithToken(ctx.db, token, { op: 'get', name: 'k' }) as ItemFull).value).toBe('v1');
  });

  test('un fichier au schéma 4 s’ouvre, se migre et se lit', async () => {
    const ctx = await setup();
    const item = addItem(ctx, { name: 'k', type: 'password', value: 'v1', tags: [] });
    const legacy = legacyItemKey(ctx, item.id);
    const payload = findItem(ctx, 'k')!.payload;
    const blob = seal(legacy, utf8(JSON.stringify(payload)), AAD.item(item.id));

    await downgradeHeader(ctx);
    // Schéma 4 tel qu'il était : ni key_wrap, ni scheme, ni pending_rotations.
    ctx.db.exec(`
      DROP TABLE pending_rotations;
      CREATE TABLE items4 (id TEXT PRIMARY KEY, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL,
                           deleted_at INTEGER, payload BLOB NOT NULL);
      CREATE TABLE versions4 (item_id TEXT NOT NULL, version INTEGER NOT NULL, created_at INTEGER NOT NULL,
                              payload BLOB NOT NULL, PRIMARY KEY (item_id, version));
      INSERT INTO items4 SELECT id, created_at, updated_at, deleted_at, payload FROM items;
      INSERT INTO versions4 SELECT item_id, version, created_at, payload FROM item_versions;
      DROP TABLE items; DROP TABLE item_versions;
      ALTER TABLE items4 RENAME TO items; ALTER TABLE versions4 RENAME TO item_versions;
      UPDATE meta SET value = CAST('4' AS BLOB) WHERE key = 'schema';
    `);
    ctx.db.query('UPDATE items SET payload = ?').run(blob);
    ctx.db.query('UPDATE item_versions SET payload = ?').run(blob);
    const path = ctx.path;
    ctx.db.close();

    const db = openDb(path);
    const reopened = await unlockVault(db, path, PASSWORD);
    expect(reopened.meta.schema).toBe(SCHEMA_VERSION);
    expect(listStoredVersions(db, item.id)[0].scheme).toBe(1);

    expect(((await executeOp(reopened, { op: 'get', name: 'k' })) as ItemFull).value).toBe('v1');
    expect(getStoredItem(db, item.id)!.keyWrap).not.toBeNull();
    expect(listStoredVersions(db, item.id)[0].scheme).toBe(2);
    db.close();
  });
});

describe('la liste des clés d’un jeton est effacée hors de Hush', () => {
  for (const [what, end] of [
    ['révocation', (ctx: VaultContext, id: string) => void revokeAndRotate(ctx, id)],
    ['expiration', (ctx: VaultContext, id: string) => void ctx.db.query('UPDATE tokens SET expires_at = ? WHERE id = ?').run(Date.now() - 1, id)],
  ] as const) {
    test(`${what} : la clé gardée ne lit pas la valeur suivante`, async () => {
      const ctx = await setup();
      const item = addItem(ctx, { name: 'k', type: 'api_token', value: 'v1', tags: ['dev'] });
      const { token, row } = createToken(ctx, scope(['dev']));
      const cached = stealKey(ctx, token, item.id);
      ctx.db.query('DELETE FROM token_keys WHERE token_id = ?').run(row.id);

      end(ctx, row.id);
      await edit(ctx, 'k', 'v2');
      expect(() => readWithCachedKey(ctx, item.id, cached)).toThrow();
    });
  }


  test('révocation pendant que l’item est à la corbeille : la clé gardée ne lit pas la valeur écrite après restauration', async () => {
    const ctx = await setup();
    const item = addItem(ctx, { name: 'k', type: 'api_token', value: 'v1', tags: ['dev'] });
    const { token, row } = createToken(ctx, scope(['dev']));
    const cached = stealKey(ctx, token, item.id);
    ctx.db.query('DELETE FROM token_keys WHERE token_id = ?').run(row.id);

    await executeOp(ctx, { op: 'rm', name: 'k' });
    revokeAndRotate(ctx, row.id);
    await executeOp(ctx, { op: 'restore', name: 'k' });
    await edit(ctx, 'k', 'v2');
    expect(() => readWithCachedKey(ctx, item.id, cached)).toThrow();
  });
});
