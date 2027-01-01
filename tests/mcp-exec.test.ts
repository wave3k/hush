// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * hush_exec : l'agent lance une commande avec un secret sans que la valeur lui
 * revienne. Même jeton, même journal que hush_get_secret.
 */
import { afterEach, describe, expect, test } from 'bun:test';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { readAudit } from '../src/audit.ts';
import { openDb } from '../src/db.ts';
import { execAllowed, HushMcp } from '../src/mcp.ts';
import { redactSecret } from '../src/exec.ts';
import { executeAdminOp } from '../src/ops.ts';
import { addItem, initVault, unlockVault, type VaultContext } from '../src/vault.ts';
import { removeDir } from './support/rm.ts';

const PASSWORD = 'correct horse battery staple';
const VALUE = 'ghp_valeur_secrete_123';
const LOCAL = { kind: 'local' } as const;
const dirs: string[] = [];

afterEach(() => {
  for (const dir of dirs.splice(0)) removeDir(dir);
  delete process.env.HUSH_MCP_EXEC;
  delete process.env.SSH_CONNECTION;
});

async function setup(): Promise<{ home: string; ctx: VaultContext; token: string }> {
  const home = mkdtempSync(join(tmpdir(), 'hush-mcp-exec-'));
  dirs.push(home);
  const path = join(home, 'vault.db');
  const db = openDb(path, { create: true });
  await initVault(db, path, PASSWORD);
  const ctx = await unlockVault(db, path, PASSWORD);
  addItem(ctx, { name: 'github', type: 'api_token', value: VALUE, tags: ['ci'] });
  addItem(ctx, { name: 'banque', type: 'password', value: 'secret-perso', tags: ['perso'] });
  const created = (await executeAdminOp(
    ctx,
    { op: 'token.create', options: { name: 'bot', tags: [], types: [], items: ['github'], ttlSeconds: 3600, uses: null } },
    LOCAL,
  )) as { token: string };
  return { home, ctx, token: created.token };
}

async function server(home: string, token: string): Promise<HushMcp> {
  const previous = process.env.HUSH_TOKEN;
  process.env.HUSH_TOKEN = token;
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
  return { text: reply.result.content[0]!.text, error: reply.result.isError === true };
};

const exec = async (mcp: HushMcp, args: Record<string, unknown>) => {
  const res = await call(mcp, 'hush_exec', { item: 'github', ...args });
  return { ...res, json: res.text.startsWith('{') ? JSON.parse(res.text) : null };
};

