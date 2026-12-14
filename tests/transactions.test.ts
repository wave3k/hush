// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * Écritures atomiques et accès concurrents au coffre.
 */
import { afterEach, describe, expect, test } from 'bun:test';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { listStoredItems, listTokens, openDb } from '../src/db.ts';
import { addItem, findItem, initVault, unlockVault, type VaultContext } from '../src/vault.ts';
import { executeOp } from '../src/ops.ts';
import { createToken } from '../src/tokens.ts';
import { createInvite } from '../src/pairing.ts';
import { removeDir } from './support/rm.ts';

const ROOT = join(import.meta.dir, '..');
const PASSWORD = 'correct horse battery staple';
const dirs: string[] = [];

afterEach(() => {
  for (const dir of dirs.splice(0)) removeDir(dir);
});

async function setup(): Promise<{ home: string; ctx: VaultContext }> {
  const home = mkdtempSync(join(tmpdir(), 'coldvault-tx-'));
  dirs.push(home);
  const path = join(home, 'vault.db');
  const db = openDb(path, { create: true });
  await initVault(db, path, PASSWORD);
  return { home, ctx: await unlockVault(db, path, PASSWORD) };
}

/** Fait échouer la n-ième écriture dans une table, pour simuler un crash en plein milieu. */
const failInsertsInto = (ctx: VaultContext, table: string): void => {
  ctx.db.exec(`CREATE TRIGGER fail_${table} BEFORE INSERT ON ${table} BEGIN SELECT RAISE(ABORT, 'panne simulée'); END;`);
};

function spawn(args: string[], env: Record<string, string>, stdin?: string) {
  const proc = Bun.spawn(['bun', 'run', 'src/main.ts', ...args], {
    cwd: ROOT,
    env: { ...process.env, HUSH_PASSWORD: PASSWORD, ...env },
    stdin: stdin === undefined ? 'ignore' : new Blob([stdin]),
    stdout: 'pipe',
    stderr: 'pipe',
  });
  return Promise.all([proc.exited, new Response(proc.stdout).text(), new Response(proc.stderr).text()]).then(
    ([code, out, err]) => ({ code, out, err }),
  );
}

describe('atomicité', () => {
  test('add : une panne sur la version n’ajoute pas d’item orphelin', async () => {
    const { ctx } = await setup();
    failInsertsInto(ctx, 'item_versions');

    await expect(
      executeOp(ctx, { op: 'add', options: { name: 'k', type: 'password', value: 'v', tags: [] } }),
    ).rejects.toThrow(/panne simulée/);
    expect(listStoredItems(ctx.db, true)).toHaveLength(0);
  });

  test('edit : une panne laisse la valeur précédente intacte', async () => {
    const { ctx } = await setup();
    addItem(ctx, { name: 'k', type: 'password', value: 'avant', tags: [] });
    failInsertsInto(ctx, 'item_versions');

    await expect(executeOp(ctx, { op: 'edit', name: 'k', patch: { value: 'après' } })).rejects.toThrow();
    expect(findItem(ctx, 'k')!.payload.value).toBe('avant');
  });

  test('add : une panne sur les clés de jetons annule aussi l’item', async () => {
    const { ctx } = await setup();
    createToken(ctx, { sensitiveOk: true, name: 'a', tags: ['dev'], types: [], items: [], ttlSeconds: 3600, uses: null });
    failInsertsInto(ctx, 'token_keys');

    await expect(
      executeOp(ctx, { op: 'add', options: { name: 'k', type: 'password', value: 'v', tags: ['dev'] } }),
    ).rejects.toThrow();
    expect(listStoredItems(ctx.db, true)).toHaveLength(0);
  });

  test('createToken : pas de jeton à moitié créé', async () => {
    const { ctx } = await setup();
    addItem(ctx, { name: 'k', type: 'password', value: 'v', tags: ['dev'] });
    failInsertsInto(ctx, 'token_keys');

    expect(() =>
      createToken(ctx, { sensitiveOk: true, name: 'a', tags: ['dev'], types: [], items: [], ttlSeconds: 3600, uses: null }),
    ).toThrow();
    expect(listTokens(ctx.db)).toHaveLength(0);
  });
});

describe('concurrence entre processus', () => {
  test('le quota d’un jeton tient face à des lectures simultanées', async () => {
    const { home, ctx } = await setup();
    addItem(ctx, { name: 'k', type: 'api_token', value: 'v', tags: ['dev'] });
    const { token } = createToken(ctx, { sensitiveOk: true, name: 'a', tags: ['dev'], types: [], items: [], ttlSeconds: 3600, uses: 3 });
    ctx.db.close();

    const env = { HUSH_TOKEN: token, HUSH_PASSWORD: '' };
    const results = await Promise.all(Array.from({ length: 8 }, () => spawn(['get', 'k', '--home', home], env)));

    expect(results.filter((r) => r.code === 0)).toHaveLength(3);
    expect(results.filter((r) => r.code === 2)).toHaveLength(5);
  }, 60_000);

  test('des éditions simultanées gardent toutes leurs versions', async () => {
    const { home, ctx } = await setup();
    addItem(ctx, { name: 'k', type: 'password', value: 'v0', tags: [] });
    ctx.db.close();

    const results = await Promise.all(
      Array.from({ length: 5 }, (_, i) => spawn(['edit', 'k', '--value', `v${i + 1}`, '--home', home], {})),
    );
    for (const r of results) expect(r.err).toBe('');
    expect(results.every((r) => r.code === 0)).toBe(true);

    const history = await spawn(['history', 'k', '--json', '--home', home], {});
    const versions = JSON.parse(history.out).versions.map((v: { version: number }) => v.version);
    expect(versions).toEqual([1, 2, 3, 4, 5, 6]);
  }, 60_000);

  test('un code d’appairage ne sert qu’une fois, même en parallèle', async () => {
    const { home, ctx } = await setup();
    const { words } = createInvite(ctx.db);
    ctx.db.close();

    const results = await Promise.all(
      Array.from({ length: 6 }, (_, i) =>
        spawn(['__rpc'], { HUSH_HOME: home }, JSON.stringify({
          op: 'pair', code: words.join(' '), client_id: `client-${i}`, label: `m${i}`,
        })),
      ),
    );
    const ok = results.filter((r) => JSON.parse(r.out.trim()).ok === true);
    expect(ok).toHaveLength(1);
  }, 60_000);
});
