// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * L'installateur d'un coffre provisoire connaît son mot de passe et peut en
 * garder une copie. Au choix du mot de passe du propriétaire, le coffre change
 * de clé maîtresse : ce que la copie ouvre ne vaut plus rien.
 */
import { afterEach, describe, expect, test } from 'bun:test';
import { copyFileSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { readAudit } from '../src/audit.ts';
import { call, tryCall } from '../src/broker/client.ts';
import { ensureBroker } from '../src/broker/spawn.ts';
import type { StatusPayload } from '../src/broker/protocol.ts';
import { getStoredItem, openDb } from '../src/db.ts';
import { checkIntegrity } from '../src/integrity.ts';
import { mnemonicToEntropy } from '../src/mnemonic.ts';
import {
  addItem,
  contentKey,
  initVault,
  isProvisional,
  setOwnerPassword,
  unlockVault,
  unlockWithRecovery,
} from '../src/vault.ts';
import { removeDir } from './support/rm.ts';

const PROVISIONAL = 'simple';
const OWNER = 'correct horse battery staple';
const dirs: string[] = [];

afterEach(async () => {
  for (const dir of dirs.splice(0)) {
    await tryCall(dir, { op: 'shutdown' });
    removeDir(dir);
  }
});

async function provisionalVault() {
  const dir = mkdtempSync(join(tmpdir(), 'hush-rekey-'));
  dirs.push(dir);
  const path = join(dir, 'vault.db');
  const db = openDb(path, { create: true });
  const init = await initVault(db, path, PROVISIONAL, { provisional: true });
  return { dir, path, db, init };
}

describe('coffre provisoire repris par son propriétaire', () => {
  test('la clé maîtresse gardée par l’installateur n’ouvre rien', async () => {
    const { dir, path, db, init } = await provisionalVault();
    db.exec('PRAGMA wal_checkpoint(TRUNCATE);');
    const copy = join(dir, 'copie.db');
    copyFileSync(path, copy);

    const ctx = await unlockVault(db, path, PROVISIONAL);
    const words = await setOwnerPassword(ctx, OWNER);
    addItem(ctx, { name: 'banque', type: 'password', value: 'SECRET', tags: [] });
    const id = (db.query('SELECT id FROM items').get() as { id: string }).id;

    const kept = openDb(copy);
    const installer = await unlockVault(kept, copy, PROVISIONAL);
    expect(() => contentKey(installer, getStoredItem(db, id)!)).toThrow();
    expect(Buffer.from(installer.vmk).equals(Buffer.from(ctx.vmk))).toBe(false);
    kept.close();

    expect(words).toHaveLength(24);
    expect(isProvisional(db)).toBe(false);
    expect(ctx.meta.vaultId).toBe(init.vaultId);
    expect(checkIntegrity(ctx)).toBe('ok');
    await expect(unlockVault(db, path, PROVISIONAL)).rejects.toThrow();

    // Le mot de passe et la nouvelle clé de secours ouvrent le coffre.
    const again = await unlockVault(db, path, OWNER);
    expect(contentKey(again, getStoredItem(db, id)!)).toBeDefined();
    const recovered = await unlockWithRecovery(db, path, mnemonicToEntropy(words!));
    expect(Buffer.from(recovered.vmk).equals(Buffer.from(ctx.vmk))).toBe(true);
    await expect(unlockWithRecovery(db, path, mnemonicToEntropy(init.recoveryWords))).rejects.toThrow();

    // Le journal de l'installation est conservé, relisible et intègre.
    const report = readAudit(again, { limit: 0 });
    expect(report.state).toBe('ok');
    expect(report.entries.some((entry) => entry.action === 'passwd')).toBe(true);
    db.close();
  });

  test('un secret posé en contournant Hush n’est pas repris', async () => {
    const { path, db } = await provisionalVault();
    const ctx = await unlockVault(db, path, PROVISIONAL);
    addItem(ctx, { name: 'planté', type: 'note', value: 'x', tags: [] });

    await expect(setOwnerPassword(ctx, OWNER)).rejects.toThrow('contournant');
    expect(isProvisional(db)).toBe(true);
    db.close();
  });

  test('un démon resté ouvert abandonne l’ancienne clé', async () => {
    const { dir, path, db } = await provisionalVault();
    await ensureBroker(dir);
    const { session } = await call<StatusPayload>(dir, { op: 'unlock', password: PROVISIONAL });

    const ctx = await unlockVault(db, path, PROVISIONAL);
    await setOwnerPassword(ctx, OWNER);
    db.close();

    await expect(call(dir, { session, op: 'list' })).rejects.toThrow(/verrouillé/);
    const reopened = await call<StatusPayload>(dir, { op: 'unlock', password: OWNER });
    expect(await call<unknown[]>(dir, { session: reopened.session!, op: 'list' })).toEqual([]);
  });
});
