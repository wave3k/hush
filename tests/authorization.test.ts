// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * Refus par défaut.
 * - un démon déverrouillé ne sert que les détenteurs d'un jeton de session.
 * - un client distant appairé ne profite jamais du démon déverrouillé du serveur.
 */
import { afterEach, describe, expect, test } from 'bun:test';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { insertClient, openDb } from '../src/db.ts';
import { initVault } from '../src/vault.ts';
import { ensureBroker } from '../src/broker/spawn.ts';
import { call, tryCall } from '../src/broker/client.ts';
import type { ItemFull, Reply, StatusPayload } from '../src/broker/protocol.ts';
import { removeDir } from './support/rm.ts';

const ROOT = join(import.meta.dir, '..');
const PASSWORD = 'correct horse battery staple';
const CLIENT = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee';
const homes: string[] = [];

afterEach(async () => {
  for (const home of homes.splice(0)) {
    await tryCall(home, { op: 'shutdown' });
    removeDir(home);
  }
});

/** Coffre avec un item, un client appairé, et le démon déverrouillé. */
async function unlockedVault(): Promise<{ home: string; session: string }> {
  const home = mkdtempSync(join(tmpdir(), 'coldvault-authz-'));
  homes.push(home);
  const path = join(home, 'vault.db');
  const db = openDb(path, { create: true });
  await initVault(db, path, PASSWORD);
  insertClient(db, { id: CLIENT, label: 'laptop', fingerprint: null, pairedAt: Date.now(), lastSeenAt: null });
  db.close();

  await ensureBroker(home);
  const { session } = await call<StatusPayload>(home, { op: 'unlock', password: PASSWORD });
  await call(home, { session, op: 'add', options: { name: 'github', type: 'password', value: 's3cr3t', tags: [] } });
  return { home, session: session! };
}

/** Sans TTY, sans mot de passe, sans jeton : la situation d'un agent. */
function cli(home: string, args: string[], env: Record<string, string> = {}) {
  const proc = Bun.spawnSync(['bun', 'run', 'src/main.ts', ...args, '--home', home], {
    cwd: ROOT,
    env: { ...process.env, HUSH_PASSWORD: '', HUSH_SESSION: '', HUSH_TOKEN: '', ...env },
    stdin: 'ignore',
    stdout: 'pipe',
    stderr: 'pipe',
  });
  return { code: proc.exitCode ?? -1, out: proc.stdout.toString(), err: proc.stderr.toString() };
}

function rpc(home: string, payload: Record<string, unknown>): Reply {
  const proc = Bun.spawnSync(['bun', 'run', 'src/main.ts', '__rpc'], {
    cwd: ROOT,
    env: { ...process.env, HUSH_HOME: home, HUSH_PASSWORD: '' },
    stdin: Buffer.from(JSON.stringify(payload)),
    stdout: 'pipe',
    stderr: 'pipe',
  });
  return JSON.parse(proc.stdout.toString().trim()) as Reply;
}

