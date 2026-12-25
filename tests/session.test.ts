// SPDX-License-Identifier: AGPL-3.0-or-later
import { afterEach, describe, expect, test } from 'bun:test';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openDb } from '../src/db.ts';
import { initVault } from '../src/vault.ts';
import { ensureBroker } from '../src/broker/spawn.ts';
import { call, tryCall } from '../src/broker/client.ts';
import { loadConfig } from '../src/config.ts';
import { TuiClient } from '../src/tui/client.ts';
import type { ItemFull, ItemSummary, StatusPayload } from '../src/broker/protocol.ts';
import { removeDir } from './support/rm.ts';

const PASSWORD = 'correct horse battery staple';
const homes: string[] = [];

async function tempVault() {
  const home = mkdtempSync(join(tmpdir(), 'coldvault-session-'));
  homes.push(home);
  const path = join(home, 'vault.db');
  const db = openDb(path, { create: true });
  await initVault(db, path, PASSWORD);
  db.close();
  return home;
}

afterEach(async () => {
  for (const home of homes.splice(0)) {
    await tryCall(home, { op: 'shutdown' });
    removeDir(home);
  }
  delete process.env.HUSH_AUTO_LOCK;
});

describe('session', () => {
  test('unlock, add, get, list, lock', async () => {
    const home = await tempVault();

    await ensureBroker(home);

    const before = await call<StatusPayload>(home, { op: 'status' });
    expect(before.unlocked).toBe(false);
    expect(before.running).toBe(true);

    const unlocked = await call<StatusPayload>(home, { op: 'unlock', password: PASSWORD });
    const session = unlocked.session!;
    expect(unlocked.unlocked).toBe(true);
    expect(unlocked.expires_in_seconds).toBeGreaterThan(0);

    await call(home, {
      session,
      op: 'add',
      options: { name: 'github', type: 'password', value: 's3cr3t', tags: ['dev'] },
    });

    const got = await call<ItemFull>(home, { session, op: 'get', name: 'github' });
    expect(got.value).toBe('s3cr3t');
    expect(got.tags).toEqual(['dev']);

    const listed = await call<ItemSummary[]>(home, { session, op: 'list' });
    expect(listed).toHaveLength(1);
    expect(listed[0].name).toBe('github');

    await call(home, { op: 'lock' });
    // Après lock, le démon ne détient plus rien.
    const after = await call<StatusPayload>(home, { op: 'status' });
    expect(after.unlocked).toBe(false);
    expect(after.items).toBeNull();
  });

  test('les opérations refusent un coffre verrouillé', async () => {
    const home = await tempVault();
    await ensureBroker(home);

    await expect(call(home, { op: 'get', name: 'x' })).rejects.toThrow(/verrouillé/);
    await expect(
      call(home, { op: 'add', options: { name: 'x', type: 'note', value: 'y', tags: [] } }),
    ).rejects.toThrow(/verrouillé/);
  });

  test('un mauvais mot de passe ne déverrouille pas', async () => {
    const home = await tempVault();
    await ensureBroker(home);

    await expect(call(home, { op: 'unlock', password: 'faux' })).rejects.toThrow(/incorrect/);
    const status = await call<StatusPayload>(home, { op: 'status' });
    expect(status.unlocked).toBe(false);
  });

  test('relire les demandes en boucle ne repousse pas l’auto-lock', async () => {
    process.env.HUSH_AUTO_LOCK = '1';
    const home = await tempVault();
    await ensureBroker(home);
    const { session } = await call<StatusPayload>(home, { op: 'unlock', password: PASSWORD });

    // Ce que fait une TUI ouverte et laissée seule.
    const deadline = Date.now() + 8000;
    let locked = false;
    while (!locked && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 200));
      await tryCall(home, { session, op: 'requests', pendingOnly: true });
      locked = !(await call<StatusPayload>(home, { op: 'status' })).unlocked;
    }
    expect(locked).toBe(true);
  });

  test("l'auto-lock efface la clé après inactivité", async () => {
    process.env.HUSH_AUTO_LOCK = '1';
    const home = await tempVault();
    await ensureBroker(home);

    await call(home, { op: 'unlock', password: PASSWORD });
    expect((await call<StatusPayload>(home, { op: 'status' })).unlocked).toBe(true);

    // On attend l'événement plutôt qu'un délai fixe : pas de test instable.
    const deadline = Date.now() + 8000;
    let locked = false;
    while (Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 200));
      const status = await call<StatusPayload>(home, { op: 'status' });
      if (!status.unlocked) {
        locked = true;
        break;
      }
    }

    expect(locked).toBe(true);
    const after = await call<StatusPayload>(home, { op: 'status' });
    expect(after.items).toBeNull();
  });

  test('auto-lock se règle à chaud, se journalise et survit au redémarrage', async () => {
    const home = await tempVault();
    await ensureBroker(home);
    const unlocked = await call<StatusPayload>(home, { op: 'unlock', password: PASSWORD });
    const session = unlocked.session!;

    await expect(call(home, { op: 'auto-lock', seconds: 120 })).rejects.toThrow(/session/);
    await expect(call(home, { op: 'auto-lock', seconds: 86_401, session })).rejects.toThrow(/invalide/);

    const updated = await call<StatusPayload>(home, { op: 'auto-lock', seconds: 120, session });
    expect(updated.auto_lock_seconds).toBe(120);
    expect((await call<StatusPayload>(home, { op: 'status' })).auto_lock_seconds).toBe(120);
    expect(loadConfig(home).preferences.autoLockSeconds).toBe(120);

    const report = await call<{ entries: Array<{ action: string }> }>(home, { session, op: 'audit' });
    expect(report.entries.some((entry) => entry.action === 'auto-lock')).toBe(true);

    // Redémarrage réel : attendre la fermeture du socket avant d'en relancer un.
    await call(home, { op: 'shutdown' });
    const deadline = Date.now() + 3000;
    while (await tryCall(home, { op: 'status' })) await Bun.sleep(25);
    await ensureBroker(home);
    expect((await call<StatusPayload>(home, { op: 'status' })).auto_lock_seconds).toBe(120);
  });

  test('TuiClient applique l’auto-lock sans redémarrage', async () => {
    const home = await tempVault();
    const tui = new TuiClient(home);
    await tui.unlock(PASSWORD);

    await tui.setAutoLock(300);
    expect((await tui.status())!.auto_lock_seconds).toBe(300);
    expect(loadConfig(home).preferences.autoLockSeconds).toBe(300);
  });

  test('shutdown arrête le démon', async () => {
    const home = await tempVault();
    await ensureBroker(home);
    await call(home, { op: 'shutdown' });

    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(await tryCall(home, { op: 'ping' })).toBeNull();
  });

  test('edit, history, rollback et corbeille via le démon', async () => {
    let session = '';
    const home = await tempVault();
    await ensureBroker(home);
    session = (await call<StatusPayload>(home, { op: 'unlock', password: PASSWORD })).session!;

    await call(home, {
      session,
      op: 'add',
      options: { name: 'x', type: 'password', value: 'v1', tags: ['dev'] },
    });
    await call(home, { session, op: 'edit', name: 'x', patch: { value: 'v2' } });

    const history = await call<{ versions: Array<{ version: number; changes: string[] }> }>(home, {
      session,
      op: 'history',
      name: 'x',
    });
    expect(history.versions).toHaveLength(2);
    expect(history.versions[1].changes).toContain('valeur');

    await call(home, { session, op: 'rollback', name: 'x', version: 1 });
    expect((await call<ItemFull>(home, { session, op: 'get', name: 'x' })).value).toBe('v1');

    await call(home, { session, op: 'rm', name: 'x' });
    expect(await tryCall(home, { op: 'get', name: 'x' })).toBeNull();

    const trash = await call<ItemSummary[]>(home, { session, op: 'list', trash: true });
    expect(trash).toHaveLength(1);
    expect(trash[0].deleted_at).not.toBeNull();

    await call(home, { session, op: 'restore', name: 'x' });
    expect((await call<ItemFull>(home, { session, op: 'get', name: 'x' })).value).toBe('v1');

    await call(home, { session, op: 'purge', name: 'x' });
    expect(await call<ItemSummary[]>(home, { session, op: 'list', trash: true })).toHaveLength(0);
  });
});
