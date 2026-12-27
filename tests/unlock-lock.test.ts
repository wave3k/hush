// SPDX-License-Identifier: AGPL-3.0-or-later
/** Un verrou illisible ne doit pas faire tourner l'attente à vide. */
import { afterEach, expect, test } from 'bun:test';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { removeDir } from './support/rm.ts';
import { takeUnlockTurn, unlockStatePath } from '../src/unlockLimit.ts';

const ROOT = join(import.meta.dir, '..');
const dirs: string[] = [];

afterEach(() => {
  for (const dir of dirs.splice(0)) removeDir(dir);
});

test('un verrou illisible est attendu, sans bloquer le processus', () => {
  const home = mkdtempSync(join(tmpdir(), 'hush-lock-'));
  dirs.push(home);
  // Un dossier à la place du verrou : existant, mais impossible à lire.
  const lock = `${unlockStatePath(home)}.lock`;
  mkdirSync(lock);
  const script = `
    import { rmdirSync } from 'node:fs';
    import { takeUnlockTurn } from './src/unlockLimit.ts';
    setTimeout(() => rmdirSync(${JSON.stringify(lock)}), 200);
    (await takeUnlockTurn(${JSON.stringify(home)}))();
  `;
  const proc = Bun.spawnSync(['bun', '-e', script], { cwd: ROOT, timeout: 10_000 });
  expect(proc.exitCode).toBe(0);
}, 20_000);

test('un verrou illisible et abandonné est retiré', async () => {
  const home = mkdtempSync(join(tmpdir(), 'hush-lock-'));
  dirs.push(home);
  const lock = `${unlockStatePath(home)}.lock`;
  writeFileSync(lock, '1');
  const old = Date.now() / 1000 - 120;
  utimesSync(lock, old, old);
  chmodSync(lock, 0o000);
  const started = Date.now();
  (await takeUnlockTurn(home))();
  expect(Date.now() - started).toBeLessThan(5000);
  expect(existsSync(lock)).toBe(false);
}, 20_000);
