// SPDX-License-Identifier: AGPL-3.0-or-later
import { afterEach, describe, expect, test } from 'bun:test';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openDb } from '../src/db.ts';
import { addItem, editItem, initVault, unlockVault, type VaultContext } from '../src/vault.ts';
import { executeOp } from '../src/ops.ts';
import {
  authenticateToken,
  createToken,
  getForToken,
  listForToken,
  openTokenRead,
  parseToken,
  revokeToken,
  sweepTokens,
  syncTokenKeys,
} from '../src/tokens.ts';
import type { ItemFull, ItemSummary } from '../src/ops.ts';
import { removeDir } from './support/rm.ts';

const PASSWORD = 'correct horse battery staple';
const dirs: string[] = [];

afterEach(() => {
  for (const dir of dirs.splice(0)) removeDir(dir);
});

async function setup(): Promise<{ ctx: VaultContext; close: () => void }> {
  const dir = mkdtempSync(join(tmpdir(), 'coldvault-token-'));
  dirs.push(dir);
  const path = join(dir, 'vault.db');
  const db = openDb(path, { create: true });
  await initVault(db, path, PASSWORD);
  const ctx = await unlockVault(db, path, PASSWORD);

  addItem(ctx, { name: 'github', type: 'password', value: 'gl', tags: ['dev'] });
  addItem(ctx, { name: 'openai', type: 'api_token', value: 'sk', tags: ['dev'] });
  addItem(ctx, { name: 'aws', type: 'ssh_key', value: 'KEY', tags: ['infra'] });
  addItem(ctx, { name: 'seed', type: 'crypto_seed', value: 'words', tags: ['dev'] });

  return { ctx, close: () => db.close() };
}

function readWith(ctx: VaultContext, token: string) {
  const auth = authenticateToken(ctx.db, token);
  if (!auth) return null;
  return openTokenRead(ctx.db, auth);
}

