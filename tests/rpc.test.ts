// SPDX-License-Identifier: AGPL-3.0-or-later
import { afterEach, describe, expect, test } from 'bun:test';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openDb } from '../src/db.ts';
import { initVault } from '../src/vault.ts';
import { createInvite } from '../src/pairing.ts';
import type { Reply } from '../src/broker/protocol.ts';
import { removeDir } from './support/rm.ts';

const ROOT = join(import.meta.dir, '..');
const PASSWORD = 'correct horse battery staple';

const homes: string[] = [];
afterEach(() => {
  for (const dir of homes.splice(0)) removeDir(dir);
});

async function serverVault(): Promise<string> {
  const home = mkdtempSync(join(tmpdir(), 'coldvault-rpc-'));
  homes.push(home);
  const path = join(home, 'vault.db');
  const db = openDb(path, { create: true });
  await initVault(db, path, PASSWORD);
  db.close();
  return home;
}

function rpc(home: string, payload: Record<string, unknown>): Reply {
  const proc = Bun.spawnSync(['bun', 'run', 'src/main.ts', '__rpc'], {
    cwd: ROOT,
    env: { ...process.env, HUSH_HOME: home },
    stdin: Buffer.from(JSON.stringify(payload)),
    stdout: 'pipe',
    stderr: 'pipe',
  });

  const out = proc.stdout.toString().trim();
  if (!out) throw new Error(`pas de réponse : ${proc.stderr.toString()}`);
  return JSON.parse(out) as Reply;
}

function cli(home: string, args: string[]) {
  const proc = Bun.spawnSync(['bun', 'run', 'src/main.ts', ...args], {
    cwd: ROOT,
    env: { ...process.env, HUSH_HOME: home, HUSH_PASSWORD: PASSWORD },
    stdout: 'pipe',
    stderr: 'pipe',
  });
  return { code: proc.exitCode ?? -1, out: proc.stdout.toString(), err: proc.stderr.toString() };
}

const CLIENT = '11111111-2222-3333-4444-555555555555';

describe('RPC distant', () => {
  test("l'empreinte est disponible avant l'appairage", async () => {
    const home = await serverVault();
    const reply = rpc(home, { op: 'fingerprint' });
    expect(reply.ok).toBe(true);
    if (reply.ok) {
      const data = reply.data as { fingerprint: string };
      expect(data.fingerprint).toMatch(/^[a-z]+-[a-z]+-\d{2}$/);
    }
  });

  test('un client non appairé est refusé', async () => {
    const home = await serverVault();
    const reply = rpc(home, { op: 'get', name: 'x', client_id: 'inconnu' });
    expect(reply.ok).toBe(false);
    if (!reply.ok) expect(reply.code).toBe(2);
  });

  test("pair, get, puis code à usage unique", async () => {
    const home = await serverVault();
    cli(home, ['add', 'github', '--type', 'password', '--value', 's3cr3t']);

    const db = openDb(join(home, 'vault.db'));
    const invite = createInvite(db);
    db.close();
    const code = invite.words.join(' ');

    const paired = rpc(home, { op: 'pair', code, client_id: CLIENT, label: 'laptop' });
    expect(paired.ok).toBe(true);

    const reused = rpc(home, { op: 'pair', code, client_id: 'autre', label: 'autre' });
    expect(reused.ok).toBe(false);

    const got = rpc(home, { op: 'get', name: 'github', client_id: CLIENT, password: PASSWORD });
    expect(got.ok).toBe(true);
    if (got.ok) expect((got.data as { value: string }).value).toBe('s3cr3t');
  });

  test('un mauvais code est refusé', async () => {
    const home = await serverVault();
    const reply = rpc(home, {
      op: 'pair',
      code: 'abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon art',
      client_id: CLIENT,
      label: 'laptop',
    });
    expect(reply.ok).toBe(false);
  });

  test('sans mot de passe, un coffre verrouillé refuse', async () => {
    const home = await serverVault();
    const db = openDb(join(home, 'vault.db'));
    const code = createInvite(db).words.join(' ');
    db.close();

    rpc(home, { op: 'pair', code, client_id: CLIENT, label: 'laptop' });

    const reply = rpc(home, { op: 'get', name: 'x', client_id: CLIENT });
    expect(reply.ok).toBe(false);
    if (!reply.ok) {
      expect(reply.code).toBe(2);
      expect(reply.error).toMatch(/mot de passe requis/);
    }
  });

  test('révoquer un client coupe son accès', async () => {
    const home = await serverVault();
    cli(home, ['add', 'github', '--type', 'password', '--value', 's3cr3t']);

    const db = openDb(join(home, 'vault.db'));
    const code = createInvite(db).words.join(' ');
    db.close();

    rpc(home, { op: 'pair', code, client_id: CLIENT, label: 'laptop' });
    expect(rpc(home, { op: 'get', name: 'github', client_id: CLIENT, password: PASSWORD }).ok).toBe(true);

    const revoked = rpc(home, { op: 'unpair', id: CLIENT, client_id: CLIENT, password: PASSWORD });
    expect(revoked.ok).toBe(true);

    const after = rpc(home, { op: 'get', name: 'github', client_id: CLIENT, password: PASSWORD });
    expect(after.ok).toBe(false);
    if (!after.ok) expect(after.code).toBe(2);
  });
});
