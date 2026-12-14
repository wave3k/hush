// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * `hush audit` est le contrôle d'intégrité du journal : un journal altéré doit
 * sortir en erreur, sinon un script lit « succès » sur une falsification.
 */
import { afterEach, describe, expect, test } from 'bun:test';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { executeOp } from '../src/ops.ts';
import { addItem, initVault, unlockVault, type VaultContext } from '../src/vault.ts';
import { openDb } from '../src/db.ts';
import { removeDir } from './support/rm.ts';

const ROOT = join(import.meta.dir, '..');
const PASSWORD = 'correct horse battery staple';
const dirs: string[] = [];

afterEach(() => {
  for (const dir of dirs.splice(0)) removeDir(dir);
});

async function setup(): Promise<{ home: string; ctx: VaultContext }> {
  const home = mkdtempSync(join(tmpdir(), 'hush-audit-exit-'));
  dirs.push(home);
  const path = join(home, 'vault.db');
  const db = openDb(path, { create: true });
  await initVault(db, path, PASSWORD);
  return { home, ctx: await unlockVault(db, path, PASSWORD) };
}

function cli(home: string, args: string[]) {
  const proc = Bun.spawnSync(['bun', 'run', 'src/main.ts', ...args, '--home', home], {
    cwd: ROOT,
    env: { ...process.env, HUSH_PASSWORD: PASSWORD, HUSH_SESSION: '', HUSH_TOKEN: '' },
    stdin: 'ignore',
    stdout: 'pipe',
    stderr: 'pipe',
  });
  return { code: proc.exitCode ?? -1, out: proc.stdout.toString(), err: proc.stderr.toString() };
}

const LOCAL = { kind: 'local' } as const;

describe('code de sortie de hush audit', () => {
  test('un journal sain sort en 0', async () => {
    const { home, ctx } = await setup();
    addItem(ctx, { name: 'k', type: 'password', value: 'v', tags: [] });
    await executeOp(ctx, { op: 'get', name: 'k' }, LOCAL);
    await executeOp(ctx, { op: 'list' }, LOCAL);
    ctx.db.close();

    expect(cli(home, ['audit']).code).toBe(0);
    expect(cli(home, ['audit', '--json']).code).toBe(0);
  });

  test('un journal altéré sort en 1, avec et sans --json', async () => {
    const { home, ctx } = await setup();
    addItem(ctx, { name: 'k', type: 'password', value: 'v', tags: [] });
    await executeOp(ctx, { op: 'get', name: 'k' }, LOCAL);
    await executeOp(ctx, { op: 'list' }, LOCAL);
    // Troncature sous l'ancre : détectable sans la VMK.
    ctx.db.query('DELETE FROM audit WHERE seq = (SELECT max(seq) FROM audit)').run();
    ctx.db.close();

    const text = cli(home, ['audit']);
    expect(text.code).toBe(1);
    expect(text.out).toContain('altéré');

    const json = cli(home, ['audit', '--json']);
    expect(json.code).toBe(1);
    expect(JSON.parse(json.out.trim()).state).toBe('altéré');
  });
});
