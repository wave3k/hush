// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * L'accord porte sur ce que l'humain a lu : le contenu d'une demande et la clé
 * de son demandeur sont remplaçables dans le fichier entre la lecture et
 * « approve ».
 */
import { afterEach, describe, expect, test } from 'bun:test';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { auditPublicKey } from '../src/audit.ts';
import { utf8 } from '../src/crypto.ts';
import { listTokens, openDb } from '../src/db.ts';
import { approveRequest, createRequest, getRequest, listRequests } from '../src/requests.ts';
import { generateKeyPair, sealTo } from '../src/sealed.ts';
import { addItem, initVault, unlockVault, type VaultContext } from '../src/vault.ts';
import { removeDir } from './support/rm.ts';

const PASSWORD = 'correct horse battery staple';
const dirs: string[] = [];

afterEach(() => {
  for (const dir of dirs.splice(0)) removeDir(dir);
});

async function setup(): Promise<{ ctx: VaultContext; id: string }> {
  const dir = mkdtempSync(join(tmpdir(), 'hush-binding-'));
  dirs.push(dir);
  const path = join(dir, 'vault.db');
  const db = openDb(path, { create: true });
  await initVault(db, path, PASSWORD);
  const ctx = await unlockVault(db, path, PASSWORD);
  addItem(ctx, { name: 'readme-key', type: 'note', value: 'peu', tags: [] });
  addItem(ctx, { name: 'root-pw', type: 'note', value: 'beaucoup', tags: [] });
  const keys = generateKeyPair();
  const id = createRequest(db, { kind: 'item', target: 'readme-key', reason: 'lire', requester: 'mcp' }, keys.publicRaw);
  return { ctx, id };
}

describe('demande d’accès liée à son contenu', () => {
  test('un contenu remplacé entre la lecture et l’accord est refusé', async () => {
    const { ctx, id } = await setup();
    const shown = listRequests(ctx, { pendingOnly: true })[0]!;

    // Contenu forgé avec la seule clé publique d'audit, posé sur le même identifiant.
    const body = { kind: 'item', target: 'root-pw', reason: 'lire', requester: 'mcp' };
    const forged = sealTo(auditPublicKey(ctx.db)!, utf8(JSON.stringify(body)), `hush/request/v1:${id}`);
    ctx.db.query('UPDATE requests SET body = ? WHERE id = ?').run(forged, id);
    expect(getRequest(ctx, id).target).toBe('root-pw');

    expect(() => approveRequest(ctx, id, { digest: shown.digest })).toThrow('a changé');
    expect(listTokens(ctx.db)).toHaveLength(0);
    ctx.db.close();
  });

  test('une clé de demandeur remplacée est refusée', async () => {
    const { ctx, id } = await setup();
    const shown = getRequest(ctx, id);
    ctx.db.query('UPDATE requests SET pubkey = ? WHERE id = ?').run(generateKeyPair().publicRaw, id);

    expect(() => approveRequest(ctx, id, { digest: shown.digest })).toThrow('a changé');
    expect(listTokens(ctx.db)).toHaveLength(0);
    ctx.db.close();
  });

  test('un secret ajouté sous le tag après la lecture n’est pas accordé à l’aveugle', async () => {
    const { ctx } = await setup();
    addItem(ctx, { name: 'ci-token', type: 'note', value: 'a', tags: ['ci'] });
    const id = createRequest(ctx.db, { kind: 'tag', target: 'ci', reason: 'build', requester: 'mcp' }, generateKeyPair().publicRaw);
    const shown = getRequest(ctx, id);
    expect(shown.matches).toBe(1);

    addItem(ctx, { name: 'ci-prod', type: 'note', value: 'b', tags: ['ci'] });
    expect(() => approveRequest(ctx, id, { digest: shown.digest })).toThrow('a changé');
    expect(listTokens(ctx.db)).toHaveLength(0);

    const again = getRequest(ctx, id);
    expect(again.matches).toBe(2);
    expect(approveRequest(ctx, id, { digest: again.digest }).status).toBe('approved');
    ctx.db.close();
  });

  test('sans empreinte (client ancien), rien n’est accordé ; la bonne empreinte accorde', async () => {
    const { ctx, id } = await setup();
    expect(() => approveRequest(ctx, id, { digest: undefined as unknown as string })).toThrow('a changé');
    expect(approveRequest(ctx, id, { digest: getRequest(ctx, id).digest }).status).toBe('approved');
    ctx.db.close();
  });
});

describe('hush approve en ligne de commande', () => {
  const cli = (ctx: VaultContext, args: string[]) => {
    const env = { ...process.env, HUSH_PASSWORD: PASSWORD, HUSH_SESSION: '', HUSH_TOKEN: '', HUSH_LANG: 'fr' };
    const proc = Bun.spawnSync(['bun', 'run', 'src/main.ts', ...args, '--home', join(ctx.path, '..')], {
      cwd: join(import.meta.dir, '..'),
      env,
      stdout: 'pipe',
      stderr: 'pipe',
    });
    return { code: proc.exitCode, out: proc.stdout.toString(), err: proc.stderr.toString() };
  };

  test('sans terminal, rien n’est accordé sans --yes ; avec --digest, la demande est liée', async () => {
    const { ctx, id } = await setup();
    const digest = getRequest(ctx, id).digest;
    // L'empreinte à redonner se lit aussi sans --json.
    expect(cli(ctx, ['pending']).out).toContain(digest);

    const refused = cli(ctx, ['approve', id]);
    expect(refused.code).not.toBe(0);
    expect(refused.err).toContain('readme-key');
    expect(refused.err).toContain('--yes');
    expect(getRequest(ctx, id).status).toBe('pending');

    const noDigest = cli(ctx, ['approve', id.slice(0, 6), '--yes']);
    expect(noDigest.code).not.toBe(0);
    expect(noDigest.err).toContain('--digest');
    expect(getRequest(ctx, id).status).toBe('pending');

    expect(cli(ctx, ['approve', id.slice(0, 6), '--yes', '--digest', digest]).code).toBe(0);
    expect(getRequest(ctx, id).status).toBe('approved');
    ctx.db.close();
  }, 60_000);

  test('--yes avec l’empreinte d’avant un remplacement refuse l’accord', async () => {
    const { ctx, id } = await setup();
    const shown = getRequest(ctx, id);

    const body = { kind: 'item', target: 'root-pw', reason: 'lire', requester: 'mcp' };
    const forged = sealTo(auditPublicKey(ctx.db)!, utf8(JSON.stringify(body)), `hush/request/v1:${id}`);
    ctx.db.query('UPDATE requests SET body = ? WHERE id = ?').run(forged, id);
    expect(getRequest(ctx, id).target).toBe('root-pw');

    const hijack = cli(ctx, ['approve', id, '--yes', '--digest', shown.digest]);
    expect(hijack.code).not.toBe(0);
    expect(hijack.err).toMatch(/changé|changed/i);
    expect(getRequest(ctx, id).status).toBe('pending');
    expect(listTokens(ctx.db)).toHaveLength(0);
    ctx.db.close();
  }, 60_000);
});
