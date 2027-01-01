// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * Un refus ou une expiration écrit hors de Hush ne doit pas redevenir « pending ».
 */
import { afterEach, describe, expect, test } from 'bun:test';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { checkIntegrity } from '../src/integrity.ts';
import { listTokens, openDb } from '../src/db.ts';
import { approveRequest, createRequest, denyRequest, getRequest, listRequests, sweepRequests } from '../src/requests.ts';
import { executeAdminOp } from '../src/ops.ts';
import { createToken } from '../src/tokens.ts';
import { generateKeyPair } from '../src/sealed.ts';
import { addItem, initVault, unlockVault, type VaultContext } from '../src/vault.ts';
import { removeDir } from './support/rm.ts';

const PASSWORD = 'correct horse battery staple';
const dirs: string[] = [];

afterEach(() => {
  for (const dir of dirs.splice(0)) removeDir(dir);
});

async function setup(): Promise<{ ctx: VaultContext; id: string }> {
  const dir = mkdtempSync(join(tmpdir(), 'hush-revive-'));
  dirs.push(dir);
  const path = join(dir, 'vault.db');
  const db = openDb(path, { create: true });
  await initVault(db, path, PASSWORD);
  const ctx = await unlockVault(db, path, PASSWORD);
  addItem(ctx, { name: 'stripe', type: 'note', value: 'HUSH-AUDIT-FAKE', tags: [] });
  const id = createRequest(db, { kind: 'item', target: 'stripe', reason: 'deploy', requester: 'agent' }, generateKeyPair().publicRaw);
  return { ctx, id };
}

function revive(ctx: VaultContext, id: string): void {
  ctx.db
    .query("UPDATE requests SET status = 'pending', decided_at = NULL, created_at = ?, expires_at = ? WHERE id = ?")
    .run(Date.now(), Date.now() + 10 * 60 * 1000, id);
}

describe('décision de demande irréversible', () => {
  test('un refus remis en pending n’est plus accordable', async () => {
    const { ctx, id } = await setup();
    expect(denyRequest(ctx, id).status).toBe('denied');
    expect(checkIntegrity(ctx)).toBe('ok');

    revive(ctx, id);
    expect(checkIntegrity(ctx)).toBe('altéré');
    expect(listRequests(ctx, { pendingOnly: true })).toHaveLength(0);
    expect(() => approveRequest(ctx, id, { digest: getRequest(ctx, id).digest })).toThrow('close');
    expect(listTokens(ctx.db)).toHaveLength(0);
    ctx.db.close();
  });

  test('une expiration remis en pending n’est plus accordable', async () => {
    const { ctx, id } = await setup();
    ctx.db.query('UPDATE requests SET expires_at = ? WHERE id = ?').run(Date.now() - 1, id);
    sweepRequests(ctx);
    expect(getRequest(ctx, id).status).toBe('expired');
    expect(checkIntegrity(ctx)).toBe('ok');

    revive(ctx, id);
    expect(checkIntegrity(ctx)).toBe('altéré');
    expect(() => approveRequest(ctx, id, { digest: getRequest(ctx, id).digest })).toThrow('close');
    expect(listTokens(ctx.db)).toHaveLength(0);
    ctx.db.close();
  });

  test('un refus ou une expiration ne valide pas un coffre modifié hors de Hush', async () => {
    const { ctx, id } = await setup();
    const late = createRequest(ctx.db, { kind: 'item', target: 'stripe', reason: '', requester: 'agent' }, generateKeyPair().publicRaw);
    ctx.db.query('UPDATE items SET updated_at = updated_at + 1').run();
    ctx.db.query('UPDATE requests SET expires_at = ? WHERE id = ?').run(Date.now() - 1, late);
    listRequests(ctx);
    expect(getRequest(ctx, late).status).toBe('expired');
    expect(checkIntegrity(ctx)).toBe('altéré');
    denyRequest(ctx, id);
    expect(checkIntegrity(ctx)).toBe('altéré');
    ctx.db.close();
  });

  test('une demande close puis effacée ne passe pas pour rouverte', async () => {
    const { ctx, id } = await setup();
    denyRequest(ctx, id);
    ctx.db.query('DELETE FROM requests WHERE id = ?').run(id);
    // Une ligne effacée ne rouvre rien.
    expect(checkIntegrity(ctx)).toBe('ok');
    ctx.db.close();
  });

  test('révoquer un jeton sur un coffre altéré n’oublie pas le refus', async () => {
    const { ctx, id } = await setup();
    const { row } = createToken(ctx, { name: 'bot', tags: [], types: [], items: ['stripe'], sensitiveOk: false, ttlSeconds: 3600, uses: null });
    denyRequest(ctx, id);
    revive(ctx, id);
    await executeAdminOp(ctx, { op: 'token.revoke', id: row.id });
    expect(checkIntegrity(ctx)).toBe('altéré');
    expect(listRequests(ctx, { pendingOnly: true })).toHaveLength(0);
    ctx.db.close();
  });

  test('un accord normal d’une demande encore pending réussit', async () => {
    const { ctx, id } = await setup();
    const shown = getRequest(ctx, id);
    expect(approveRequest(ctx, id, { digest: shown.digest }).status).toBe('approved');
    expect(listTokens(ctx.db)).toHaveLength(1);
    expect(checkIntegrity(ctx)).toBe('ok');
    ctx.db.close();
  });
});
