// SPDX-License-Identifier: AGPL-3.0-or-later
/** Tout essai de mot de passe ou de clé compte sur le limiteur du coffre. */
import { afterEach, describe, expect, test } from 'bun:test';
import { existsSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { removeDir } from './support/rm.ts';
import { createBackup, restoreBackup, verifyBackup } from '../src/backup.ts';
import { openDb } from '../src/db.ts';
import { readUnlockState, takeUnlockTurn } from '../src/unlockLimit.ts';
import { initVault, unlockVault, unlockWithRecovery } from '../src/vault.ts';

const PASSWORD = 'correct horse battery staple';
const dirs: string[] = [];

afterEach(() => {
  for (const dir of dirs.splice(0)) removeDir(dir);
});

async function setup() {
  const home = mkdtempSync(join(tmpdir(), 'hush-limit-'));
  dirs.push(home);
  const path = join(home, 'vault.db');
  const db = openDb(path, { create: true });
  await initVault(db, path, PASSWORD);
  const ctx = await unlockVault(db, path, PASSWORD);
  const backup = join(home, 'copy.db');
  createBackup(ctx, backup, { kind: 'local' });
  return { home, path, db, backup };
}

describe('limiteur d’essais', () => {
  test('« backup verify » compte les échecs sur le coffre, pas sur sa copie temporaire', async () => {
    const { home, db, backup } = await setup();
    for (let i = 0; i < 2; i += 1) await expect(verifyBackup(backup, 'faux', home)).rejects.toThrow();
    expect(readUnlockState(home).failures).toBe(2);
    db.close();
  });

  test('vérifier une ancienne sauvegarde n’efface pas les échecs du coffre', async () => {
    const { home, db, backup } = await setup();
    await expect(verifyBackup(backup, 'faux', home)).rejects.toThrow();
    await verifyBackup(backup, PASSWORD, home);
    expect(readUnlockState(home).failures).toBe(1);
    db.close();
  });

  test('sans coffre ici, « backup verify » ne crée pas son dossier', async () => {
    const { home, db, backup } = await setup();
    const none = join(home, 'absent');
    await verifyBackup(backup, PASSWORD, none);
    expect(existsSync(none)).toBe(false);
    db.close();
  });

  test('« restore-backup » aussi', async () => {
    const { home, path, db, backup } = await setup();
    db.close();
    await expect(restoreBackup(backup, path, 'faux')).rejects.toThrow();
    expect(readUnlockState(home).failures).toBe(1);
  });

  test('la clé de secours attend son tour comme le mot de passe', async () => {
    const { home, path, db } = await setup();
    const release = await takeUnlockTurn(home);
    let done = false;
    const attempt = unlockWithRecovery(db, path, new Uint8Array(32)).catch(() => {
      done = true;
    });
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(done).toBe(false);
    release();
    await attempt;
    expect(readUnlockState(home).failures).toBe(1);
    db.close();
  });
});
