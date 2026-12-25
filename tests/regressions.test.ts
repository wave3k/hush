// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * Régressions : rollback et périmètre des jetons, rotation, flags, préfixes
 * d'identifiants, hôte SSH, compatibilité avec ColdVault.
 */
import { afterEach, describe, expect, test } from 'bun:test';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openDb } from '../src/db.ts';
import { addItem, initVault, unlockVault, type VaultContext } from '../src/vault.ts';
import { executeOp } from '../src/ops.ts';
import {
  authenticateToken,
  createToken,
  getForToken,
  listForToken,
  openTokenRead,
  rotateToken,
} from '../src/tokens.ts';
import { resolveId } from '../src/ids.ts';
import { rpcTo } from '../src/remote.ts';
import { ensureBroker } from '../src/broker/spawn.ts';
import { call, tryCall } from '../src/broker/client.ts';
import { removeDir } from './support/rm.ts';

const ROOT = join(import.meta.dir, '..');
const PASSWORD = 'correct horse battery staple';
const dirs: string[] = [];

afterEach(async () => {
  for (const dir of dirs.splice(0)) {
    await tryCall(dir, { op: 'shutdown' });
    removeDir(dir);
  }
});

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'coldvault-reg-'));
  dirs.push(dir);
  return dir;
}

async function setup(): Promise<VaultContext> {
  const dir = tempDir();
  const path = join(dir, 'vault.db');
  const db = openDb(path, { create: true });
  await initVault(db, path, PASSWORD);
  return unlockVault(db, path, PASSWORD);
}

const names = (ctx: VaultContext, token: string): string[] => {
  const auth = authenticateToken(ctx.db, token)!;
  return listForToken(openTokenRead(ctx.db, auth), ctx.db).map((item) => item.name);
};

function run(args: string[], env: Record<string, string> = {}) {
  const proc = Bun.spawnSync(['bun', 'run', 'src/main.ts', ...args], {
    cwd: ROOT,
    env: { ...process.env, HUSH_PASSWORD: PASSWORD, ...env },
    stdout: 'pipe',
    stderr: 'pipe',
  });
  return { code: proc.exitCode ?? -1, out: proc.stdout.toString(), err: proc.stderr.toString() };
}

describe('rollback et restore suivent le périmètre des jetons', () => {
  test('revenir à une version sans le tag retire l’accès', async () => {
    const ctx = await setup();
    addItem(ctx, { name: 'seed', type: 'note', value: 's', tags: [] }); // v1, sans tag
    await executeOp(ctx, { op: 'edit', name: 'seed', patch: { tags: ['dev'] } }); // v2
    const { token } = createToken(ctx, { sensitiveOk: true, name: 'a', tags: ['dev'], types: [], items: [], ttlSeconds: 3600, uses: null });
    expect(names(ctx, token)).toEqual(['seed']);

    await executeOp(ctx, { op: 'rollback', name: 'seed', version: 1 });
    expect(names(ctx, token)).toEqual([]);
  });

  test('revenir à une version taguée donne l’accès', async () => {
    const ctx = await setup();
    addItem(ctx, { name: 'k', type: 'api_token', value: 'v', tags: ['dev'] }); // v1
    await executeOp(ctx, { op: 'edit', name: 'k', patch: { tags: [] } }); // v2
    const { token } = createToken(ctx, { sensitiveOk: true, name: 'a', tags: ['dev'], types: [], items: [], ttlSeconds: 3600, uses: null });
    expect(names(ctx, token)).toEqual([]);

    await executeOp(ctx, { op: 'rollback', name: 'k', version: 1 });
    expect(names(ctx, token)).toEqual(['k']);
  });
});