describe('hush_exec', () => {
  test('annoncé en premier, et recommandé dans les consignes', async () => {
    const { home, token } = await setup();
    const mcp = await server(home, token);
    const listed = (await mcp.handle({ jsonrpc: '2.0', id: 3, method: 'tools/list' })) as {
      result: { tools: Array<{ name: string; description: string }> };
    };
    const names = listed.result.tools.map((tool) => tool.name);
    expect(names).toContain('hush_exec');
    expect(names.indexOf('hush_exec')).toBeLessThan(names.indexOf('hush_get_secret'));
    expect(listed.result.tools.find((tool) => tool.name === 'hush_get_secret')!.description).toContain('hush_exec');

    const init = (await mcp.handle({ jsonrpc: '2.0', id: 4, method: 'initialize', params: {} })) as {
      result: { instructions: string };
    };
    expect(init.result.instructions).toContain('hush_exec');
    mcp.close();
  });

  test('la commande reçoit la valeur ; l’agent ne la reçoit pas', async () => {
    const { home, token } = await setup();
    const mcp = await server(home, token);

    const res = await exec(mcp, { command: ['sh', '-c', 'test "$GITHUB" = ghp_valeur_secrete_123 && echo ok'] });
    expect(res.error).toBe(false);
    expect(res.json).toMatchObject({ exit_code: 0, stdout: 'ok\n' });
    expect(res.text).not.toContain(VALUE);

    const named = await exec(mcp, { env_name: 'TOKEN_GH', command: ['sh', '-c', 'echo "$TOKEN_GH" | wc -c'] });
    expect(named.json.stdout.trim()).toBe(String(VALUE.length + 1));
    mcp.close();
  });

  test('la valeur est masquée dans la sortie, telle quelle ou encodée', async () => {
    const { home, token } = await setup();
    const mcp = await server(home, token);

    const res = await exec(mcp, {
      command: ['sh', '-c', 'echo "$GITHUB"; printf %s "$GITHUB" | base64; echo "$GITHUB" >&2'],
    });
    expect(res.json.redacted).toBe(true);
    expect(res.json.stdout).toContain('[REDACTED]');
    expect(res.json.stderr).toContain('[REDACTED]');
    expect(res.text).not.toContain(VALUE);
    expect(res.text).not.toContain(Buffer.from(VALUE).toString('base64'));
    mcp.close();
  });

  test('stdin : la valeur passe sur l’entrée standard', async () => {
    const { home, token } = await setup();
    const mcp = await server(home, token);
    const res = await exec(mcp, { stdin: true, command: ['cat'] });
    expect(res.json.stdout).toBe('[REDACTED]');
    const length = await exec(mcp, { stdin: true, command: ['wc', '-c'] });
    expect(length.json.stdout.trim()).toBe(String(VALUE.length));
    mcp.close();
  });

  test('code de sortie non nul, délai dépassé, sortie trop longue', async () => {
    const { home, token } = await setup();
    const mcp = await server(home, token);

    const failed = await exec(mcp, { command: ['sh', '-c', 'echo raté >&2; exit 3'] });
    expect(failed.error).toBe(true);
    expect(failed.json).toMatchObject({ exit_code: 3, stderr: 'raté\n' });

    const slow = await exec(mcp, { command: ['sleep', '10'], timeout_seconds: 1 });
    expect(slow.error).toBe(true);
    expect(slow.json.timed_out).toBe(true);

    const big = await exec(mcp, { command: ['sh', '-c', 'head -c 200000 /dev/zero | tr "\\0" a'] });
    expect(big.json.truncated).toBe(true);
    expect(big.json.stdout.length).toBeLessThanOrEqual(64 * 1024 + 1);
    mcp.close();
  });

  test('le fils ne voit pas les accès au coffre', async () => {
    const { home, token } = await setup();
    process.env.HUSH_TOKEN = token;
    process.env.HUSH_PASSWORD = 'ne-doit-pas-passer';
    try {
      const mcp = await server(home, token);
      const res = await exec(mcp, { command: ['sh', '-c', 'echo "[$HUSH_TOKEN][$HUSH_PASSWORD]"'] });
      expect(res.json.stdout).toBe('[][]\n');
      mcp.close();
    } finally {
      delete process.env.HUSH_TOKEN;
      delete process.env.HUSH_PASSWORD;
    }
  });

  test('refus clairs : paramètres, variable réservée, commande absente, secret hors périmètre', async () => {
    const { home, ctx, token } = await setup();
    const mcp = await server(home, token);

    expect((await exec(mcp, { command: [] })).error).toBe(true);
    expect((await exec(mcp, { command: 'ls' })).error).toBe(true);
    expect((await exec(mcp, { command: ['', 'x'] })).error).toBe(true);
    expect((await call(mcp, 'hush_exec', { command: ['ls'] })).error).toBe(true);

    await expect(exec(mcp, { env_name: 'PATH', command: ['true'] })).resolves.toMatchObject({ error: true });

    const missing = await exec(mcp, { command: ['commande-qui-n-existe-pas-xyz'] });
    expect(missing.error).toBe(true);
    expect(missing.text).toContain('introuvable');

    // Hors périmètre et sans raison : on ne dérange pas l'humain, et rien ne tourne.
    const outside = await call(mcp, 'hush_exec', { item: 'banque', command: ['true'] });
    expect(outside.error).toBe(true);
    expect(outside.text).not.toContain('secret-perso');
    expect(readAudit(ctx).entries.some((entry) => entry.item?.name === 'banque' && entry.outcome === 'ok')).toBe(false);
    mcp.close();
  });

  test('la lecture est journalisée comme celle de hush_get_secret', async () => {
    const { home, ctx, token } = await setup();
    const mcp = await server(home, token);
    await exec(mcp, { command: ['true'] });
    const entry = readAudit(ctx).entries.find((row) => row.item?.name === 'github' && row.actor.kind === 'token');
    expect(entry).toMatchObject({ action: 'get', outcome: 'ok' });
    mcp.close();
  });

  test('par SSH, désactivé tant que l’humain ne l’a pas voulu', async () => {
    const { home, token } = await setup();
    expect(execAllowed({ SSH_TTY: '/dev/pts/1' }).enabled).toBe(false);
    expect(execAllowed({ SSH_TTY: '/dev/pts/1' }).reason).toContain('HUSH_MCP_EXEC=1');
    process.env.SSH_CONNECTION = '1.2.3.4 5555 5.6.7.8 22';
    expect(execAllowed().enabled).toBe(false);

    const mcp = await server(home, token);
    const listed = (await mcp.handle({ jsonrpc: '2.0', id: 3, method: 'tools/list' })) as { result: { tools: Array<{ name: string }> } };
    expect(listed.result.tools.map((tool) => tool.name)).not.toContain('hush_exec');
    const refused = await exec(mcp, { command: ['true'] });
    expect(refused.error).toBe(true);
    expect(refused.text).toContain('HUSH_MCP_EXEC=1');

    process.env.HUSH_MCP_EXEC = '1';
    expect(execAllowed().enabled).toBe(true);
    expect((await exec(mcp, { command: ['true'] })).json.exit_code).toBe(0);

    process.env.HUSH_MCP_EXEC = '0';
    delete process.env.SSH_CONNECTION;
    expect(execAllowed().enabled).toBe(false);
    mcp.close();
  });
});

describe('redactSecret', () => {
  test('formes courantes, valeurs courtes ignorées', () => {
    const value = 'p@ss word/1';
    const text = `a ${value} b ${encodeURIComponent(value)} c ${Buffer.from(value).toString('hex')}`;
    const { text: out, redacted } = redactSecret(text, value);
    expect(redacted).toBe(true);
    expect(out).toBe('a [REDACTED] b [REDACTED] c [REDACTED]');
    expect(redactSecret('abc abc', 'abc')).toEqual({ text: 'abc abc', redacted: false });
  });
});
