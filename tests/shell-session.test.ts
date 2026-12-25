// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * Un agent lancé depuis un shell déverrouillé hérite de HUSH_SESSION.
 * - cette session ne suffit pas pour approuver, créer ou renouveler un jeton ;
 * - la TUI n'en hérite pas ;
 * - « unlock » et « hush mcp » préviennent.
 */
import { afterEach, describe, expect, test } from 'bun:test';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openDb } from '../src/db.ts';
import { initVault } from '../src/vault.ts';
import { ensureBroker } from '../src/broker/spawn.ts';
import { call, tryCall } from '../src/broker/client.ts';
import type { StatusPayload } from '../src/broker/protocol.ts';
import { TuiClient } from '../src/tui/client.ts';
import { removeDir } from './support/rm.ts';

const ROOT = join(import.meta.dir, '..');
const PASSWORD = 'correct horse battery staple';
const homes: string[] = [];

afterEach(async () => {
  delete process.env.HUSH_SESSION;
  for (const home of homes.splice(0)) {
    await tryCall(home, { op: 'shutdown' });
    removeDir(home);
  }
});

async function unlockedVault(): Promise<{ home: string; session: string }> {
  const home = mkdtempSync(join(tmpdir(), 'hush-shell-session-'));
  homes.push(home);
  const path = join(home, 'vault.db');
  const db = openDb(path, { create: true });
  await initVault(db, path, PASSWORD);
  db.close();

  await ensureBroker(home);
  const { session } = await call<StatusPayload>(home, { op: 'unlock', password: PASSWORD });
  await call(home, { session, op: 'add', options: { name: 'github', type: 'password', value: 's3cr3t', tags: ['dev'] } });
  return { home, session: session! };
}

async function cli(home: string, args: string[], env: Record<string, string> = {}) {
  const proc = Bun.spawn(['bun', 'run', 'src/main.ts', ...args, '--home', home], {
    cwd: ROOT,
    env: { ...process.env, HUSH_PASSWORD: '', HUSH_SESSION: '', HUSH_TOKEN: '', HUSH_LANG: 'fr', ...env },
    stdin: 'ignore',
    stdout: 'pipe',
    stderr: 'pipe',
  });
  const [out, err] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text()]);
  return { code: await proc.exited, out, err };
}

const options = { name: 'bot', tags: [], types: [], items: ['github'], ttlSeconds: 3600, uses: null };

describe('session de shell', () => {
  test('créer, renouveler ou approuver redemande le mot de passe maître', async () => {
    const { home, session } = await unlockedVault();

    for (const op of [
      { op: 'token.create', options },
      { op: 'token.rotate', id: 'abcdef12' },
      { op: 'approve', id: 'abcdef12', digest: 'd' },
    ] as const) {
      await expect(call(home, { ...op, session })).rejects.toThrow(/mot de passe maître/);
    }
    expect(await call<unknown[]>(home, { session, op: 'token.list' })).toEqual([]);

    const created = await call<{ token: string }>(home, { session, op: 'token.create', options, password: PASSWORD });
    expect(created.token).toMatch(/^hush_/);

    // En dernier : un essai faux déclenche la temporisation des tentatives.
    await expect(call(home, { session, op: 'token.create', options, password: 'faux' })).rejects.toThrow(/incorrect/);
  });

  test('le mot de passe ne sert qu’à l’appel qui le porte', async () => {
    const { home, session } = await unlockedVault();
    await call(home, { session, op: 'token.create', options, password: PASSWORD });
    await expect(call(home, { session, op: 'token.create', options })).rejects.toThrow(/mot de passe maître/);
  });

  test('une session ouverte pour la TUI en est dispensée', async () => {
    const { home } = await unlockedVault();
    const { session } = await call<StatusPayload>(home, { op: 'unlock', password: PASSWORD, grant: true });
    expect((await call<{ token: string }>(home, { session, op: 'token.create', options })).token).toMatch(/^hush_/);
  });

  test('CLI : sans mot de passe, refus ; avec, le jeton est créé', async () => {
    const { home, session } = await unlockedVault();
    const args = ['token', 'create', '--for', 'agent', '--item', 'github', '--ttl', '1h', '--json'];

    const agent = await cli(home, args, { HUSH_SESSION: session });
    expect(agent.code).toBe(2);
    expect(agent.err).toContain('HUSH_PASSWORD');
    expect(agent.out).toBe('');

    const human = await cli(home, args, { HUSH_SESSION: session, HUSH_PASSWORD: PASSWORD });
    expect(human.code).toBe(0);
    expect(JSON.parse(human.out).token).toMatch(/^hush_/);
  }, 60_000);

  test('la TUI n’hérite pas de HUSH_SESSION', async () => {
    const { home, session } = await unlockedVault();
    process.env.HUSH_SESSION = session;
    const tui = new TuiClient(home);
    expect((await tui.status())?.unlocked).toBe(false);

    await tui.unlock(PASSWORD);
    expect((await tui.status())?.unlocked).toBe(true);
    expect((await tui.createToken(options)).token).toMatch(/^hush_/);
  });

  test('unlock prévient de ne pas lancer d’agent depuis ce shell', async () => {
    const { home } = await unlockedVault();
    const shell = await cli(home, ['unlock'], { HUSH_PASSWORD: PASSWORD });
    expect(shell.code).toBe(0);
    expect(shell.err).toContain('Ne lance pas d’agent depuis ce shell');
    expect(shell.out).toMatch(/^export HUSH_SESSION='hushs_[\w-]+';\n$/);
  });

  test('hush mcp signale une session héritée', async () => {
    const { home, session } = await unlockedVault();
    const run = async (env: Record<string, string>) => {
      const proc = Bun.spawn(['bun', 'run', 'src/main.ts', 'mcp', '--home', home], {
        cwd: ROOT,
        env: { ...process.env, HUSH_PASSWORD: '', HUSH_SESSION: '', HUSH_TOKEN: '', HUSH_LANG: 'fr', ...env },
        stdin: Buffer.from(`${JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'hush_status' } })}\n`),
        stdout: 'pipe',
        stderr: 'pipe',
      });
      const [out, err] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text()]);
      return { out, err };
    };

    const inherited = await run({ HUSH_SESSION: session });
    expect(inherited.err).toContain('HUSH_SESSION');
    expect(inherited.out).toContain('warning');
    expect(inherited.out).not.toContain(session);

    const clean = await run({});
    expect(clean.err).toBe('');
    expect(clean.out).not.toContain('warning');
  }, 60_000);
});
