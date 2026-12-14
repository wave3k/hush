// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * Un tag anodin n'accorde pas un mot de passe root ajouté plus tard : les
 * secrets sensibles n'entrent dans un jeton à tag que par acceptation explicite.
 */
import { afterEach, describe, expect, test } from 'bun:test';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openDb } from '../src/db.ts';
import { executeOp, type ItemFull } from '../src/ops.ts';
import { createToken, readWithToken } from '../src/tokens.ts';
import { initVault, unlockVault, type ItemType, type VaultContext } from '../src/vault.ts';
import { removeDir } from './support/rm.ts';

const PASSWORD = 'correct horse battery staple';
const dirs: string[] = [];

afterEach(() => {
  for (const dir of dirs.splice(0)) removeDir(dir);
});

async function setup(): Promise<VaultContext> {
  const dir = mkdtempSync(join(tmpdir(), 'hush-sensitive-'));
  dirs.push(dir);
  const path = join(dir, 'vault.db');
  const db = openDb(path, { create: true });
  await initVault(db, path, PASSWORD);
  return unlockVault(db, path, PASSWORD);
}

const base = { name: 'dev-agent', tags: ['dev'], types: [], items: [], ttlSeconds: 3600, uses: null };
const add = (ctx: VaultContext, name: string, type: ItemType, tags: string[] = ['dev']) =>
  executeOp(ctx, { op: 'add', options: { name, type, value: `V-${name}`, tags } });
const get = (ctx: VaultContext, token: string, name: string) =>
  (readWithToken(ctx.db, token, { op: 'get', name }) as ItemFull).value;

describe('secrets sensibles et périmètre par tag', () => {
  test('sans acceptation, un mot de passe ajouté ensuite sous le tag reste hors du jeton', async () => {
    const ctx = await setup();
    const created = createToken(ctx, base);
    expect(created.sensitiveCovered).toBe(false);

    await add(ctx, 'db-root-pass', 'password');
    await add(ctx, 'notes-dev', 'note');

    expect(() => get(ctx, created.token, 'db-root-pass')).toThrow();
    expect(get(ctx, created.token, 'notes-dev')).toBe('V-notes-dev');
  });

  test('à la création, les sensibles existants sont signalés mais pas emballés', async () => {
    const ctx = await setup();
    await add(ctx, 'github', 'api_token');
    await add(ctx, 'readme', 'note');

    const created = createToken(ctx, base);
    expect(created.sensitive).toEqual(['github']);
    expect(created.items).toBe(1);
    expect(() => get(ctx, created.token, 'github')).toThrow();
    expect(get(ctx, created.token, 'readme')).toBe('V-readme');
  });

  test('avec acceptation, les sensibles présents et futurs sont couverts', async () => {
    const ctx = await setup();
    await add(ctx, 'github', 'api_token');
    const created = createToken(ctx, { ...base, sensitiveOk: true });
    expect(created.sensitiveCovered).toBe(true);

    await add(ctx, 'db-root-pass', 'password');
    expect(get(ctx, created.token, 'github')).toBe('V-github');
    expect(get(ctx, created.token, 'db-root-pass')).toBe('V-db-root-pass');
  });

  test('un secret nommé explicitement est un choix : il reste couvert', async () => {
    const ctx = await setup();
    await add(ctx, 'ci-key', 'ssh_key', []);
    const created = createToken(ctx, { ...base, tags: [], items: ['ci-key'] });
    expect(get(ctx, created.token, 'ci-key')).toBe('V-ci-key');
  });

  test('un filtre de type explicite reste un choix', async () => {
    const ctx = await setup();
    const created = createToken(ctx, { ...base, types: ['password'] });
    await add(ctx, 'wifi', 'password');
    expect(get(ctx, created.token, 'wifi')).toBe('V-wifi');
  });

  test('le renouvellement garde l’acceptation, ou son absence', async () => {
    const ctx = await setup();
    const open = createToken(ctx, { ...base, sensitiveOk: true });
    const closed = createToken(ctx, { ...base, name: 'closed' });
    const { rotateToken } = await import('../src/tokens.ts');

    const open2 = rotateToken(ctx, open.row.id);
    const closed2 = rotateToken(ctx, closed.row.id);
    await add(ctx, 'later', 'password');
    expect(get(ctx, open2.token, 'later')).toBe('V-later');
    expect(() => get(ctx, closed2.token, 'later')).toThrow();
  });
});
