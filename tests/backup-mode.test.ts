// SPDX-License-Identifier: AGPL-3.0-or-later
/** Une copie du coffre n'est jamais lisible par les autres comptes, même pendant son écriture. */
import { afterEach, describe, expect, spyOn, test } from 'bun:test';
import * as fs from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createBackup, vacuumPrivate } from '../src/backup.ts';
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

// Le SQLite de macOS refuse une destination qui existe, même vide ; celui de Linux l'accepte.
test('SQLite reçoit une destination qui n’existe pas encore, et l’umask est rendue', () => {
  const dir = fs.mkdtempSync(join(tmpdir(), 'hush-mode-'));
  dirs.push(dir);
  const dest = join(dir, 'copie.db');
  const before = process.umask();
  let existed: boolean | null = null;
  const db = { query: () => ({ run: (copy: string) => { existed = fs.existsSync(copy); throw new Error('disque plein'); } }) };
  expect(() => vacuumPrivate(db as never, dest)).toThrow('disque plein');
  expect(existed).toBe(false as never);
  expect(fs.existsSync(dest)).toBe(false);
  expect(process.umask()).toBe(before);
});

test('un fichier déjà là n’est ni rempli ni effacé', () => {
  const dir = fs.mkdtempSync(join(tmpdir(), 'hush-mode-'));
  dirs.push(dir);
  const dest = join(dir, 'copie.db');
  fs.writeFileSync(dest, 'à garder');
  const db = openDb(join(dir, 'vault.db'), { create: true });
  try {
    expect(() => vacuumPrivate(db, dest)).toThrow();
    expect(fs.readFileSync(dest, 'utf8')).toBe('à garder');
  } finally {
    db.close();
  }
});

test('une copie de plusieurs blocs est complète', () => {
  const dir = fs.mkdtempSync(join(tmpdir(), 'hush-mode-'));
  dirs.push(dir);
  const dest = join(dir, 'copie.db');
  // Plus d'un bloc, et pas un multiple de sa taille.
  const content = Buffer.alloc(2 * 1024 * 1024 + 12_345, 'motif de sauvegarde ');
  const db = { query: () => ({ run: (copy: string) => fs.writeFileSync(copy, content) }) };
  vacuumPrivate(db as never, dest);
  expect(fs.readFileSync(dest).equals(content)).toBe(true);
});
