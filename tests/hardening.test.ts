// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * Durcissement : démon de session, MCP, journal d'audit, sauvegardes.
 */
import { afterEach, describe, expect, test, setSystemTime } from 'bun:test';
import { mkdirSync, mkdtempSync, statSync, chmodSync } from 'node:fs';
import { createConnection } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { readAudit } from '../src/audit.ts';
import { openDb } from '../src/db.ts';
import { cleanName } from '../src/limits.ts';
import { HushMcp } from '../src/mcp.ts';
import { executeAdminOp, executeOp } from '../src/ops.ts';
import { ensureHome } from '../src/paths.ts';
import { createRequest, listRequests, pollRequest } from '../src/requests.ts';
import { generateKeyPair } from '../src/sealed.ts';
import { hasTerminalControls, safeText } from '../src/text.ts';
import { getTokenFull, rotateToken } from '../src/tokens.ts';
import { addItem, initVault, unlockVault, type VaultContext } from '../src/vault.ts';
import { brokerEnv, ensureBroker } from '../src/broker/spawn.ts';
import { call, socketPath, tryCall } from '../src/broker/client.ts';
import type { ItemFull } from '../src/ops.ts';
import { removeDir } from './support/rm.ts';
import { expectMode } from './support/platform.ts';

const PASSWORD = 'correct horse battery staple';
const LOCAL = { kind: 'local' } as const;
const dirs: string[] = [];

afterEach(async () => {
  for (const dir of dirs.splice(0)) {
    await tryCall(dir, { op: 'shutdown' });
    removeDir(dir);
  }
});

async function setup(): Promise<{ home: string; ctx: VaultContext }> {
  const home = mkdtempSync(join(tmpdir(), 'hush-hardening-'));
  dirs.push(home);
  const path = join(home, 'vault.db');
  const db = openDb(path, { create: true });
  await initVault(db, path, PASSWORD);
  const ctx = await unlockVault(db, path, PASSWORD);
  addItem(ctx, { name: 'github', type: 'api_token', value: 'v', tags: ['ci'] });
  addItem(ctx, { name: 'ssh-ci', type: 'ssh_key', value: 'k', tags: ['ci'] });
  return { home, ctx };
}

/** Envoie des octets bruts au démon et lit la réponse. */
function raw(home: string, chunks: Array<string | Buffer>, gapMs = 30): Promise<string> {
  return new Promise((resolve, reject) => {
    const socket = createConnection(socketPath(home));
    let out = '';
    socket.on('data', (data) => (out += data.toString('utf8')));
    socket.on('end', () => resolve(out));
    socket.on('error', reject);
    socket.on('connect', async () => {
      for (const chunk of chunks) {
        socket.write(chunk);
        await Bun.sleep(gapMs);
      }
    });
  });
}