describe('jetons', () => {
  test('périmètre par tag et par type', async () => {
    const { ctx, close } = await setup();

    const { token } = createToken(ctx, { sensitiveOk: true,
      name: 'claude-code',
      tags: ['dev'],
      types: ['password', 'api_token'],
      items: [],
      ttlSeconds: 3600,
      uses: null,
    });

    const read = readWith(ctx, token)!;
    expect(read).not.toBeNull();
    expect(getForToken(read, ctx.db, 'github').value).toBe('gl');
    expect(getForToken(read, ctx.db, 'openai').value).toBe('sk');
    expect(() => getForToken(read, ctx.db, 'seed')).toThrow(/ne donne pas accès/);
    expect(() => getForToken(read, ctx.db, 'aws')).toThrow(/ne donne pas accès/);

    close();
  });

  test('list ne renvoie que le périmètre', async () => {
    const { ctx, close } = await setup();

    const { token } = createToken(ctx, { sensitiveOk: true,
      name: 'agent',
      tags: ['dev'],
      types: ['password'],
      items: [],
      ttlSeconds: 3600,
      uses: null,
    });

    const read = readWith(ctx, token)!;
    const items = listForToken(read, ctx.db);
    expect(items.map((item: ItemSummary) => item.name)).toEqual(['github']);

    close();
  });

  test('un item ajouté après coup entre dans le périmètre (tag dynamique)', async () => {
    const { ctx, close } = await setup();

    const { token } = createToken(ctx, { sensitiveOk: true,
      name: 'agent',
      tags: ['dev'],
      types: ['password'],
      items: [],
      ttlSeconds: 3600,
      uses: null,
    });

    await executeOp(ctx, {
      op: 'add',
      options: { name: 'nouveau', type: 'password', value: 'n', tags: ['dev'] },
    });

    const read = readWith(ctx, token)!;
    expect(getForToken(read, ctx.db, 'nouveau').value).toBe('n');

    close();
  });

  test('retirer le tag retire l’accès', async () => {
    const { ctx, close } = await setup();

    const { token } = createToken(ctx, { sensitiveOk: true,
      name: 'agent',
      tags: ['dev'],
      types: ['password'],
      items: [],
      ttlSeconds: 3600,
      uses: null,
    });

    await executeOp(ctx, { op: 'edit', name: 'github', patch: { tags: ['autre'] } });

    const read = readWith(ctx, token)!;
    expect(() => getForToken(read, ctx.db, 'github')).toThrow(/ne donne pas accès/);

    close();
  });

  test('quota épuisé', async () => {
    const { ctx, close } = await setup();

    const { token } = createToken(ctx, { sensitiveOk: true,
      name: 'agent',
      tags: ['dev'],
      types: ['password'],
      items: [],
      ttlSeconds: 3600,
      uses: 2,
    });

    const read = readWith(ctx, token)!;
    getForToken(read, ctx.db, 'github');
    ctx.db.query('UPDATE tokens SET uses_left = 0 WHERE id = ?').run(read.row.id);

    expect(authenticateToken(ctx.db, token)).toBeNull();

    close();
  });

  test('expiration', async () => {
    const { ctx, close } = await setup();

    const { token, row } = createToken(ctx, { sensitiveOk: true,
      name: 'court',
      tags: ['dev'],
      types: ['password'],
      items: [],
      ttlSeconds: 3600,
      uses: null,
    });

    expect(authenticateToken(ctx.db, token)).not.toBeNull();

    // On recule l'échéance plutôt que de dormir : le test reste déterministe.
    ctx.db.query('UPDATE tokens SET expires_at = ? WHERE id = ?').run(Date.now() - 1000, row.id);

    expect(authenticateToken(ctx.db, token)).toBeNull();

    close();
  });

  test('la révocation détruit les clés emballées', async () => {
    const { ctx, close } = await setup();

    const { token, row } = createToken(ctx, { sensitiveOk: true,
      name: 'agent',
      tags: ['dev'],
      types: ['password', 'api_token'],
      items: [],
      ttlSeconds: 3600,
      uses: null,
    });

    const before = ctx.db
      .query('SELECT COUNT(*) AS n FROM token_keys WHERE token_id = ?')
      .get(row.id) as { n: number };
    expect(before.n).toBe(2);

    expect(revokeToken(ctx.db, row.id)).toBe(true);

    const after = ctx.db
      .query('SELECT COUNT(*) AS n FROM token_keys WHERE token_id = ?')
      .get(row.id) as { n: number };
    expect(after.n).toBe(0);

    expect(authenticateToken(ctx.db, token)).toBeNull();

    close();
  });

  test('sweep détruit les clés des jetons expirés', async () => {
    const { ctx, close } = await setup();

    const { row } = createToken(ctx, { sensitiveOk: true,
      name: 'court',
      tags: ['dev'],
      types: ['password'],
      items: [],
      ttlSeconds: 3600,
      uses: null,
    });

    ctx.db.query('UPDATE tokens SET expires_at = ? WHERE id = ?').run(Date.now() - 1000, row.id);
    expect(sweepTokens(ctx.db)).toBeGreaterThan(0);

    const after = ctx.db
      .query('SELECT COUNT(*) AS n FROM token_keys WHERE token_id = ?')
      .get(row.id) as { n: number };
    expect(after.n).toBe(0);

    close();
  });

  test('un jeton exige au moins un tag ou un item', async () => {
    const { ctx, close } = await setup();
    expect(() =>
      createToken(ctx, { sensitiveOk: true, name: 'x', tags: [], types: [], items: [], ttlSeconds: 60, uses: null }),
    ).toThrow(/au moins un --tag/);
    close();
  });

  test('parseToken refuse les chaînes malformées', () => {
    expect(parseToken('nope')).toBeNull();
    expect(parseToken('cv_')).toBeNull();
    expect(parseToken('cv_short')).toBeNull();
  });

  test('le jeton ne donne pas la VMK', async () => {
    const { ctx, close } = await setup();

    const { token } = createToken(ctx, { sensitiveOk: true,
      name: 'agent',
      tags: ['dev'],
      types: ['password'],
      items: [],
      ttlSeconds: 3600,
      uses: null,
    });

    const read = readWith(ctx, token)!;
    expect(Buffer.from(read.sk).equals(Buffer.from(ctx.vmk))).toBe(false);
    expect(read.sk).toHaveLength(32);

    close();
  });
});
