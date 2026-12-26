// SPDX-License-Identifier: AGPL-3.0-or-later
import { afterEach, describe, expect, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { existsSync, mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openDb, readMeta, SCHEMA_VERSION, setMeta } from '../src/db.ts';
import { mnemonicToEntropy } from '../src/mnemonic.ts';
import {
  addItem,
  editItem,
  findAnyItem,
  findItem,
  initVault,
  itemHistory,
  listItems,
  purgeItem,
  removeItem,
  restoreItem,
  rollbackItem,
  unlockVault,
  unlockWithRecovery,
} from '../src/vault.ts';
import { removeDir } from './support/rm.ts';

const dirs: string[] = [];

function tempVault() {
  const dir = mkdtempSync(join(tmpdir(), 'coldvault-test-'));
  dirs.push(dir);
  return { dir, path: join(dir, 'vault.db') };
}

afterEach(() => {
  for (const dir of dirs.splice(0)) removeDir(dir);
});

const PASSWORD = 'correct horse battery staple';

describe('coffre', () => {
  test('init, add, list, get, puis réouverture', async () => {
    const { path } = tempVault();

    const db = openDb(path, { create: true });
    const init = await initVault(db, path, PASSWORD);
    db.close();

    expect(init.recoveryWords).toHaveLength(24);
    expect(existsSync(path)).toBe(true);

    const db2 = openDb(path);
    const ctx = await unlockVault(db2, path, PASSWORD);
    addItem(ctx, {
      name: 'github',
      type: 'password',
      value: 'gl-7f2a-99c1-4e2b',
      username: 'enzo',
      tags: ['dev', 'git'],
    });
    addItem(ctx, { name: 'aws-root', type: 'ssh_key', value: 'KEY', tags: ['infra'] });

    expect(listItems(ctx)).toHaveLength(2);
    expect(findItem(ctx, 'github')?.payload.value).toBe('gl-7f2a-99c1-4e2b');
    expect(findItem(ctx, 'GITHUB')?.payload.tags).toEqual(['dev', 'git']);
    expect(findItem(ctx, 'absent')).toBeNull();
    db2.close();

    // Réouverture : tout doit être là.
    const db3 = openDb(path);
    const ctx3 = await unlockVault(db3, path, PASSWORD);
    expect(findItem(ctx3, 'aws-root')?.payload.value).toBe('KEY');
    db3.close();
  });

  test('un mauvais mot de passe est refusé', async () => {
    const { path } = tempVault();
    const db = openDb(path, { create: true });
    await initVault(db, path, PASSWORD);
    db.close();

    const db2 = openDb(path);
    await expect(unlockVault(db2, path, 'mauvais')).rejects.toThrow(/incorrect/);
    db2.close();
  });

  test('la clé de secours ouvre le coffre', async () => {
    const { path } = tempVault();
    const db = openDb(path, { create: true });
    const init = await initVault(db, path, PASSWORD);
    db.close();

    const entropy = mnemonicToEntropy(init.recoveryWords);
    const db2 = openDb(path);
    const ctx = await unlockWithRecovery(db2, path, entropy);
    addItem(ctx, { name: 'via-recovery', type: 'note', value: 'ok', tags: [] });
    expect(findItem(ctx, 'via-recovery')?.payload.value).toBe('ok');
    db2.close();
  });

  test('une mauvaise clé de secours est refusée', async () => {
    const { path } = tempVault();
    const db = openDb(path, { create: true });
    await initVault(db, path, PASSWORD);
    db.close();

    const db2 = openDb(path);
    await expect(unlockWithRecovery(db2, path, new Uint8Array(32))).rejects.toThrow();
    db2.close();
  });

  test('refuse les doublons de nom', async () => {
    const { path } = tempVault();
    const db = openDb(path, { create: true });
    await initVault(db, path, PASSWORD);
    const ctx = await unlockVault(db, path, PASSWORD);

    addItem(ctx, { name: 'github', type: 'password', value: 'a', tags: [] });
    expect(() => addItem(ctx, { name: 'GitHub', type: 'password', value: 'b', tags: [] })).toThrow(
      /existe déjà/,
    );
    db.close();
  });

  test('rien en clair dans le fichier', async () => {
    const { path } = tempVault();
    const db = openDb(path, { create: true });
    await initVault(db, path, PASSWORD);
    const ctx = await unlockVault(db, path, PASSWORD);
    addItem(ctx, { name: 'github', type: 'password', value: 'gl-7f2a-99c1', tags: ['dev'] });
    ctx.db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
    db.close();

    const raw = readFileSync(path);
    expect(raw.includes(Buffer.from('gl-7f2a-99c1'))).toBe(false);
    expect(raw.includes(Buffer.from('github'))).toBe(false);
    expect(raw.includes(Buffer.from('dev'))).toBe(false);
  });

  test('init refuse un second coffre au même endroit', async () => {
    const { path } = tempVault();
    const db = openDb(path, { create: true });
    await initVault(db, path, PASSWORD);
    await expect(initVault(db, path, PASSWORD)).rejects.toThrow(/existe déjà/);
    db.close();
  });
});

describe('versions', () => {
  test('edit crée une version, rollback en crée une autre', async () => {
    const { path } = tempVault();
    const db = openDb(path, { create: true });
    await initVault(db, path, PASSWORD);
    const ctx = await unlockVault(db, path, PASSWORD);

    addItem(ctx, { name: 'x', type: 'password', value: 'v1', tags: ['dev'] });
    editItem(ctx, 'x', { value: 'v2', tags: ['dev', 'git'] });
    editItem(ctx, 'x', { url: 'https://x.dev' });

    const history = itemHistory(ctx, 'x');
    expect(history.versions).toHaveLength(3);
    expect(history.versions[0].changes).toEqual(['création']);
    expect(history.versions[2].changes).toContain('url');
    expect(findItem(ctx, 'x')?.payload.value).toBe('v2');

    rollbackItem(ctx, 'x', 1);
    expect(findItem(ctx, 'x')?.payload.value).toBe('v1');
    expect(findItem(ctx, 'x')?.payload.url).toBeUndefined();
    expect(itemHistory(ctx, 'x').versions).toHaveLength(4);
    db.close();
  });

  test('rollback refuse de reprendre un nom réutilisé depuis', async () => {
    const { path } = tempVault();
    const db = openDb(path, { create: true });
    await initVault(db, path, PASSWORD);
    const ctx = await unlockVault(db, path, PASSWORD);

    addItem(ctx, { name: 'alpha', type: 'note', value: 'v1', tags: [] });
    editItem(ctx, 'alpha', { name: 'beta' });
    addItem(ctx, { name: 'alpha', type: 'note', value: 'v2', tags: [] });

    expect(() => rollbackItem(ctx, 'beta', 1)).toThrow();
    expect(listItems(ctx).map((item) => item.payload.name).sort()).toEqual(['alpha', 'beta']);
    expect(itemHistory(ctx, 'beta').versions).toHaveLength(2);
    db.close();
  });

  test('edit partiel ne touche pas aux autres champs', async () => {
    const { path } = tempVault();
    const db = openDb(path, { create: true });
    await initVault(db, path, PASSWORD);
    const ctx = await unlockVault(db, path, PASSWORD);

    addItem(ctx, {
      name: 'a',
      type: 'password',
      value: 'secret',
      username: 'enzo',
      url: 'https://a',
      tags: ['x'],
      notes: 'note',
    });

    editItem(ctx, 'a', { value: 'secret2' });
    const item = findItem(ctx, 'a');
    expect(item?.payload.username).toBe('enzo');
    expect(item?.payload.url).toBe('https://a');
    expect(item?.payload.tags).toEqual(['x']);
    expect(item?.payload.notes).toBe('note');

    // null efface un champ optionnel
    editItem(ctx, 'a', { url: null });
    expect(findItem(ctx, 'a')?.payload.url).toBeUndefined();
    db.close();
  });

  test('renommer refuse un nom déjà pris', async () => {
    const { path } = tempVault();
    const db = openDb(path, { create: true });
    await initVault(db, path, PASSWORD);
    const ctx = await unlockVault(db, path, PASSWORD);

    addItem(ctx, { name: 'a', type: 'note', value: '1', tags: [] });
    addItem(ctx, { name: 'b', type: 'note', value: '2', tags: [] });

    expect(() => editItem(ctx, 'a', { name: 'b' })).toThrow(/existe déjà/);
    editItem(ctx, 'a', { name: 'c' });
    expect(findItem(ctx, 'c')?.payload.value).toBe('1');
    db.close();
  });
});

describe('corbeille', () => {
  test('rm cache, restore ramène, purge efface', async () => {
    const { path } = tempVault();
    const db = openDb(path, { create: true });
    await initVault(db, path, PASSWORD);
    const ctx = await unlockVault(db, path, PASSWORD);

    addItem(ctx, { name: 'x', type: 'note', value: 'v', tags: [] });

    removeItem(ctx, 'x');
    expect(findItem(ctx, 'x')).toBeNull();
    expect(listItems(ctx)).toHaveLength(0);
    expect(listItems(ctx, true)).toHaveLength(1);
    expect(findAnyItem(ctx, 'x')?.deletedAt).not.toBeNull();

    restoreItem(ctx, 'x');
    expect(findItem(ctx, 'x')?.payload.value).toBe('v');

    removeItem(ctx, 'x');
    purgeItem(ctx, 'x');
    expect(findAnyItem(ctx, 'x')).toBeNull();
    expect(listItems(ctx, true)).toHaveLength(0);
    db.close();
  });

  test('restore refuse un item qui n\'est pas dans la corbeille', async () => {
    const { path } = tempVault();
    const db = openDb(path, { create: true });
    await initVault(db, path, PASSWORD);
    const ctx = await unlockVault(db, path, PASSWORD);

    addItem(ctx, { name: 'x', type: 'note', value: 'v', tags: [] });
    expect(() => restoreItem(ctx, 'x')).toThrow(/pas dans la corbeille/);
    db.close();
  });

  test('un item en corbeille garde son nom réservé', async () => {
    const { path } = tempVault();
    const db = openDb(path, { create: true });
    await initVault(db, path, PASSWORD);
    const ctx = await unlockVault(db, path, PASSWORD);

    addItem(ctx, { name: 'x', type: 'note', value: 'v', tags: [] });
    removeItem(ctx, 'x');
    expect(() => addItem(ctx, { name: 'x', type: 'note', value: 'w', tags: [] })).toThrow(/existe déjà/);
    db.close();
  });
});

describe('migration', () => {
  test('un coffre au schéma 1 gagne deleted_at et item_versions', () => {
    const { path } = tempVault();
    const legacy = new Database(path, { create: true });
    legacy.exec(`
      CREATE TABLE meta (key TEXT PRIMARY KEY, value BLOB NOT NULL);
      CREATE TABLE items (
        id TEXT PRIMARY KEY,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        payload BLOB NOT NULL
      );
    `);
    legacy.close();

    const db = openDb(path);
    const columns = db.query('PRAGMA table_info(items)').all() as Array<{ name: string }>;
    expect(columns.some((column) => column.name === 'deleted_at')).toBe(true);

    const tables = db.query("SELECT name FROM sqlite_master WHERE type = 'table'").all() as Array<{
      name: string;
    }>;
    expect(tables.some((table) => table.name === 'item_versions')).toBe(true);
    db.close();
  });
});

describe('coffre trop récent', () => {
  test('il est refusé sans être modifié', async () => {
    const { path } = tempVault();
    const db = openDb(path, { create: true });
    await initVault(db, path, PASSWORD);
    setMeta(db, 'schema', SCHEMA_VERSION + 1);
    db.exec('ALTER TABLE items DROP COLUMN deleted_at');
    db.close();

    expect(() => openDb(path)).toThrow('version plus récente');

    const raw = new Database(path, { readonly: true });
    expect(readMeta(raw).schema).toBe(SCHEMA_VERSION + 1);
    // Aucune migration n'a tourné : la colonne retirée n'est pas revenue.
    const columns = raw.query('PRAGMA table_info(items)').all() as Array<{ name: string }>;
    expect(columns.some((column) => column.name === 'deleted_at')).toBe(false);
    raw.close();
  });
});