describe('démon déverrouillé, refus par défaut', () => {
  test('sans jeton de session, le démon refuse', async () => {
    const { home } = await unlockedVault();
    await expect(call(home, { op: 'get', name: 'github' })).rejects.toThrow(/session requise/);
    await expect(call(home, { op: 'token.list' })).rejects.toThrow(/session requise/);
    await expect(call(home, { op: 'invite' })).rejects.toThrow(/session requise/);
  });

  test('un faux jeton est refusé', async () => {
    const { home } = await unlockedVault();
    await expect(call(home, { session: 'hushs_faux', op: 'get', name: 'github' })).rejects.toThrow(/invalide/);
  });

  test('avec le jeton, l’accès fonctionne', async () => {
    const { home, session } = await unlockedVault();
    const item = await call<ItemFull>(home, { session, op: 'get', name: 'github' });
    expect(item.value).toBe('s3cr3t');
  });

  test('status ne révèle rien sans session', async () => {
    const { home, session } = await unlockedVault();
    const anonymous = await call<StatusPayload>(home, { op: 'status' });
    expect(anonymous.unlocked).toBe(true);
    expect(anonymous.items).toBeNull();
    expect(anonymous.session_valid).toBeNull();

    const owner = await call<StatusPayload>(home, { op: 'status', session });
    expect(owner.items).toBe(1);
    expect(owner.session_valid).toBe(true);
  });

  test('unlock sur un coffre déjà ouvert vérifie le mot de passe', async () => {
    const { home, session } = await unlockedVault();
    await expect(call(home, { op: 'unlock', password: 'faux' })).rejects.toThrow(/incorrect/);

    const second = await call<StatusPayload>(home, { op: 'unlock', password: PASSWORD });
    expect(second.session).toBeDefined();
    expect(second.session).not.toBe(session);
    // Les deux sessions restent valides : deux shells de l'humain.
    expect((await call<StatusPayload>(home, { op: 'status', session })).session_valid).toBe(true);
  });

  test('lock invalide toutes les sessions', async () => {
    const { home, session } = await unlockedVault();
    await call(home, { op: 'lock' });
    await call(home, { op: 'unlock', password: PASSWORD });
    await expect(call(home, { session, op: 'get', name: 'github' })).rejects.toThrow(/invalide/);
  });

  test('CLI : un agent sans session ni mot de passe est refusé', async () => {
    const { home } = await unlockedVault();
    const agent = cli(home, ['get', 'github']);
    expect(agent.code).toBe(2);
    expect(agent.err).toContain('refus par défaut');
    expect(agent.out).not.toContain('s3cr3t');
  });

  test('CLI : le shell qui détient la session lit sans mot de passe', async () => {
    const { home, session } = await unlockedVault();
    const human = cli(home, ['get', 'github'], { HUSH_SESSION: session });
    expect(human.code).toBe(0);
    expect(human.out.trim()).toBe('s3cr3t');
  });

  test('CLI : unlock sous eval n’écrit que la ligne d’export sur stdout', async () => {
    const { home } = await unlockedVault();
    const sh = cli(home, ['unlock'], { HUSH_PASSWORD: PASSWORD });
    expect(sh.code).toBe(0);
    expect(sh.out).toMatch(/^export HUSH_SESSION='hushs_[A-Za-z0-9_-]+';\n$/);

    const fish = cli(home, ['unlock', '--shell', 'fish'], { HUSH_PASSWORD: PASSWORD });
    expect(fish.out).toMatch(/^set -gx HUSH_SESSION 'hushs_[A-Za-z0-9_-]+';\n$/);

    const session = /'(hushs_[^']+)'/.exec(sh.out)![1];
    expect(cli(home, ['get', 'github'], { HUSH_SESSION: session }).out.trim()).toBe('s3cr3t');
  });
});

describe('accès distant, refus par défaut', () => {
  test('client appairé sans mot de passe : refusé, même coffre ouvert', async () => {
    const { home } = await unlockedVault();

    const read = rpc(home, { op: 'get', name: 'github', client_id: CLIENT });
    expect(read.ok).toBe(false);
    if (!read.ok) {
      expect(read.code).toBe(2);
      expect(read.error).toMatch(/mot de passe requis/);
    }

    const mint = rpc(home, {
      op: 'token.create',
      client_id: CLIENT,
      options: { name: 'x', tags: ['dev'], types: [], items: [], ttlSeconds: 3600, uses: null },
    });
    expect(mint.ok).toBe(false);
  });

  test('unlock, lock et shutdown ne passent pas à distance', async () => {
    const { home } = await unlockedVault();
    for (const op of ['shutdown', 'lock', 'unlock']) {
      const reply = rpc(home, { op, client_id: CLIENT, password: PASSWORD });
      expect(reply.ok).toBe(false);
      if (!reply.ok) expect(reply.error).toMatch(/non autorisée à distance/);
    }
    expect((await call<StatusPayload>(home, { op: 'status' })).unlocked).toBe(true);
  });

  test('avec le mot de passe, le client distant lit', async () => {
    const { home } = await unlockedVault();
    const reply = rpc(home, { op: 'get', name: 'github', client_id: CLIENT, password: PASSWORD });
    expect(reply.ok).toBe(true);
    if (reply.ok) expect((reply.data as ItemFull).value).toBe('s3cr3t');
  });
});
