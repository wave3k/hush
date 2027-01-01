// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * Sécurité : jetons authentifiés, entrées bornées et validées. Coffres temporaires, secrets factices.
 */
import { afterEach, describe, expect, test } from 'bun:test';
import { chmodSync, existsSync, mkdtempSync, statSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { openDb } from '../src/db.ts';
import { checkIntegrity, INTEGRITY_VERSION, sealIntegrityAt } from '../src/integrity.ts';
import { executeAdminOp, executeOp } from '../src/ops.ts';
import { checkPermissions } from '../src/permissions.ts';
import { getTokenFull, maintainKeys, readWithToken } from '../src/tokens.ts';
import { addItem, initVault, unlockVault, type VaultContext } from '../src/vault.ts';

const PASSWORD = 'correct horse battery staple';
const LOCAL = { kind: 'local' } as const;
const dirs: string[] = [];

afterEach(() => {
  for (const dir of dirs.splice(0)) removeDir(dir);
});

interface Fixture {
  ctx: VaultContext;
  token: string;
  tokenId: string;
  ids: Record<string, string>;
}

async function setup(scope: { tags?: string[]; types?: string[]; uses?: number | null; ttl?: number } = {}): Promise<Fixture> {
  const home = mkdtempSync(join(tmpdir(), 'hush-sec-'));
  dirs.push(home);
  const path = join(home, 'vault.db');
  const db = openDb(path, { create: true });
  await initVault(db, path, PASSWORD);
  const ctx = await unlockVault(db, path, PASSWORD);
  const ids: Record<string, string> = {};
  ids.github = addItem(ctx, { name: 'github', type: 'api_token', value: 'ghp_factice', tags: ['ci'] }).id;
  ids.sshci = addItem(ctx, { name: 'ssh-ci', type: 'ssh_key', value: 'cle-factice', tags: ['ci'] }).id;
  ids.ledger = addItem(ctx, {
    name: 'ledger',
    type: 'crypto_seed',
    value: 'abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about',
    tags: ['crypto'],
  }).id;
  const created = (await executeAdminOp(
    ctx,
    {
      op: 'token.create',
      options: {
        name: 'agent',
        tags: scope.tags ?? ['ci'],
        types: scope.types ?? ['api_token'],
        items: [],
        ttlSeconds: scope.ttl ?? 3600,
        uses: scope.uses ?? null,
      },
    },
    LOCAL,
  )) as { id: string; token: string };
  return { ctx, token: created.token, tokenId: created.id, ids };
}

const sql = (ctx: VaultContext, query: string, ...args: Array<string | number | Uint8Array | null>) =>
  ctx.db.query(query).run(...args);
const keyRows = (ctx: VaultContext, tokenId: string, itemId?: string) =>
  (
    ctx.db
      .query(`SELECT COUNT(*) AS n FROM token_keys WHERE token_id = ?${itemId ? ' AND item_id = ?' : ''}`)
      .get(...(itemId ? [tokenId, itemId] : [tokenId])) as { n: number }
  ).n;

/** Ce que fait un agent qui écrit le fichier : une clé et une rotation forgées. */
function inject(ctx: VaultContext, tokenId: string, itemId: string): void {
  sql(ctx, "INSERT OR REPLACE INTO token_keys(token_id, item_id, blob) VALUES(?, ?, X'00')", tokenId, itemId);
  sql(ctx, 'INSERT OR IGNORE INTO pending_rotations(item_id) VALUES(?)', itemId);
}

describe('la rotation ne crée jamais de droit', () => {
  test('repro du rapport : clé injectée + rotation → toujours refusé, ligne supprimée', async () => {
    const { ctx, token, tokenId, ids } = await setup();
    expect(() => readWithToken(ctx.db, token, { op: 'get', name: 'ledger' })).toThrow();

    inject(ctx, tokenId, ids.ledger!);
    maintainKeys(ctx); // la « commande humaine anodine »

    expect(() => readWithToken(ctx.db, token, { op: 'get', name: 'ledger' })).toThrow();
    expect(keyRows(ctx, tokenId, ids.ledger)).toBe(0);
    // Le jeton garde ce qui est bien dans son périmètre.
    expect(readWithToken(ctx.db, token, { op: 'get', name: 'github' })).toMatchObject({ value: 'ghp_factice' });
  });

  test('le filtre --type tient : tag couvert mais type exclu', async () => {
    const { ctx, token, tokenId, ids } = await setup();
    inject(ctx, tokenId, ids.sshci!);
    maintainKeys(ctx);
    expect(() => readWithToken(ctx.db, token, { op: 'get', name: 'ssh-ci' })).toThrow();
    expect(keyRows(ctx, tokenId, ids.sshci)).toBe(0);
  });

  test('une ligne avec un MAC valide d’un autre jeton ne se transpose pas', async () => {
    const { ctx, tokenId, ids } = await setup();
    // MAC calculé pour (jeton, github) recopié sur (jeton, ledger) : invalide.
    const row = ctx.db.query('SELECT blob, mac FROM token_keys WHERE token_id = ? AND item_id = ?').get(tokenId, ids.github!) as {
      blob: Uint8Array;
      mac: Uint8Array;
    };
    sql(ctx, 'INSERT INTO token_keys(token_id, item_id, blob, mac) VALUES(?, ?, ?, ?)', tokenId, ids.ledger!, row.blob, row.mac);
    maintainKeys(ctx);
    expect(keyRows(ctx, tokenId, ids.ledger)).toBe(0);
  });
});

describe('l’état des jetons est authentifié', () => {
  test('repousser expires_at : le jeton est tué à la prochaine opération humaine', async () => {
    const { ctx, tokenId } = await setup();
    sql(ctx, 'UPDATE tokens SET expires_at = ? WHERE id = ?', Date.now() + 365 * 86400_000, tokenId);
    maintainKeys(ctx);
    expect(keyRows(ctx, tokenId)).toBe(0);
    expect(getTokenFull(ctx, tokenId)!.skToken.length).toBe(1);
  });

  test('le balayage a lieu avant l’authentification : un jeton expiré perd ses clés à sa première tentative', async () => {
    const { ctx, token, tokenId } = await setup();
    sql(ctx, 'UPDATE tokens SET expires_at = ? WHERE id = ?', Date.now() - 1000, tokenId);
    expect(() => readWithToken(ctx.db, token, { op: 'get', name: 'github' })).toThrow();
    expect(keyRows(ctx, tokenId)).toBe(0);
    expect(getTokenFull(ctx, tokenId)!.skToken.length).toBe(1);
  });

  test('ressusciter un jeton épuisé depuis une copie de ses lignes : le sceau le voit', async () => {
    const { ctx, token, tokenId } = await setup({ uses: 1 });
    const savedToken = ctx.db.query('SELECT * FROM tokens WHERE id = ?').get(tokenId) as Record<string, unknown>;
    const savedKeys = ctx.db.query('SELECT * FROM token_keys WHERE token_id = ?').all(tokenId) as Array<Record<string, unknown>>;

    readWithToken(ctx.db, token, { op: 'get', name: 'github' }); // quota épuisé
    await executeOp(ctx, { op: 'list' }, LOCAL); // opération humaine : jeton tué

    // L'agent remet ses anciennes lignes et relève son quota.
    sql(ctx, 'DELETE FROM tokens WHERE id = ?', tokenId);
    const cols = Object.keys(savedToken);
    ctx.db.query(`INSERT INTO tokens (${cols.join(',')}) VALUES (${cols.map(() => '?').join(',')})`).run(
      ...(cols.map((c) => savedToken[c]) as never[]),
    );
    sql(ctx, 'UPDATE tokens SET uses_left = 999 WHERE id = ?', tokenId);
    for (const key of savedKeys) {
      sql(ctx, 'INSERT OR REPLACE INTO token_keys(token_id, item_id, blob, mac) VALUES(?, ?, ?, ?)', key.token_id as string, key.item_id as string, key.blob as Uint8Array, key.mac as Uint8Array);
    }

    expect(checkIntegrity(ctx)).toBe('altéré');
    await expect(executeOp(ctx, { op: 'list' }, LOCAL)).rejects.toThrow('intégrité');
  });

  test('un MAC de clé emballée invalide fait supprimer la ligne', async () => {
    const { ctx, tokenId, ids } = await setup();
    sql(ctx, "UPDATE token_keys SET mac = X'00' WHERE token_id = ? AND item_id = ?", tokenId, ids.github!);
    maintainKeys(ctx);
    expect(keyRows(ctx, tokenId, ids.github)).toBe(0);
  });

  test('schéma 7 → 8 : les jetons existants restent lisibles, une clé injectée avant n’est pas cautionnée', async () => {
    const { ctx, token, tokenId, ids } = await setup();
    // État d'un coffre antérieur : pas d'étiquettes, sceau v2, et une injection.
    sql(ctx, 'UPDATE tokens SET auth_tag = NULL');
    sql(ctx, 'UPDATE token_keys SET mac = NULL');
    sealIntegrityAt(ctx, 2);
    sql(ctx, "INSERT INTO token_keys(token_id, item_id, blob) VALUES(?, ?, X'00')", tokenId, ids.ledger!);
    ctx.db.close();

    const reopened = await unlockVault(openDb(ctx.path), ctx.path, PASSWORD);
    const version = reopened.db.query("SELECT CAST(value AS TEXT) AS v FROM meta WHERE key = 'integrity.v'").get() as { v: string };
    expect(Number(version.v)).toBe(INTEGRITY_VERSION);
    expect(getTokenFull(reopened, tokenId)!.authTag).not.toBeNull();
    expect(keyRows(reopened, tokenId, ids.ledger)).toBe(0);
    expect(readWithToken(reopened.db, token, { op: 'get', name: 'github' })).toMatchObject({ value: 'ghp_factice' });
    reopened.db.close();
  });
});

describe('la corbeille révoque', () => {
  test('rm retire les clés des jetons ; restore les rend', async () => {
    const { ctx, token, tokenId, ids } = await setup();
    const before = ctx.db.query('SELECT payload FROM items WHERE id = ?').get(ids.github!) as { payload: Uint8Array };

    await executeOp(ctx, { op: 'rm', name: 'github' }, LOCAL);
    expect(keyRows(ctx, tokenId, ids.github)).toBe(0);
    expect(() => readWithToken(ctx.db, token, { op: 'get', name: 'github' })).toThrow();
    // La clé de contenu a changé : un ancien emballage ne sert plus.
    const after = ctx.db.query('SELECT payload FROM items WHERE id = ?').get(ids.github!) as { payload: Uint8Array };
    expect(Buffer.from(after.payload).equals(Buffer.from(before.payload))).toBe(false);

    await executeOp(ctx, { op: 'restore', name: 'github' }, LOCAL);
    expect(readWithToken(ctx.db, token, { op: 'get', name: 'github' })).toMatchObject({ value: 'ghp_factice' });
  });
});

describe('droits des fichiers', () => {
  test.skipIf(WINDOWS)('doctor signale un dossier 0755, un coffre 0644, un coffre 0666', async () => {
    const { ctx } = await setup();
    const home = join(ctx.path, '..');
    expect(checkPermissions(ctx.path).status).toBe('ok');

    chmodSync(home, 0o755);
    expect(checkPermissions(ctx.path).status).toBe('warn');
    chmodSync(home, 0o700);

    chmodSync(ctx.path, 0o644);
    expect(checkPermissions(ctx.path).status).toBe('warn');
    chmodSync(ctx.path, 0o666);
    expect(checkPermissions(ctx.path).status).toBe('danger');
    chmodSync(ctx.path, 0o600);
  });

  test('openDb durcit les fichiers WAL existants', async () => {
    const { ctx } = await setup();
    ctx.db.close();
    for (const suffix of ['-wal', '-shm']) {
      if (!existsSync(ctx.path + suffix)) writeFileSync(ctx.path + suffix, '');
      chmodSync(ctx.path + suffix, 0o644);
    }
    openDb(ctx.path).close();
    for (const suffix of ['-wal', '-shm']) {
      if (existsSync(ctx.path + suffix)) expectMode(ctx.path + suffix, 0o600);
    }
  });
});

// ---------------------------------------------------------------- P1

import { createInvite, validInviteCode } from '../src/pairing.ts';
import { generateToken, parseToken } from '../src/tokens.ts';
import { readMeta, setMeta } from '../src/db.ts';
import { boundedLines } from '../src/mcp.ts';
import { createRequest, listRequests } from '../src/requests.ts';
import { generateKeyPair } from '../src/sealed.ts';
import { changeMasterPassword, rotateRecoveryKey, unlockWithRecovery } from '../src/vault.ts';
import * as ui from '../src/output.ts';
import { ensureBroker } from '../src/broker/spawn.ts';
import { tryCall } from '../src/broker/client.ts';

const ROOT = join(import.meta.dir, '..');

function rpc(home: string, payload: string | Record<string, unknown>) {
  const proc = Bun.spawnSync(['bun', 'run', 'src/main.ts', '__rpc'], {
    cwd: ROOT,
    env: { ...process.env, HUSH_HOME: home },
    stdin: Buffer.from(typeof payload === 'string' ? payload : JSON.stringify(payload)),
    stdout: 'pipe',
    stderr: 'pipe',
  });
  return JSON.parse(proc.stdout.toString().trim()) as { ok: boolean; data?: Record<string, unknown>; error?: string };
}

const homeOf = (ctx: VaultContext) => join(ctx.path, '..');

describe('entrées distantes', () => {
  test('l’empreinte publique ne révèle ni chemin ni identifiant', async () => {
    const { ctx } = await setup();
    const reply = rpc(homeOf(ctx), { op: 'fingerprint' });
    expect(Object.keys(reply.data!)).toEqual(['fingerprint']);
  });

  test('une requête RPC de 5 Mio est refusée', async () => {
    const { ctx } = await setup();
    const reply = rpc(homeOf(ctx), `{"op":"ping","x":"${'a'.repeat(5 * 1024 * 1024)}"}`);
    expect(reply).toMatchObject({ ok: false, error: 'requête trop grande' });
  });

  test('appairage validé à l’entrée, code mal formé non consommé', async () => {
    const { ctx } = await setup();
    const home = homeOf(ctx);
    const code = createInvite(ctx.db).words.join(' ');
    const id = '11111111-2222-3333-4444-555555555555';

    expect(rpc(home, { op: 'pair', code, client_id: id, label: 'pc\x1b[2K' }).ok).toBe(false);
    expect(rpc(home, { op: 'pair', code, client_id: id, label: 'x'.repeat(10_000) }).ok).toBe(false);
    expect(rpc(home, { op: 'pair', code, client_id: '../../etc', label: 'pc' }).ok).toBe(false);
    expect(rpc(home, { op: 'pair', code: 'deux mots', client_id: id, label: 'pc' }).ok).toBe(false);
    // Somme de contrôle : un mélange des mêmes mots est presque toujours invalide
    // (une chance sur 16 par essai de l'être) ; on en essaie plusieurs.
    const words = code.split(' ');
    const shuffled = Array.from({ length: 11 }, (_, i) => [...words.slice(i + 1), ...words.slice(0, i + 1)].join(' '));
    expect(shuffled.some((candidate) => !validInviteCode(candidate))).toBe(true);
    expect(validInviteCode(code)).toBe(true);
    // Rien n'a consommé le vrai code.
    expect(rpc(home, { op: 'pair', code, client_id: id, label: 'pc' }).ok).toBe(true);
  });

  test('la file des unlock est bornée, le démon reste joignable', async () => {
    const { ctx } = await setup();
    const home = homeOf(ctx);
    ctx.db.close();
    await ensureBroker(home);
    // Au moins une partie est refusée sans attendre ; le démon répond toujours.
    const raw = await Promise.all(
      Array.from({ length: 12 }, () =>
        import('../src/broker/client.ts').then(({ call }) => call(home, { op: 'unlock', password: 'faux' }).catch((error: Error) => error.message)),
      ),
    );
    expect(raw.some((message) => String(message).includes('trop de déverrouillages'))).toBe(true);
    expect(await tryCall(home, { op: 'ping' })).toEqual({ pong: true });
    await tryCall(home, { op: 'shutdown' });
  }, 60_000);
});

describe('jetons et KDF', () => {
  test('4 Gio de mémoire Argon2id sont refusés avant tout calcul', async () => {
    const { ctx } = await setup();
    setMeta(ctx.db, 'kdf.memory_kib', 4194304);
    expect(() => readMeta(ctx.db)).toThrow('Argon2id');
  });

  test('une seule écriture acceptée par jeton', () => {
    const { token } = generateToken();
    expect(parseToken(token)).not.toBeNull();
    expect(parseToken(`${token}=`)).toBeNull();
    expect(parseToken(`${token} `)).toBeNull();
    expect(parseToken(token.slice(0, -1))).toBeNull();
    expect(parseToken(`${token}A`)).toBeNull();
    // Dernier caractère non canonique (bits de remplissage non nuls).
    const last = token.at(-1)!;
    const alt = last === 'A' ? 'B' : String.fromCharCode(last.charCodeAt(0) + 1);
    const variant = token.slice(0, -1) + alt;
    const decoded = parseToken(variant);
    if (decoded) expect(Buffer.from(decoded).toString('base64url')).toBe(variant.slice(5));
  });
});

describe('noms et limites', () => {
  test('bornes des noms, tags, valeurs et périmètres', async () => {
    const { ctx } = await setup();
    const base = { type: 'note' as const, value: 'v', tags: [] as string[] };
    expect(() => addItem(ctx, { ...base, name: 'n'.repeat(257) })).toThrow('256');
    expect(() => addItem(ctx, { ...base, name: 'tags', tags: Array.from({ length: 33 }, (_, i) => `t${i}`) })).toThrow('32');
    expect(() => addItem(ctx, { ...base, name: 'gros', value: 'x'.repeat(2 * 1024 * 1024) })).toThrow('limite');
    expect(addItem(ctx, { ...base, name: 'doublon', tags: ['a', 'a', ' a '] }).payload.tags).toEqual(['a']);
    await expect(
      executeAdminOp(ctx, { op: 'token.create', options: { name: 'x', tags: [], types: [], items: Array.from({ length: 129 }, (_, i) => `i${i}`), ttlSeconds: 60, uses: null } }, LOCAL),
    ).rejects.toThrow('128');
    await expect(
      executeAdminOp(ctx, { op: 'token.create', options: { name: 'x', tags: [''], types: [], items: [], ttlSeconds: 60, uses: null } }, LOCAL),
    ).rejects.toThrow('vide');
  });

  test('NFC — « café » composé et décomposé sont le même nom ; bidi refusé', async () => {
    const { ctx } = await setup();
    addItem(ctx, { name: 'café', type: 'note', value: 'v', tags: [] });
    expect(() => addItem(ctx, { name: 'café', type: 'note', value: 'v', tags: [] })).toThrow('existe déjà');
    expect(() => addItem(ctx, { name: 'x', type: 'note', value: 'v', tags: ['ab‮cd'] })).toThrow('invisibles');
    expect(((await executeOp(ctx, { op: 'get', name: 'café' })) as { value: string }).value).toBe('v');
  });
});

describe('CLI', () => {
  test('les helpers d’affichage nettoient le texte', () => {
    for (const paint of [ui.ok, ui.bad, ui.dim, ui.warn, ui.accent, ui.bright]) {
      expect(paint('nom\x1b]52;c;ZXZpbA==\x07')).not.toContain('\x1b]52');
    }
  });

  test('un tag qui ouvre des secrets sensibles exige une acceptation explicite', async () => {
    const { ctx } = await setup();
    const id = createRequest(ctx.db, { kind: 'tag', target: 'ci', reason: '', requester: 'mcp' }, generateKeyPair().publicRaw);
    expect(listRequests(ctx, { pendingOnly: true })[0]!.sensitive).toEqual(['github', 'ssh-ci']);
    expect(() => approveAsShown(ctx, id)).toThrow('--allow-sensitive');
    expect(approveAsShown(ctx, id, { allowSensitive: true }).status).toBe('approved');
  });

  test('passwd et recovery-key refusent un coffre altéré ; recover --force passe', async () => {
    const { ctx } = await setup();
    const { mnemonicToEntropy } = await import('../src/mnemonic.ts');
    const words = rotateRecoveryKey(ctx);
    ctx.db.query("UPDATE items SET deleted_at = 1 WHERE id = (SELECT id FROM items LIMIT 1)").run();

    await expect(changeMasterPassword(ctx, 'nouveau mot de passe')).rejects.toThrow('intégrité');
    expect(() => rotateRecoveryKey(ctx)).toThrow('intégrité');
    await expect(unlockWithRecovery(ctx.db, ctx.path, mnemonicToEntropy(words))).rejects.toThrow('--force');
    const forced = await unlockWithRecovery(ctx.db, ctx.path, mnemonicToEntropy(words), { force: true });
    await expect(changeMasterPassword(forced, 'nouveau mot de passe')).resolves.toBeUndefined();
  });

  test('--value-stdin et --value - lisent l’entrée standard', async () => {
    const { ctx } = await setup();
    ctx.db.close();
    const run = (args: string[], stdin: string) =>
      Bun.spawnSync(['bun', 'run', 'src/main.ts', ...args, '--home', homeOf(ctx)], {
        cwd: ROOT,
        env: { ...process.env, HUSH_PASSWORD: PASSWORD, HUSH_SESSION: '', HUSH_TOKEN: '' },
        stdin: Buffer.from(stdin),
        stdout: 'pipe',
        stderr: 'pipe',
      });
    expect(run(['add', 'a', '--value-stdin'], 'depuis-stdin\n').exitCode).toBe(0);
    expect(run(['add', 'b', '--value', '-'], 'tiret\n').exitCode).toBe(0);
    expect(run(['get', 'a'], '').stdout.toString().trim()).toBe('depuis-stdin');
    expect(run(['get', 'b'], '').stdout.toString().trim()).toBe('tiret');
  });
});

describe('MCP', () => {
  test('une ligne trop longue est refusée, la suivante passe', async () => {
    async function* source() {
      yield Buffer.from(`${'x'.repeat(2048)}\n{"ok":1}\n`);
    }
    const lines: Array<string | null> = [];
    for await (const line of boundedLines(source(), 1024)) lines.push(line);
    expect(lines).toEqual([null, '{"ok":1}']);
  });
});

// ------------------------------------------------------------------- P2

import { lstatSync, mkdirSync, symlinkSync } from 'node:fs';
import { createBackup, restoreBackup, vacuumPrivate } from '../src/backup.ts';
import { DEMO_PASSWORD } from '../src/demo.ts';
import { openFrom, sealTo } from '../src/sealed.ts';
import { rotateToken } from '../src/tokens.ts';
import { removeDir } from './support/rm.ts';
import { expectMode, WINDOWS } from './support/platform.ts';
import { approveAsShown } from './support/approve.ts';

describe('divers', () => {
  test('la rotation ne prolonge pas ; trop proche de l’échéance, elle est refusée', async () => {
    const { ctx, tokenId } = await setup({ ttl: 5 });
    const before = getTokenFull(ctx, tokenId)!;
    const rotated = rotateToken(ctx, tokenId);
    expect(rotated.row.expiresAt).toBeLessThanOrEqual(before.expiresAt);

    const short = await setup({ ttl: 1 });
    await Bun.sleep(1100);
    expect(() => rotateToken(short.ctx, short.tokenId)).toThrow(/trop proche de l'échéance/);
  });

  test('identifiants de demande sur 64 bits, sans collision', async () => {
    const { ctx } = await setup();
    const pair = generateKeyPair();
    const ids = new Set<string>();
    for (let i = 0; i < 50; i++) {
      ids.add(createRequest(ctx.db, { kind: 'tag', target: `t${i}`, reason: '', requester: 'a' }, pair.publicRaw));
    }
    expect(ids.size).toBe(50);
    for (const id of ids) expect(id).toMatch(/^[0-9a-f]{16}$/);
  });

  test('clé publique et boîte de mauvaise taille refusées proprement', () => {
    const pair = generateKeyPair();
    expect(() => sealTo(new Uint8Array(31), new Uint8Array(1), 'x')).toThrow(/clé publique invalide/);
    expect(() => openFrom(pair.privateKey, new Uint8Array(31), new Uint8Array(100), 'x')).toThrow(/clé publique invalide/);
    expect(() => openFrom(pair.privateKey, pair.publicRaw, new Uint8Array(10), 'x')).toThrow(/boîte scellée invalide/);
    const blob = sealTo(pair.publicRaw, new Uint8Array([1, 2, 3]), 'x');
    expect([...openFrom(pair.privateKey, pair.publicRaw, blob, 'x')]).toEqual([1, 2, 3]);
  });

  test('le démon local ne renvoie que l’empreinte', async () => {
    const { ctx } = await setup();
    const home = homeOf(ctx);
    ctx.db.close();
    await ensureBroker(home);
    const reply = (await tryCall(home, { op: 'fingerprint' })) as Record<string, unknown>;
    expect(Object.keys(reply)).toEqual(['fingerprint']);
    await tryCall(home, { op: 'shutdown' });
  }, 30_000);

  test('périmètre vide refusé, doublons fusionnés', async () => {
    const { ctx } = await setup();
    const create = (tags: string[], items: string[] = []) =>
      executeAdminOp(
        ctx,
        { op: 'token.create', options: { name: 'a', tags, types: [], items, ttlSeconds: 60, uses: null } },
        LOCAL,
      ) as Promise<{ id: string }>;
    await expect(create([''])).rejects.toThrow();
    await expect(create([], [])).rejects.toThrow();
    const row = getTokenFull(ctx, (await create(['ci', 'ci', ' ci '])).id)!;
    expect(row.tags).toEqual(['ci']);
  });

  test('init refuse le mot de passe de démo ; le script refuse ~/.hush', () => {
    const home = mkdtempSync(join(tmpdir(), 'hush-demo-'));
    dirs.push(home);
    const init = (extra: string[]) =>
      Bun.spawnSync(['bun', 'run', 'src/main.ts', 'init', '--home', home, ...extra], {
        cwd: ROOT,
        env: { ...process.env, HUSH_PASSWORD: DEMO_PASSWORD, HUSH_SESSION: '', HUSH_TOKEN: '' },
        stdout: 'pipe',
        stderr: 'pipe',
      });
    const refused = init([]);
    expect(refused.exitCode).not.toBe(0);
    expect(refused.stderr.toString()).toContain('démonstration');
    expect(existsSync(join(home, 'vault.db'))).toBe(false);

    const seed = Bun.spawnSync(['bun', 'scripts/seed-demo.ts', join(homedir(), '.hush')], {
      cwd: ROOT,
      stdout: 'pipe',
      stderr: 'pipe',
    });
    expect(seed.exitCode).not.toBe(0);
    expect(seed.stderr.toString()).toContain('--force');
  }, 60_000);

  test('un jeton qui n’emballe aucun item le dit', async () => {
    const { ctx } = await setup();
    const created = (await executeAdminOp(
      ctx,
      { op: 'token.create', options: { name: 'vide', tags: ['inexistant'], types: [], items: [], ttlSeconds: 60, uses: null } },
      LOCAL,
    )) as { items_wrapped: number };
    expect(created.items_wrapped).toBe(0);
  });

  test('sauvegarde et restauration refusent les liens symboliques', async () => {
    const { ctx } = await setup();
    const dir = join(homeOf(ctx), 'sauv');
    mkdirSync(dir);
    const cible = join(dir, 'ailleurs.db');
    const lien = join(dir, 'lien.db');
    symlinkSync(cible, lien);
    expect(() => createBackup(ctx, lien, LOCAL)).toThrow(/lien symbolique/);
    expect(existsSync(cible)).toBe(false);

    const bon = join(dir, 'bon.db');
    createBackup(ctx, bon, LOCAL);
    const lienSource = join(dir, 'source.db');
    symlinkSync(bon, lienSource);
    await expect(restoreBackup(join(dir, 'restaure.db'), lienSource, PASSWORD)).rejects.toThrow(/lien symbolique/);
    expect(lstatSync(bon).isSymbolicLink()).toBe(false);
  }, 60_000);

  test('VACUUM INTO refuse un lien symbolique pendant', async () => {
    const { ctx } = await setup();
    const dir = join(homeOf(ctx), 'sauv');
    mkdirSync(dir);
    const dest = join(dir, 'copie.db');
    const victim = join(dir, 'victime.db');
    symlinkSync(victim, dest);
    expect(() => vacuumPrivate(ctx.db, dest)).toThrow(/lien symbolique/);
    expect(existsSync(victim)).toBe(false);
  });

  test('un lien posé pendant la copie n’est pas suivi', async () => {
    const { ctx } = await setup();
    const dir = join(homeOf(ctx), 'sauv');
    mkdirSync(dir);
    const dest = join(dir, 'copie.db');
    const victim = join(dir, 'victime.db');
    // Le contrôle est passé ; le lien apparaît juste avant que SQLite écrive.
    const racing = {
      query: (sql: string) => ({
        run: (to: string) => {
          symlinkSync(victim, dest);
          return ctx.db.query(sql).run(to);
        },
      }),
    };
    expect(() => vacuumPrivate(racing as never, dest)).toThrow(/existe déjà/);
    expect(existsSync(victim)).toBe(false);
    expect(lstatSync(dest).isSymbolicLink()).toBe(true);
  });

  test('restore-backup : un lien pendant au nom de l’ancien coffre n’est pas suivi', async () => {
    const { ctx } = await setup();
    const home = homeOf(ctx);
    const backup = join(home, 'b.db');
    createBackup(ctx, backup, { kind: 'local' });
    const victim = join(home, 'victime.db');
    const two = (n: number): string => String(n).padStart(2, '0');
    // Le nom porte l'heure : on occupe ceux des trente prochaines secondes.
    for (let s = 0; s < 30; s += 1) {
      const d = new Date(Date.now() + s * 1000);
      const stamp = `${d.getFullYear()}${two(d.getMonth() + 1)}${two(d.getDate())}-${two(d.getHours())}${two(d.getMinutes())}${two(d.getSeconds())}`;
      symlinkSync(victim, `${ctx.path}.avant-restauration-${stamp}`);
    }
    ctx.db.close();
    const result = await restoreBackup(ctx.path, backup, PASSWORD);
    expect(result.previous).toMatch(/-2$/);
    expect(lstatSync(result.previous).isFile()).toBe(true);
    expect(existsSync(victim)).toBe(false);
  }, 60_000);
});
