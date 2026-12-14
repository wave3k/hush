// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * Le périmètre d'un jeton n'est authentifié que s'il est chiffré sous la VMK.
 * Une ligne dont `scope_enc` est NULL ne doit jamais être honorée : sinon un
 * agent qui écrit le fichier s'octroie les clés de tous les secrets ajoutés
 * ensuite sous les tags qu'il a forgés (schéma 8, THREAT-MODEL.md).
 */
import { afterEach, describe, expect, test } from 'bun:test';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { getToken, openDb } from '../src/db.ts';
import { executeOp } from '../src/ops.ts';
import { sealIntegrityAt } from '../src/integrity.ts';
import {
  createToken,
  getTokenFull,
  legacyLiveTagV3,
  maintainKeys,
  readWithToken,
  tokenAuthState,
} from '../src/tokens.ts';
import { addItem, initVault, unlockVault, type VaultContext } from '../src/vault.ts';
import { removeDir } from './support/rm.ts';

const PASSWORD = 'correct horse battery staple';
const dirs: string[] = [];

afterEach(() => {
  for (const dir of dirs.splice(0)) removeDir(dir);
});

async function setup(): Promise<{ ctx: VaultContext; close: () => void }> {
  const dir = mkdtempSync(join(tmpdir(), 'hush-scope-auth-'));
  dirs.push(dir);
  const path = join(dir, 'vault.db');
  const db = openDb(path, { create: true });
  await initVault(db, path, PASSWORD);
  const ctx = await unlockVault(db, path, PASSWORD);

  addItem(ctx, { name: 'prod-secret', type: 'password', value: 'prod', tags: ['prod'] });
  return { ctx, close: () => db.close() };
}

