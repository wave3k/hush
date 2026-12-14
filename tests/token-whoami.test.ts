// SPDX-License-Identifier: AGPL-3.0-or-later
/** Le porteur d'un jeton comprend ce qu'il couvre ; les noms neufs n'ont pas d'espace. */
import { afterEach, describe, expect, test } from 'bun:test';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { getToken, openDb } from '../src/db.ts';
import { createToken, maintainKeys, readWithToken, type TokenInfo } from '../src/tokens.ts';
import { addItem, editItem, initVault, unlockVault, type VaultContext } from '../src/vault.ts';
import { removeDir } from './support/rm.ts';

const PASSWORD = 'correct horse battery staple';
const dirs: string[] = [];

afterEach(() => {
  for (const dir of dirs.splice(0)) removeDir(dir);
});

async function setup(): Promise<VaultContext> {
  const dir = mkdtempSync(join(tmpdir(), 'hush-whoami-'));
  dirs.push(dir);
  const path = join(dir, 'vault.db');
  const db = openDb(path, { create: true });
  await initVault(db, path, PASSWORD);
  const ctx = await unlockVault(db, path, PASSWORD);
  addItem(ctx, { name: 'deploy-notes', type: 'note', value: 'n', tags: ['critique'] });
  addItem(ctx, { name: 'gh', type: 'api_token', value: 'ghp', tags: ['critique'] });
  return ctx;
}

const options = { name: 'bot', tags: ['critique'], types: [], items: [], ttlSeconds: 3600, uses: 2 };
const whoami = (ctx: VaultContext, token: string) => readWithToken(ctx.db, token, { op: 'whoami' }) as TokenInfo;

describe('hush whoami', () => {
  test('décrit le périmètre sans consommer d’usage', async () => {
    const ctx = await setup();
    const { token } = createToken(ctx, options);

    const info = whoami(ctx, token);
    expect(info).toMatchObject({
      scope_known: true,
      name: 'bot',
      tags: ['critique'],
      sensitiveOk: false,
      uses_left: 2,
      secrets: ['deploy-notes'],
    });
    expect(whoami(ctx, token).uses_left).toBe(2);
  });

  test('un refus dit ce que le jeton couvre', async () => {
    const ctx = await setup();
    const { token } = createToken(ctx, options);

    expect(() => readWithToken(ctx.db, token, { op: 'get', name: 'gh' })).toThrow(
      /tag:critique · hors secrets sensibles par tag.*hush whoami/,
    );
  });

  test('un jeton plus ancien est complété à la prochaine opération humaine', async () => {
    const ctx = await setup();
    const { token, row } = createToken(ctx, options);
    ctx.db.query('UPDATE tokens SET scope_view = NULL WHERE id = ?').run(row.id);
    expect(whoami(ctx, token)).toMatchObject({ scope_known: false, secrets: ['deploy-notes'] });

    maintainKeys(ctx);
    expect(whoami(ctx, token)).toMatchObject({ scope_known: true, tags: ['critique'] });
  });

  test('le périmètre n’est pas en clair dans le fichier', async () => {
    const ctx = await setup();
    const { row } = createToken(ctx, options);
    const stored = getToken(ctx.db, row.id)!;
    expect(Buffer.from(stored.scopeView!).toString('utf8')).not.toContain('critique');
  });
});

describe('noms sans espace', () => {
  test('la création et le renommage refusent un espace, avec une proposition', async () => {
    const ctx = await setup();
    expect(() => addItem(ctx, { name: 'gh github', type: 'note', value: 'v', tags: [] })).toThrow(/gh-github/);
    expect(() => editItem(ctx, 'gh', { name: 'gh perso' })).toThrow(/gh-perso/);
    expect(editItem(ctx, 'gh', { value: 'nouveau' }).payload.name).toBe('gh');
  });
});
