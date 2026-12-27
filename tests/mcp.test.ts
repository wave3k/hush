// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * Flux d'autorisation et serveur MCP : un agent sans jeton demande, l'humain
 * accorde un jeton limité, chiffré pour ce seul processus.
 */
import { afterEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { readAudit } from '../src/audit.ts';
import { openDb } from '../src/db.ts';
import { execAllowed, HushMcp } from '../src/mcp.ts';
import { executeAdminOp } from '../src/ops.ts';
import {
  createRequest,
  denyRequest,
  getRequest,
  listRequests,
  pollRequest,
  sweepRequests,
  type AccessRequest,
} from '../src/requests.ts';
import { generateKeyPair } from '../src/sealed.ts';
import { readWithToken } from '../src/tokens.ts';
import { addItem, initVault, unlockVault, type VaultContext } from '../src/vault.ts';
import { VERSION } from '../src/version.ts';
import pkg from '../package.json';
import { removeDir } from './support/rm.ts';
import { approveAsShown } from './support/approve.ts';

const ROOT = join(import.meta.dir, '..');
const PASSWORD = 'correct horse battery staple';
const LOCAL = { kind: 'local' } as const;
const dirs: string[] = [];

afterEach(() => {
  for (const dir of dirs.splice(0)) removeDir(dir);
});

async function setup(): Promise<{ home: string; ctx: VaultContext }> {
  const home = mkdtempSync(join(tmpdir(), 'hush-mcp-'));
  dirs.push(home);
  const path = join(home, 'vault.db');
  const db = openDb(path, { create: true });
  await initVault(db, path, PASSWORD);
  const ctx = await unlockVault(db, path, PASSWORD);
  addItem(ctx, { name: 'github', type: 'api_token', value: 'ghp_valeur', tags: ['ci'] });
  addItem(ctx, { name: 'npm', type: 'api_token', value: 'npm_valeur', tags: ['ci'] });
  addItem(ctx, { name: 'banque', type: 'password', value: 'secret-perso', tags: ['perso'] });
  return { home, ctx };
}

const body = (target: string, kind: 'item' | 'tag' = 'item') => ({
  kind,
  target,
  reason: 'déployer la CI',
  requester: 'mcp:essai',
});

describe('demandes d’accès', () => {
  test('une demande se dépose sans VMK, et son contenu n’est pas en clair', async () => {
    const { ctx } = await setup();
    const keys = generateKeyPair();
    const agent = openDb(ctx.path);
    const id = createRequest(agent, body('github'), keys.publicRaw);
    agent.close();

    ctx.db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
    const raw = readFileSync(ctx.path).toString('latin1');
    expect(raw).not.toContain('déployer la CI');
    expect(raw).not.toContain('mcp:essai');

    const [request] = listRequests(ctx, { pendingOnly: true });
    expect(request).toMatchObject({ id, kind: 'item', target: 'github', reason: 'déployer la CI', status: 'pending' });
    expect(readAudit(ctx).entries[0]).toMatchObject({ action: 'request', actor: { kind: 'agent', label: 'mcp:essai' } });
    expect(readAudit(ctx).entries[0]?.detail).toContain('déclaré');
  });

  test('approuver : un jeton d’un usage, lisible par le seul demandeur', async () => {
    const { ctx } = await setup();
    const keys = generateKeyPair();
    const id = createRequest(ctx.db, body('github'), keys.publicRaw);
    const approved = approveAsShown(ctx, id.slice(0, 4), { allowSensitive: true });
    expect(approved.status).toBe('approved');
    expect(approved.token).toMatchObject({ uses_left: 1, name: `mcp:essai #${id}` });

    const state = pollRequest(ctx.db, id, keys.privateKey, keys.publicRaw);
    expect(state.status).toBe('approved');
    const value = readWithToken(ctx.db, state.token!, { op: 'get', name: 'github' }) as { value: string };
    expect(value.value).toBe('ghp_valeur');
    // Un seul usage, et rien d’autre que le secret demandé.
    expect(() => readWithToken(ctx.db, state.token!, { op: 'get', name: 'github' })).toThrow();

    // Un autre processus (autre clé) ne peut pas récupérer le jeton.
    const other = generateKeyPair();
    expect(() => pollRequest(ctx.db, id, other.privateKey, other.publicRaw)).toThrow();
  });

  test('un accès par tag couvre le tag, pas le reste', async () => {
    const { ctx } = await setup();
    const keys = generateKeyPair();
    const id = createRequest(ctx.db, body('ci', 'tag'), keys.publicRaw);
    const approved = approveAsShown(ctx, id, { ttlSeconds: 300, allowSensitive: true });
    expect(approved.token?.uses_left).toBeNull();

    const token = pollRequest(ctx.db, id, keys.privateKey, keys.publicRaw).token!;
    expect(readWithToken(ctx.db, token, { op: 'get', name: 'npm' })).toMatchObject({ value: 'npm_valeur' });
    expect(() => readWithToken(ctx.db, token, { op: 'get', name: 'banque' })).toThrow();
  });

  test('refus, expiration, secret inexistant, double décision', async () => {
    const { ctx } = await setup();
    const keys = generateKeyPair();

    const denied = createRequest(ctx.db, body('github'), keys.publicRaw);
    denyRequest(ctx, denied);
    expect(pollRequest(ctx.db, denied, keys.privateKey, keys.publicRaw)).toMatchObject({ status: 'denied', token: null });
    expect(() => approveAsShown(ctx, denied)).toThrow('déjà refusée');

    const missing = createRequest(ctx.db, body('inexistant'), keys.publicRaw);
    expect(() => approveAsShown(ctx, missing)).toThrow('aucun secret');

    const late = createRequest(ctx.db, body('github'), keys.publicRaw);
    sweepRequests(ctx.db, Date.now() + 11 * 60 * 1000);
    expect(pollRequest(ctx.db, late, keys.privateKey, keys.publicRaw).status).toBe('expired');
  });

  test('approbation et refus sont consignés, avec la durée accordée', async () => {
    const { ctx } = await setup();
    const keys = generateKeyPair();
    const id = createRequest(ctx.db, body('github'), keys.publicRaw);
    await executeAdminOp(ctx, { op: 'approve', id, digest: getRequest(ctx, id).digest, uses: 3, allowSensitive: true }, LOCAL);

    const entry = readAudit(ctx).entries[0];
    expect(entry).toMatchObject({ action: 'approve', item: { name: 'github' }, outcome: 'ok' });
    expect(entry.detail).toContain('3 usages');
    const listed = (await executeAdminOp(ctx, { op: 'requests' }, LOCAL)) as AccessRequest[];
    expect(listed[0].status).toBe('approved');
  });
});

describe('serveur MCP', () => {
  async function server(home: string, token?: string): Promise<HushMcp> {
    const previous = process.env.HUSH_TOKEN;
    if (token) process.env.HUSH_TOKEN = token;
    else delete process.env.HUSH_TOKEN;
    const mcp = new HushMcp(home);
    if (previous === undefined) delete process.env.HUSH_TOKEN;
    else process.env.HUSH_TOKEN = previous;
    await mcp.handle({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', clientInfo: { name: 'essai' } } });
    return mcp;
  }

  const call = async (mcp: HushMcp, name: string, args: Record<string, unknown> = {}) => {
    const reply = (await mcp.handle({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name, arguments: args } })) as {
      result: { content: Array<{ text: string }>; isError?: boolean };
    };
    return { text: reply.result.content[0].text, error: reply.result.isError === true };
  };

  test('initialize et tools/list', async () => {
    const { home } = await setup();
    const mcp = new HushMcp(home);
    const init = (await mcp.handle({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', clientInfo: { name: 'essai' } } })) as {
      result: { protocolVersion: string; capabilities: object };
    };
    expect(init.result.protocolVersion).toBe('2025-06-18');
    expect(mcp.requester).toBe('mcp:essai');
    expect(await mcp.handle({ jsonrpc: '2.0', method: 'notifications/initialized' })).toBeNull();

    const tools = (await mcp.handle({ jsonrpc: '2.0', id: 2, method: 'tools/list' })) as { result: { tools: Array<{ name: string }> } };
    const names = tools.result.tools.map((tool) => tool.name);
    // hush_exec n'est annoncé qu'en local ou si l'humain l'a voulu (voir mcp-exec.test.ts).
    expect(names).toEqual([
      'hush_status',
      'hush_list',
      ...(execAllowed().enabled ? ['hush_exec'] : []),
      'hush_get_secret',
      'hush_request_access',
      'hush_add_secret',
      'hush_list_grants',
    ]);
    // Noms compatibles avec les API qui refusent les points.
    for (const name of names) expect(name).toMatch(/^[a-zA-Z0-9_-]{1,64}$/);

    const unknown = (await mcp.handle({ jsonrpc: '2.0', id: 3, method: 'nope' })) as { error: { code: number } };
    expect(unknown.error.code).toBe(-32601);
    mcp.close();
  });

  test('par défaut, rien : la liste est vide et une lecture devient une demande', async () => {
    const { home } = await setup();
    const mcp = await server(home);
    expect((await call(mcp, 'hush_list')).text).toContain('Aucun secret accessible');

    const pending = await call(mcp, 'hush_get_secret', { name: 'github', reason: 'CI', wait_seconds: 0 });
    expect(pending.error).toBe(false);
    expect(pending.text).toMatch(/Demande [0-9a-f]{16} en attente/);
    mcp.close();
  });

  test('l’agent attend, l’humain approuve, la valeur arrive', async () => {
    const { home, ctx } = await setup();
    const mcp = await server(home);

    const waiting = call(mcp, 'hush_get_secret', { name: 'github', reason: 'déployer', wait_seconds: 20 });
    // L'humain, dans un autre processus, voit la demande et l'accorde.
    let request: AccessRequest | undefined;
    for (let i = 0; i < 40 && !request; i += 1) {
      await Bun.sleep(100);
      request = listRequests(ctx, { pendingOnly: true })[0];
    }
    expect(request).toMatchObject({ target: 'github', requester: 'mcp:essai', reason: 'déployer' });
    approveAsShown(ctx, request!.id, { allowSensitive: true });

    const result = await waiting;
    expect(result.error).toBe(false);
    expect(JSON.parse(result.text)).toMatchObject({ name: 'github', value: 'ghp_valeur' });

    const grants = JSON.parse((await call(mcp, 'hush_list_grants')).text) as Array<{ status: string; usable: boolean }>;
    expect(grants[0]).toMatchObject({ status: 'approuvée', usable: false });
    mcp.close();
  });

  test('un refus est rendu comme une erreur', async () => {
    const { home, ctx } = await setup();
    const mcp = await server(home);
    const waiting = call(mcp, 'hush_request_access', { tag: 'ci', reason: 'build', wait_seconds: 20 });
    let request: AccessRequest | undefined;
    for (let i = 0; i < 40 && !request; i += 1) {
      await Bun.sleep(100);
      request = listRequests(ctx, { pendingOnly: true })[0];
    }
    denyRequest(ctx, request!.id);
    const result = await waiting;
    expect(result.error).toBe(true);
    expect(result.text).toContain('refusé');
    mcp.close();
  });

  test('avec HUSH_TOKEN, le jeton sert directement dans son périmètre', async () => {
    const { home, ctx } = await setup();
    const created = (await executeAdminOp(
      ctx,
      { op: 'token.create', options: { sensitiveOk: true, name: 'ci-bot', tags: ['ci'], types: [], items: [], ttlSeconds: 3600, uses: null } },
      LOCAL,
    )) as { token: string };
    const mcp = await server(home, created.token);

    expect(JSON.parse((await call(mcp, 'hush_get_secret', { name: 'npm' })).text).value).toBe('npm_valeur');
    expect(JSON.parse((await call(mcp, 'hush_list')).text).map((item: { name: string }) => item.name).sort()).toEqual(['github', 'npm']);
    // Hors périmètre, sans raison : on ne dérange pas l'humain.
    expect((await call(mcp, 'hush_get_secret', { name: 'banque' })).error).toBe(true);
    expect(listRequests(ctx, { pendingOnly: true })).toHaveLength(0);
    mcp.close();
  });

  test('stdio : une ligne JSON par message', async () => {
    const { home } = await setup();
    const proc = Bun.spawn(['bun', 'run', 'src/main.ts', 'mcp', '--home', home], {
      cwd: ROOT,
      env: { ...process.env, HUSH_TOKEN: '', HUSH_SESSION: '', HUSH_PASSWORD: '' },
      stdin: 'pipe',
      stdout: 'pipe',
      stderr: 'pipe',
    });
    proc.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18' } })}\n`);
    proc.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' })}\n`);
    proc.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list' })}\n`);
    proc.stdin.end();
    const out = await new Response(proc.stdout).text();
    await proc.exited;

    const lines = out.trim().split('\n').map((line) => JSON.parse(line) as { id: number; result: Record<string, unknown> });
    expect(lines.map((line) => line.id)).toEqual([1, 2]);
    expect(lines[0].result.serverInfo).toEqual({ name: 'hush', version: VERSION });
  });
});

test('la version annoncée est celle de package.json', () => {
  expect(VERSION).toBe(pkg.version);
});