describe('affichage : texte venu d’un agent', () => {
  test('séquences du terminal, retours chariot et bidi sont neutralisés', () => {
    const text = safeText('ok\x1b[2K\rfaux‮moc\x1b]52;c;ZXZpbA==\x07 é €');
    expect(text).not.toMatch(/[\x00-\x1f\x7f‮]/);
    expect(text).toContain('é €');
  });

  test('une valeur ne pilote un terminal que si elle contient ESC/BEL/C0-C1', () => {
    expect(hasTerminalControls('s3cr3t')).toBe(false);
    expect(hasTerminalControls('-----BEGIN KEY-----\nabc\tdef\n-----END KEY-----')).toBe(false);
    expect(hasTerminalControls('ok\x1b]52;c;ZXZpbA==\x07')).toBe(true);
    expect(hasTerminalControls('ligne\x9b2K')).toBe(true);
    expect(hasTerminalControls('nul\x00')).toBe(true);
    // Un CR seul recouvre la ligne ; un CRLF (clé venue de Windows) reste permis.
    expect(hasTerminalControls('visible\rOVERWRITE')).toBe(true);
    expect(hasTerminalControls('fin\r')).toBe(true);
    expect(hasTerminalControls('-----BEGIN KEY-----\r\nabc\r\n-----END KEY-----\r\n')).toBe(false);
  });

  test('une demande au nom piégé est refusée ; la raison est nettoyée et bornée', async () => {
    const { ctx } = await setup();
    const keys = generateKeyPair();
    const body = { kind: 'item' as const, reason: 'r', requester: 'mcp' };
    expect(() => createRequest(ctx.db, { ...body, target: 'github\x1b[2K' }, keys.publicRaw)).toThrow('invalide');

    createRequest(ctx.db, { ...body, target: 'github', requester: 'x\x1b[1A\rclaude', reason: `a\nb${'z'.repeat(1000)}` }, keys.publicRaw);
    const [request] = listRequests(ctx, { pendingOnly: true });
    expect(request.requester).not.toContain('\x1b');
    expect(request.reason).not.toContain('\n');
    expect(request.reason.length).toBeLessThanOrEqual(300);
  });

  test('les invisibles Unicode et les écritures mélangées sont refusés', () => {
    for (const ch of ['\u00ad', '\u061c', '\u180e', '\u3164', '\u{e0041}', '\ufe0f', '\ufff9']) {
      expect(safeText(`g${ch}ithub`)).not.toBe(`g${ch}ithub`);
      expect(() => cleanName(`g${ch}ithub`)).toThrow();
    }
    expect(() => cleanName('claud\u0435-code')).toThrow();
    expect(cleanName('Москва')).toBe('Москва');
    expect(() => cleanName('ﬁ')).toThrow();
  });

  test('une demande ne peut pas viser un leurre invisible ou mixte', async () => {
    const { ctx } = await setup();
    const keys = generateKeyPair();
    const body = { kind: 'item' as const, reason: '', requester: 'mcp' };

    expect(() => createRequest(ctx.db, { ...body, target: 'git\u00adhub' }, keys.publicRaw)).toThrow('invalide');
    expect(() => createRequest(ctx.db, { ...body, target: 'git\u0438hub' }, keys.publicRaw)).toThrow('invalide');
    expect(() => createRequest(ctx.db, { ...body, target: 'github', requester: 'claud\u0435-code' }, keys.publicRaw)).toThrow('ambigu');
    // Entièrement cyrillique : pas un mélange, donc accepté.
    createRequest(ctx.db, { ...body, target: 'Москва', requester: 'агент' }, keys.publicRaw);
  });

  test('un mot de passe est traité comme sensible', async () => {
    const { ctx } = await setup();
    addItem(ctx, { name: 'root', type: 'password', value: 'p', tags: ['ops'] });
    createRequest(ctx.db, { kind: 'tag', target: 'ops', reason: '', requester: 'mcp' }, generateKeyPair().publicRaw);
    expect(listRequests(ctx, { pendingOnly: true })[0]!.sensitive).toEqual(['root']);
  });

  test('une demande par tag annonce ce qu’elle ouvre, secrets sensibles compris', async () => {
    const { ctx } = await setup();
    createRequest(ctx.db, { kind: 'tag', target: 'ci', reason: '', requester: 'mcp' }, generateKeyPair().publicRaw);
    const [request] = listRequests(ctx, { pendingOnly: true });
    expect(request.matches).toBe(2);
    expect(request.sensitive).toEqual(['github', 'ssh-ci']);
  });
});

describe('démon : environnement minimal', () => {
  test('le mot de passe maître ne passe pas par l’environnement', () => {
    const env = brokerEnv({ HUSH_PASSWORD: 'secret', COLDVAULT_PASSWORD: 'ancien', PATH: '/bin' }, '/tmp/hush');
    expect(env.HUSH_PASSWORD).toBeUndefined();
    expect(env.COLDVAULT_PASSWORD).toBeUndefined();
    expect(env.HUSH_HOME).toBe('/tmp/hush');
    expect(env.PATH).toBe('/bin');
  });
});

describe('journal : la clé d’audit est sous le sceau', () => {
  test('effacer clé, ancre et journal ne donne plus un journal vierge « intègre »', async () => {
    const { ctx } = await setup();
    await executeOp(ctx, { op: 'get', name: 'github' }, LOCAL);
    ctx.db.exec("DELETE FROM meta WHERE key LIKE 'audit.%'; DELETE FROM audit;");
    ctx.db.close();

    const reopened = await unlockVault(openDb(ctx.path), ctx.path, PASSWORD);
    await expect(executeOp(reopened, { op: 'get', name: 'github' }, LOCAL)).rejects.toThrow('intégrité');
    reopened.db.close();
  });

  test('un coffre au sceau v1 passe en v2 au déverrouillage, puis la clé est couverte', async () => {
    const { ctx } = await setup();
    const { checkIntegrity, sealIntegrityAt, INTEGRITY_VERSION } = await import('../src/integrity.ts');
    sealIntegrityAt(ctx, 1);
    ctx.db.close();

    const reopened = await unlockVault(openDb(ctx.path), ctx.path, PASSWORD);
    const version = reopened.db.query("SELECT CAST(value AS TEXT) AS v FROM meta WHERE key = 'integrity.v'").get() as { v: string };
    expect(Number(version.v)).toBe(INTEGRITY_VERSION);
    expect(checkIntegrity(reopened)).toBe('ok');
    reopened.db.query("UPDATE meta SET value = X'00' WHERE key = 'audit.key'").run();
    expect(checkIntegrity(reopened)).toBe('altéré');
    reopened.db.close();
  });
});

