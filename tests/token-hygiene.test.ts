// SPDX-License-Identifier: AGPL-3.0-or-later
/** Jetons morts effacés, demande attendue en ligne de commande, prêt par sélection. */
import { afterEach, describe, expect, test } from 'bun:test';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { loadConfig, saveConfig } from '../src/config.ts';
import { openDb } from '../src/db.ts';
import { checkIntegrity } from '../src/integrity.ts';
import { lendChoices, parseSelection } from '../src/lend.ts';
import { executeAdminOp } from '../src/ops.ts';
import { denyRequest, listRequests } from '../src/requests.ts';
import { createToken, listTokensFull, purgeTokens, revokeToken } from '../src/tokens.ts';
import { addItem, initVault, unlockVault, type VaultContext } from '../src/vault.ts';
import { removeDir } from './support/rm.ts';
import { approveAsShown } from './support/approve.ts';

const ROOT = join(import.meta.dir, '..');
const PASSWORD = 'correct horse battery staple';
const dirs: string[] = [];

afterEach(() => {
  for (const dir of dirs.splice(0)) removeDir(dir);
});

async function setup(): Promise<{ home: string; ctx: VaultContext }> {
  const home = mkdtempSync(join(tmpdir(), 'hush-hygiene-'));
  dirs.push(home);
  const path = join(home, 'vault.db');
  const db = openDb(path, { create: true });
  await initVault(db, path, PASSWORD);
  const ctx = await unlockVault(db, path, PASSWORD);
  addItem(ctx, { name: 'deploy-key', type: 'api_token', value: 'S3CRET', tags: ['ci'] });
  addItem(ctx, { name: 'readme', type: 'note', value: 'n', tags: ['ci'] });
  return { home, ctx };
}

const env = { ...process.env, HUSH_SESSION: '', HUSH_TOKEN: '', HUSH_PASSWORD: '' };
const spawn = (home: string, args: string[], extra: Record<string, string> = {}) =>
  Bun.spawn(['bun', 'run', 'src/main.ts', ...args, '--home', home], {
    cwd: ROOT,
    env: { ...env, ...extra },
    stdin: 'ignore',
    stdout: 'pipe',
    stderr: 'pipe',
  });

const options = { name: 'bot', tags: ['ci'], types: [], items: [], ttlSeconds: 3600, uses: null };

describe('purge et révocation', () => {
  test('purge efface les jetons morts, garde les vivants et le sceau reste bon', async () => {
    const { ctx } = await setup();
    const dead = createToken(ctx, { ...options, name: 'ancien' });
    createToken(ctx, { ...options, name: 'vivant' });
    revokeToken(ctx.db, dead.row.id);

    await executeAdminOp(ctx, { op: 'token.purge' }, { kind: 'local' });
    expect(listTokensFull(ctx).map((row) => row.name)).toEqual(['vivant']);
    expect(checkIntegrity(ctx)).toBe('ok');
    expect(purgeTokens(ctx).removed).toBe(0);
  });

  test('revoke --for révoque tous les jetons d’un bénéficiaire, et le défaut dure 1 h', async () => {
    const { home, ctx } = await setup();
    ctx.db.close();
    const password = { HUSH_PASSWORD: PASSWORD };

    for (const who of ['opencode', 'opencode', 'autre']) {
      const proc = spawn(home, ['token', 'create', '--for', who, '--tag', 'ci', '--json'], password);
      const created = JSON.parse(await new Response(proc.stdout).text()) as { expires_at: number; created_at: number };
      expect(Math.round((created.expires_at - created.created_at) / 1000)).toBe(3600);
    }

    const revoke = spawn(home, ['token', 'revoke', '--for', 'opencode', '--json'], password);
    expect((JSON.parse(await new Response(revoke.stdout).text()) as { ids: string[] }).ids).toHaveLength(2);

    const list = spawn(home, ['token', 'list', '--json'], password);
    const rows = (await new Response(list.stdout).text())
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line) as { name: string; status: string });
    const flat = rows.flat() as Array<{ name: string; status: string }>;
    expect(flat.filter((row) => row.status === 'actif').map((row) => row.name)).toEqual(['autre']);
  });
});

describe('hush get --wait', () => {
  /** Attend la demande déposée par le processus, puis décide à la place de l’humain. */
  async function decide(ctx: VaultContext, decision: 'approve' | 'deny'): Promise<void> {
    const deadline = Date.now() + 20_000;
    while (Date.now() < deadline) {
      const [request] = listRequests(ctx, { pendingOnly: true });
      if (request) {
        if (decision === 'approve') approveAsShown(ctx, request.id, { allowSensitive: true });
        else denyRequest(ctx, request.id);
        return;
      }
      await Bun.sleep(100);
    }
    throw new Error('aucune demande reçue');
  }

  test('sans jeton ni mot de passe, une approbation suffit', async () => {
    const { home, ctx } = await setup();
    const agent = spawn(home, ['get', 'deploy-key', '--wait', '30', '--reason', 'déploiement']);
    await decide(ctx, 'approve');
    expect(await agent.exited).toBe(0);
    expect((await new Response(agent.stdout).text()).trim()).toBe('S3CRET');
  });

  test('un refus sort en 2 sans rien livrer', async () => {
    const { home, ctx } = await setup();
    const agent = spawn(home, ['get', 'deploy-key', '--wait', '30']);
    await decide(ctx, 'deny');
    expect(await agent.exited).toBe(2);
    expect(await new Response(agent.stdout).text()).toBe('');
  });

  test('sans réponse, la commande s’arrête au délai', async () => {
    const { home } = await setup();
    const agent = spawn(home, ['get', 'deploy-key', '--wait', '1']);
    expect(await agent.exited).toBe(2);
  });
});

describe('hush lend', () => {
  test('un contexte distant est refusé avant de lister quoi que ce soit', async () => {
    const { home, ctx } = await setup();
    ctx.db.close();
    const config = loadConfig(home);
    config.vaults.serveur = { name: 'serveur', label: 'serveur', target: 'ssh://exemple.invalid', clientId: 'x', fingerprint: 'x' };
    saveConfig(home, config);

    const lend = spawn(home, ['lend', '--context', 'serveur'], { HUSH_PASSWORD: PASSWORD });
    expect(await lend.exited).toBe(1);
    expect(await new Response(lend.stderr).text()).toContain('coffre local');
  });

  const item = (name: string, tags: string[]) => ({ id: name, name, type: 'note' as const, tags, updated_at: 0, deleted_at: null });
  const choices = lendChoices([item('b', ['dev']), item('a', ['ci', 'dev'])]);

  test('le périmètre vient des numéros affichés', () => {
    expect(parseSelection('1, t2', choices)).toEqual({ items: ['a'], tags: ['dev'] });
  });

  test('un numéro hors liste ou une saisie vide est refusé', () => {
    expect(() => parseSelection('3', choices)).toThrow();
    expect(() => parseSelection('t9', choices)).toThrow();
    expect(() => parseSelection('dev', choices)).toThrow();
    expect(() => parseSelection('  ', choices)).toThrow();
  });
});
