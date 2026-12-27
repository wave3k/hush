// SPDX-License-Identifier: AGPL-3.0-or-later
/** Une copie du coffre n'est jamais lisible par les autres comptes, même pendant son écriture. */
import { afterEach, describe, expect, spyOn, test } from 'bun:test';
import * as fs from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createBackup } from '../src/backup.ts';
import { createColdBackup } from '../src/backupCold.ts';
import { openDb } from '../src/db.ts';
import { initVault, unlockVault } from '../src/vault.ts';
import { removeDir } from './support/rm.ts';

const PASSWORD = 'correct horse battery staple';
const dirs: string[] = [];

afterEach(() => {
  for (const dir of dirs.splice(0)) removeDir(dir);
});

describe.skipIf(process.platform === 'win32')('droits d’une sauvegarde à sa création', () => {
  test('0600 sans compter sur le chmod qui suit', async () => {
    const dir = fs.mkdtempSync(join(tmpdir(), 'hush-mode-'));
    dirs.push(dir);
    const path = join(dir, 'vault.db');
    const db = openDb(path, { create: true });
    await initVault(db, path, PASSWORD);
    const ctx = await unlockVault(db, path, PASSWORD);
    // Sans chmod, le mode observé est celui de la création.
    const chmod = spyOn(fs, 'chmodSync').mockImplementation(() => {});
    const umask = process.umask(0o022);
    try {
      createBackup(ctx, join(dir, 'hot.db'), { kind: 'local' });
      createColdBackup(path, join(dir, 'cold.db'));
      expect(fs.statSync(join(dir, 'hot.db')).mode & 0o777).toBe(0o600);
      expect(fs.statSync(join(dir, 'cold.db')).mode & 0o777).toBe(0o600);
    } finally {
      process.umask(umask);
      chmod.mockRestore();
      db.close();
    }
  });
});
