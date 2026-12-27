// SPDX-License-Identifier: AGPL-3.0-or-later
/** Un verrou illisible ne doit pas faire tourner l'attente à vide. */
import { afterEach, expect, test } from 'bun:test';
import { mkdirSync } from 'node:fs';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { removeDir } from './support/rm.ts';
import { unlockStatePath } from '../src/unlockLimit.ts';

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
