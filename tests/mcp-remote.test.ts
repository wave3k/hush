// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * Le MCP et « hush get --wait » contre le coffre d'un VPS : le coffre vit dans un
 * autre dossier, joint par un faux `ssh` qui relance « hush __rpc » en local.
 * La commande de hush_exec, elle, tourne ici.
 */
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { chmodSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { readAudit } from '../src/audit.ts';
import { emptyConfig, saveConfig, type ContextEntry } from '../src/config.ts';
import { insertClient, openDb } from '../src/db.ts';
import { HushMcp } from '../src/mcp.ts';
import { RemoteBackend } from '../src/mcpBackend.ts';
import { executeAdminOp } from '../src/ops.ts';
import { denyRequest, listRequests } from '../src/requests.ts';
import { addItem, initVault, unlockVault, type VaultContext } from '../src/vault.ts';
import { removeDir } from './support/rm.ts';
import { WINDOWS } from './support/platform.ts';
import { approveAsShown } from './support/approve.ts';

const ROOT = join(import.meta.dir, '..');
const PASSWORD = 'correct horse battery staple';
const VALUE = 'ghp_valeur_du_vps_123';
const CLIENT = 'client-pc-1234';
const LOCAL = { kind: 'local' } as const;

const dirs: string[] = [];
const saved = { ssh: process.env.HUSH_SSH_BIN, reuse: process.env.HUSH_SSH_REUSE, token: process.env.HUSH_TOKEN };

beforeEach(() => {
  process.env.HUSH_SSH_REUSE = '0';
});

afterEach(() => {
  for (const dir of dirs.splice(0)) removeDir(dir);
  for (const [key, value] of [['HUSH_SSH_BIN', saved.ssh], ['HUSH_SSH_REUSE', saved.reuse], ['HUSH_TOKEN', saved.token]] as const) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
});

/** Un coffre « sur le VPS », un appareil appairé, et un faux ssh qui y mène. */
async function vps(): Promise<{ ctx: VaultContext; entry: ContextEntry; vaultHome: string }> {
  const vaultHome = mkdtempSync(join(tmpdir(), 'hush-vps-'));
  dirs.push(vaultHome);
  const path = join(vaultHome, 'vault.db');
  const db = openDb(path, { create: true });
  await initVault(db, path, PASSWORD);
  const ctx = await unlockVault(db, path, PASSWORD);
  addItem(ctx, { name: 'github', type: 'api_token', value: VALUE, tags: ['ci'] });
  addItem(ctx, { name: 'banque', type: 'password', value: 'secret-perso', tags: [] });
  insertClient(ctx.db, { id: CLIENT, label: 'pc', fingerprint: null, pairedAt: Date.now(), lastSeenAt: null });

  const bin = mkdtempSync(join(tmpdir(), 'hush-fake-ssh-'));
  dirs.push(bin);
  writeFileSync(join(bin, 'ssh'), `#!/bin/sh\nexec env HUSH_HOME='${vaultHome}' bun run '${ROOT}/src/main.ts' __rpc\n`);
  chmodSync(join(bin, 'ssh'), 0o755);
  process.env.HUSH_SSH_BIN = join(bin, 'ssh');

  const entry: ContextEntry = { name: 'vps', target: 'ssh://fakehost', clientId: CLIENT, label: 'pc', fingerprint: 'f' };
  return { ctx, entry, vaultHome };
}

async function server(entry: ContextEntry, token?: string): Promise<HushMcp> {
  if (token) process.env.HUSH_TOKEN = token;
  else delete process.env.HUSH_TOKEN;
  const mcp = new HushMcp(new RemoteBackend(entry));
  delete process.env.HUSH_TOKEN;
  await mcp.handle({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', clientInfo: { name: 'essai' } } });
  return mcp;
}

const call = async (mcp: HushMcp, name: string, args: Record<string, unknown> = {}) => {
  const reply = (await mcp.handle({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name, arguments: args } })) as {
    result: { content: Array<{ text: string }>; isError?: boolean };
  };
  return { text: reply.result.content[0]!.text, error: reply.result.isError === true };
};

describe.skipIf(WINDOWS)('MCP contre un coffre distant', () => {
  test('la demande se dépose sur le VPS, l’humain approuve, la valeur arrive ici', async () => {
    const { ctx, entry } = await vps();
    const mcp = await server(entry);

    const first = await call(mcp, 'hush_request_access', { item: 'github', reason: 'déployer', wait_seconds: 0 });
    expect(first.text).toContain('en attente');

    const [pending] = listRequests(ctx, { pendingOnly: true });
    expect(pending).toMatchObject({ kind: 'item', target: 'github', reason: 'déployer', status: 'pending' });
    expect(pending!.requester).toBe('mcp:essai');
    approveAsShown(ctx, pending!.id, { allowSensitive: true });

    const got = await call(mcp, 'hush_get_secret', { name: 'github' });
    expect(got.error).toBe(false);
    expect(JSON.parse(got.text)).toMatchObject({ name: 'github', value: VALUE });

    // Rien n'a fuité vers un autre secret.
    const outside = await call(mcp, 'hush_get_secret', { name: 'banque', wait_seconds: 0 });
    expect(outside.text).not.toContain('secret-perso');

    const actions = readAudit(ctx).entries.map((e) => `${e.action}:${e.outcome}`);
    expect(actions).toContain('request:ok');
    expect(actions).toContain('get:ok');
    mcp.close();
  });

  test('hush_exec : le secret vient du VPS, la commande tourne ici et ne le rend pas', async () => {
    const { ctx, entry } = await vps();
    const mcp = await server(entry);
    const waiting = call(mcp, 'hush_exec', {
      item: 'github',
      reason: 'test',
      wait_seconds: 30,
      command: ['sh', '-c', 'echo "$GITHUB" | wc -c; hostname'],
    });

    // L'humain traite la demande dès qu'elle est arrivée sur le VPS.
    let id = '';
    for (let i = 0; i < 100 && !id; i += 1) {
      await Bun.sleep(200);
      id = listRequests(ctx, { pendingOnly: true })[0]?.id ?? '';
    }
    expect(id).not.toBe('');
    approveAsShown(ctx, id, { allowSensitive: true });

    const res = await waiting;
    expect(res.error).toBe(false);
    const out = JSON.parse(res.text) as { exit_code: number; stdout: string };
    expect(out.exit_code).toBe(0);
    expect(out.stdout.split('\n')[0]!.trim()).toBe(String(VALUE.length + 1));
    expect(res.text).not.toContain(VALUE);
    mcp.close();
  });

  test('un refus de l’humain est rendu comme tel', async () => {
    const { ctx, entry } = await vps();
    const mcp = await server(entry);
    const waiting = call(mcp, 'hush_get_secret', { name: 'github', reason: 'x', wait_seconds: 30 });
    let id = '';
    for (let i = 0; i < 100 && !id; i += 1) {
      await Bun.sleep(200);
      id = listRequests(ctx, { pendingOnly: true })[0]?.id ?? '';
    }
    expect(id).not.toBe('');
    denyRequest(ctx, id);
    const res = await waiting;
    expect(res.error).toBe(true);
    expect(res.text).toContain('refusé');
    mcp.close();
  });

  test('un jeton créé sur le VPS sert directement : liste, lecture, état', async () => {
    const { ctx, entry } = await vps();
    const created = (await executeAdminOp(
      ctx,
      { op: 'token.create', options: { name: 'bot', tags: [], types: [], items: ['github'], ttlSeconds: 3600, uses: 5 } },
      LOCAL,
    )) as { token: string };

    const mcp = await server(entry, created.token);
    const listed = await call(mcp, 'hush_list');
    expect(JSON.parse(listed.text).map((item: { name: string }) => item.name)).toEqual(['github']);
    expect(JSON.parse((await call(mcp, 'hush_get_secret', { name: 'github' })).text).value).toBe(VALUE);

    const grants = JSON.parse((await call(mcp, 'hush_list_grants')).text) as Array<{ target: string; status: string }>;
    expect(grants[0]).toMatchObject({ target: 'HUSH_TOKEN' });
    const status = JSON.parse((await call(mcp, 'hush_status')).text) as { vault: string; active_grants: number };
    expect(status.vault).toContain('ssh://fakehost');
    expect(status.active_grants).toBe(1);
    mcp.close();
  });

  test('un appareil non appairé ne dépose rien', async () => {
    const { ctx, entry } = await vps();
    const mcp = await server({ ...entry, clientId: 'inconnu' });
    const res = await call(mcp, 'hush_request_access', { item: 'github', reason: 'x', wait_seconds: 0 });
    expect(res.error).toBe(true);
    expect(res.text).toContain('appair');
    expect(listRequests(ctx, { pendingOnly: true })).toHaveLength(0);
    mcp.close();
  });

  test('une demande ne se suit qu’avec la clé qui l’a déposée', async () => {
    const { entry } = await vps();
    const { generateKeyPair } = await import('../src/sealed.ts');
    const mine = generateKeyPair();
    const other = generateKeyPair();
    const backend = new RemoteBackend(entry);
    const id = await backend.createRequest({ kind: 'item', target: 'github', reason: '', requester: 'a' }, mine.publicRaw);
    await expect(backend.pollRequest(id, other.privateKey, other.publicRaw)).rejects.toThrow('ne vient pas de ce processus');
    await expect(backend.pollRequest(id, mine.privateKey, mine.publicRaw)).resolves.toMatchObject({ status: 'pending' });
  });

  test('trop de demandes en attente : le VPS en refuse de nouvelles', async () => {
    const { entry } = await vps();
    const { generateKeyPair } = await import('../src/sealed.ts');
    const backend = new RemoteBackend(entry);
    const keys = generateKeyPair();
    for (let i = 0; i < 20; i += 1) {
      await backend.createRequest({ kind: 'item', target: `secret-${i}`, reason: '', requester: 'a' }, keys.publicRaw);
    }
    await expect(backend.createRequest({ kind: 'item', target: 'un-de-trop', reason: '', requester: 'a' }, keys.publicRaw)).rejects.toThrow(
      'trop de demandes',
    );
  }, 120_000);
});

describe.skipIf(WINDOWS)('hush get --wait contre un coffre distant', () => {
  test('dépose la demande, attend l’humain, rend la valeur', async () => {
    const { ctx, entry } = await vps();
    const clientHome = mkdtempSync(join(tmpdir(), 'hush-client-'));
    dirs.push(clientHome);
    const config = emptyConfig();
    config.default = 'vps';
    config.vaults.vps = entry;
    saveConfig(clientHome, config);

    const proc = Bun.spawn(['bun', 'run', join(ROOT, 'src/main.ts'), 'get', 'github', '--wait', '40', '--reason', 'essai', '--json', '--home', clientHome], {
      cwd: ROOT,
      env: { ...process.env, HUSH_HOME: clientHome, HUSH_PASSWORD: '', HUSH_TOKEN: '' },
      stdout: 'pipe',
      stderr: 'pipe',
    });

    let id = '';
    for (let i = 0; i < 150 && !id; i += 1) {
      await Bun.sleep(200);
      id = listRequests(ctx, { pendingOnly: true })[0]?.id ?? '';
    }
    expect(id).not.toBe('');
    approveAsShown(ctx, id, { allowSensitive: true });

    const [out, err, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
    expect(code).toBe(0);
    expect(err).toContain('hush approve');
    expect(JSON.parse(out)).toMatchObject({ name: 'github', value: VALUE });
  }, 120_000);
});