describe('démon de session', () => {
  test('un second paquet ne rejoue pas la requête ; null ne tue pas le démon', async () => {
    const { home, ctx } = await setup();
    ctx.db.close();
    await ensureBroker(home);

    const first = await raw(home, ['{"op":"ping"}\n', 'encore des octets\n']);
    expect(first.trim().split('\n')).toHaveLength(1);

    expect(await raw(home, ['null\n'])).toContain('requête invalide');
    expect(await raw(home, ['[1,2]\n'])).toContain('requête invalide');
    expect(await tryCall(home, { op: 'ping' })).toEqual({ pong: true });
  });

  test('un caractère UTF-8 coupé entre deux paquets arrive entier', async () => {
    const { home, ctx } = await setup();
    ctx.db.close();
    await ensureBroker(home);
    const session = ((await call(home, { op: 'unlock', password: PASSWORD })) as { session: string }).session;

    const value = 'é€'.repeat(20);
    const line = Buffer.from(`${JSON.stringify({ op: 'add', session, options: { name: 'utf8', type: 'note', value, tags: [] } })}\n`);
    const cut = line.indexOf(Buffer.from('€')) + 1; // au milieu des 3 octets de « € »
    expect((await raw(home, [line.subarray(0, cut), line.subarray(cut)], 50))).toContain('"ok":true');
    const item = (await call(home, { op: 'get', name: 'utf8', session })) as ItemFull;
    expect(item.value).toBe(value);
  });

  test('deux unlock simultanés : une seule VMK, le démon reste joignable', async () => {
    const { home, ctx } = await setup();
    ctx.db.close();
    await ensureBroker(home);
    const [a, b] = await Promise.all([
      call<{ session: string }>(home, { op: 'unlock', password: PASSWORD }),
      call<{ session: string }>(home, { op: 'unlock', password: PASSWORD }),
    ]);
    expect(a.session).not.toBe(b.session);
    // Un second démon ne remplace pas le premier.
    await ensureBroker(home);
    expect(await tryCall(home, { op: 'status', session: a.session })).toMatchObject({ session_valid: true });
    expectMode(socketPath(home), 0o600);
  });
});

describe('divers', () => {
  test('renouveler un jeton ne prolonge pas sa vie', async () => {
    const { ctx } = await setup();
    const created = (await executeAdminOp(
      ctx,
      { op: 'token.create', options: { name: 'bot', tags: ['ci'], types: [], items: [], ttlSeconds: 86400, uses: null } },
      LOCAL,
    )) as { id: string };
    const end = getTokenFull(ctx, created.id)!.expiresAt;
    // Il ne lui reste qu'une heure. L'horloge avance : réécrire l'échéance dans
    // le fichier rendrait le jeton invalide.
    setSystemTime(new Date(end - 3600_000));
    try {
      const next = rotateToken(ctx, created.id);
      expect(getTokenFull(ctx, next.row.id)!.expiresAt).toBeLessThanOrEqual(end);
    } finally {
      setSystemTime();
    }
  });

  test('le serveur MCP refuse un lot JSON-RPC au lieu de se taire', async () => {
    const { home } = await setup();
    const mcp = new HushMcp(home);
    const reply = (await mcp.handle([{ jsonrpc: '2.0', id: 1, method: 'ping' }])) as { error: { code: number } };
    expect(reply.error.code).toBe(-32600);
    mcp.close();
  });

  test('interroger une demande n’écrit rien ; l’expiration est calculée', async () => {
    const { ctx } = await setup();
    const keys = generateKeyPair();
    const id = createRequest(ctx.db, { kind: 'item', target: 'github', reason: '', requester: 'mcp' }, keys.publicRaw);
    ctx.db.query('UPDATE requests SET expires_at = 0 WHERE id = ?').run(id);
    const before = ctx.db.query('SELECT total_changes() AS n').get() as { n: number };
    expect(pollRequest(ctx.db, id, keys.privateKey, keys.publicRaw).status).toBe('expired');
    const after = ctx.db.query('SELECT total_changes() AS n').get() as { n: number };
    expect(after.n).toBe(before.n);
  });

  test('un HUSH_HOME existant garde ses droits', () => {
    const base = mkdtempSync(join(tmpdir(), 'hush-home-'));
    dirs.push(base);
    const shared = join(base, 'Documents');
    mkdirSync(shared);
    chmodSync(shared, 0o755);
    ensureHome(shared);
    expectMode(shared, 0o755);
    ensureHome(join(base, 'neuf'));
    expectMode(join(base, 'neuf'), 0o700);
  });

  test('une sauvegarde ratée n’est pas annoncée comme réussie', async () => {
    const { home, ctx } = await setup();
    await expect(executeAdminOp(ctx, { op: 'backup', dest: join(home, 'vault.db') }, LOCAL)).rejects.toThrow();
    expect(readAudit(ctx).entries.some((entry) => entry.action === 'backup' && entry.outcome === 'ok')).toBe(false);
  });
});