describe('rotation de jeton', () => {
  test('rotateToken émet un nouveau jeton et révoque l’ancien', async () => {
    const ctx = await setup();
    addItem(ctx, { name: 'k', type: 'api_token', value: 'v', tags: ['dev'] });
    const old = createToken(ctx, { sensitiveOk: true, name: 'a', tags: ['dev'], types: [], items: [], ttlSeconds: 3600, uses: 5 });

    const next = rotateToken(ctx, old.row.id);
    expect(next.token).not.toBe(old.token);
    expect(next.row.usesLeft).toBe(5);
    expect(authenticateToken(ctx.db, old.token)).toBeNull();

    const auth = authenticateToken(ctx.db, next.token)!;
    expect(getForToken(openTokenRead(ctx.db, auth), ctx.db, 'k').value).toBe('v');

    expect(() => rotateToken(ctx, old.row.id)).toThrow(/déjà révoqué/);
  });

  test('token rotate via le démon déverrouillé', async () => {
    const home = tempDir();
    const path = join(home, 'vault.db');
    const db = openDb(path, { create: true });
    await initVault(db, path, PASSWORD);
    db.close();

    await ensureBroker(home);
    const { session } = await call<{ session: string }>(home, { op: 'unlock', password: PASSWORD });
    await call(home, { session, op: 'add', options: { name: 'k', type: 'api_token', value: 'v', tags: ['dev'] } });

    // Passe par le démon (le chemin où la rotation était cassée). Fabriquer un
    // jeton depuis une session de shell redemande le mot de passe.
    const viaDaemon = { HUSH_SESSION: session, HUSH_PASSWORD: PASSWORD };
    const created = run(['token', 'create', '--for', 'a', '--tag', 'dev', '--allow-sensitive', '--ttl', '1h', '--json', '--home', home], viaDaemon);
    expect(created.code).toBe(0);
    const old = JSON.parse(created.out);

    const rotated = run(['token', 'rotate', old.id.slice(0, 8), '--json', '--home', home], viaDaemon);
    expect(rotated.code).toBe(0);
    const fresh = JSON.parse(rotated.out);
    expect(fresh.token).toMatch(/^hush_/);
    expect(fresh.token).not.toBe(old.token);

    const list = run(['token', 'list', '--json', '--home', home], viaDaemon);
    const rows = list.out.trim().split('\n').map((line) => JSON.parse(line));
    expect(rows.find((row) => row.id === old.id).status).toBe('révoqué');
    expect(rows.find((row) => row.id === fresh.id).status).toBe('actif');

    const read = run(['get', 'k', '--home', home], { HUSH_TOKEN: fresh.token });
    expect(read.out.trim()).toBe('v');
  });
});

describe('un flag à valeur exige une valeur', () => {
  test('--value suivi d’un autre flag est refusé', async () => {
    const home = tempDir();
    expect(run(['init', '--json', '--home', home]).code).toBe(0);

    const bad = run(['add', 'x', '--value', '--tag', 'dev', '--home', home]);
    expect(bad.code).toBe(1);
    expect(bad.err).toContain('--value attend une valeur');

    const ok = run(['add', 'y', '--value=--commence-par-tirets', '--home', home]);
    expect(ok.code).toBe(0);
    expect(run(['get', 'y', '--home', home]).out.trim()).toBe('--commence-par-tirets');
  });
});

describe('préfixe d’identifiant ambigu', () => {
  const entries = [{ id: 'abc111' }, { id: 'abc222' }, { id: 'def333' }];

  test('préfixe unique ou identifiant exact', () => {
    expect(resolveId(entries, 'def', 'jeton').id).toBe('def333');
    expect(resolveId(entries, 'abc111', 'jeton').id).toBe('abc111');
  });

  test('préfixe ambigu ou inconnu refusé', () => {
    expect(() => resolveId(entries, 'abc', 'jeton')).toThrow(/ambigu/);
    expect(() => resolveId(entries, 'zzz', 'jeton')).toThrow(/aucun jeton/);
    expect(() => resolveId(entries, '  ', 'jeton')).toThrow(/requis/);
  });
});

describe('hôte SSH', () => {
  test('un hôte qui commence par « - » est refusé avant ssh', async () => {
    await expect(rpcTo('-oProxyCommand=touch /tmp/pwned', { op: 'ping' })).rejects.toThrow(/hôte SSH invalide/);
    await expect(rpcTo('vps -p 22', { op: 'ping' })).rejects.toThrow(/hôte SSH invalide/);
  });
});

describe('renommage ColdVault → Hush : compatibilité', () => {
  test('les anciennes variables COLDVAULT_* sont encore lues', async () => {
    const { envVar } = await import('../src/env.ts');
    expect(envVar('PASSWORD', { COLDVAULT_PASSWORD: 'ancien' })).toBe('ancien');
    expect(envVar('PASSWORD', { COLDVAULT_PASSWORD: 'ancien', HUSH_PASSWORD: 'nouveau' })).toBe('nouveau');
    expect(envVar('PASSWORD', {})).toBeUndefined();

    const home = tempDir();
    const env: Record<string, string | undefined> = { ...process.env, COLDVAULT_PASSWORD: PASSWORD };
    delete env.HUSH_PASSWORD;
    const init = Bun.spawnSync(['bun', 'run', 'src/main.ts', 'init', '--json', '--home', home], {
      cwd: ROOT,
      env,
      stdin: 'ignore',
      stdout: 'pipe',
      stderr: 'pipe',
    });
    expect(init.exitCode).toBe(0);
  });

  test('un jeton émis du temps de ColdVault (cv_…) reste valable', async () => {
    const { parseToken, TOKEN_PREFIX } = await import('../src/tokens.ts');
    const bytes = Buffer.alloc(16, 7);
    const legacy = `cv_${bytes.toString('base64url')}`;
    expect(parseToken(legacy)).toEqual(new Uint8Array(bytes));
    expect(parseToken(`${TOKEN_PREFIX}${bytes.toString('base64url')}`)).toEqual(new Uint8Array(bytes));
  });
});