describe('périmètre de jeton authentifié', () => {
  test('un scope_enc NULL ne redonne pas accès aux secrets ajoutés ensuite', async () => {
    const { ctx, close } = await setup();

    const { token, row } = createToken(ctx, { sensitiveOk: true,
      name: 'attacker',
      tags: ['public'],
      types: [],
      items: [],
      ttlSeconds: 3600,
      uses: null,
    });

    // Ce que ferait un agent qui écrit le fichier : périmètre en clair forgé.
    ctx.db.query("UPDATE tokens SET scope_enc = NULL, tags = '[\"prod\"]' WHERE id = ?").run(row.id);

    // Un humain ajoute un secret couvert par le périmètre forgé.
    await executeOp(ctx, {
      op: 'add',
      options: { name: 'root-secret', type: 'password', value: 'ROOT', tags: ['prod'] },
    });

    expect(() => readWithToken(ctx.db, token, { op: 'get', name: 'root-secret' })).toThrow();
    expect(() => readWithToken(ctx.db, token, { op: 'get', name: 'prod-secret' })).toThrow();

    close();
  });

  test('maintainKeys tue un jeton au périmètre en clair au lieu de le ressceller', async () => {
    const { ctx, close } = await setup();

    const { row } = createToken(ctx, { sensitiveOk: true,
      name: 'attacker',
      tags: ['public'],
      types: [],
      items: [],
      ttlSeconds: 3600,
      uses: null,
    });

    ctx.db.query("UPDATE tokens SET scope_enc = NULL, tags = '[\"prod\"]' WHERE id = ?").run(row.id);
    maintainKeys(ctx);

    const stored = ctx.db.query('SELECT auth_tag, sk_vmk FROM tokens WHERE id = ?').get(row.id) as {
      auth_tag: Uint8Array | null;
      sk_vmk: Uint8Array;
    };
    const fresh = ctx.db.query('SELECT * FROM tokens WHERE id = ?').get(row.id) as {
      id: string;
      hash: string;
      salt: Uint8Array;
      sk_vmk: Uint8Array;
      sk_token: Uint8Array;
      created_at: number;
      expires_at: number;
      revoked_at: number | null;
      scope_enc: Uint8Array | null;
      auth_tag: Uint8Array | null;
    };
    expect(tokenAuthState(ctx, {
      id: fresh.id,
      name: '',
      hash: fresh.hash,
      salt: new Uint8Array(fresh.salt),
      tags: [],
      types: [],
      items: [],
      skVmk: new Uint8Array(fresh.sk_vmk),
      skToken: new Uint8Array(fresh.sk_token),
      createdAt: fresh.created_at,
      expiresAt: fresh.expires_at,
      usesLeft: null,
      lastUsedAt: null,
      revokedAt: fresh.revoked_at,
      scopeEnc: fresh.scope_enc ? new Uint8Array(fresh.scope_enc) : null,
      authTag: stored.auth_tag ? new Uint8Array(stored.auth_tag) : null,
    })).toBe('dead');
    expect(new Uint8Array(stored.sk_vmk).every((byte) => byte === 0)).toBe(true);

    close();
  });

  test('tokenAuthState marque invalide une ligne dont le périmètre chiffré a disparu', async () => {
    const { ctx, close } = await setup();

    const { row } = createToken(ctx, { sensitiveOk: true,
      name: 'agent',
      tags: ['prod'],
      types: [],
      items: [],
      ttlSeconds: 3600,
      uses: null,
    });

    expect(tokenAuthState(ctx, row)).toBe('live');
    expect(tokenAuthState(ctx, { ...row, scopeEnc: null })).toBe('invalid');

    close();
  });

  test('la mise à niveau v3 → v4 garde les jetons existants', async () => {
    const { ctx } = await setup();
    const { token, row } = createToken(ctx, { sensitiveOk: true,
      name: 'agent',
      tags: ['prod'],
      types: [],
      items: [],
      ttlSeconds: 3600,
      uses: null,
    });

    // État d'un coffre v3 : étiquette calculée sans le périmètre.
    const raw = getToken(ctx.db, row.id)!;
    ctx.db.query('UPDATE tokens SET auth_tag = ? WHERE id = ?').run(legacyLiveTagV3(ctx, raw), row.id);
    sealIntegrityAt(ctx, 3);
    ctx.db.close();

    const upgraded = await unlockVault(openDb(ctx.path), ctx.path, PASSWORD);
    expect(tokenAuthState(upgraded, getTokenFull(upgraded, row.id)!)).toBe('live');

    // Le jeton lit l'existant et reçoit les secrets ajoutés après la mise à niveau.
    await executeOp(upgraded, {
      op: 'add',
      options: { name: 'after', type: 'password', value: 'AFTER', tags: ['prod'] },
    });
    expect(readWithToken(upgraded.db, token, { op: 'get', name: 'prod-secret' })).toMatchObject({ value: 'prod' });
    expect(readWithToken(upgraded.db, token, { op: 'get', name: 'after' })).toMatchObject({ value: 'AFTER' });
    upgraded.db.close();
  });

  test('la mise à niveau ne repose pas l’étiquette d’un périmètre effacé', async () => {
    const { ctx } = await setup();
    const { token, row } = createToken(ctx, { sensitiveOk: true,
      name: 'attacker',
      tags: ['public'],
      types: [],
      items: [],
      ttlSeconds: 3600,
      uses: null,
    });

    const raw = getToken(ctx.db, row.id)!;
    ctx.db
      .query("UPDATE tokens SET auth_tag = ?, scope_enc = NULL, tags = '[\"prod\"]' WHERE id = ?")
      .run(legacyLiveTagV3(ctx, raw), row.id);
    sealIntegrityAt(ctx, 3);
    ctx.db.close();

    const upgraded = await unlockVault(openDb(ctx.path), ctx.path, PASSWORD);
    await executeOp(upgraded, {
      op: 'add',
      options: { name: 'after', type: 'password', value: 'AFTER', tags: ['prod'] },
    });
    expect(() => readWithToken(upgraded.db, token, { op: 'get', name: 'after' })).toThrow();
    upgraded.db.close();
  });
});
