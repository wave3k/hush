// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * Journal d'audit : chaque accès laisse une trace chiffrée, chaînée et ancrée
 * sous la VMK. Les agents écrivent sans VMK (clé publique d'audit).
 */
import { afterEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { appendAudit, readAudit, type AuditEntry } from '../src/audit.ts';
import { getMeta, openDb, setMeta } from '../src/db.ts';
import { executeAdminOp, executeOp } from '../src/ops.ts';
import { createInvite } from '../src/pairing.ts';
import { readWithToken } from '../src/tokens.ts';
import { addItem, initVault, unlockVault, type VaultContext } from '../src/vault.ts';
import { tryCall } from '../src/broker/client.ts';
import type { Reply } from '../src/broker/protocol.ts';
import { removeDir } from './support/rm.ts';

const ROOT = join(import.meta.dir, '..');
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
  const home = mkdtempSync(join(tmpdir(), 'hush-audit-'));
  dirs.push(home);
  const path = join(home, 'vault.db');
  const db = openDb(path, { create: true });
  await initVault(db, path, PASSWORD);
  return { home, ctx: await unlockVault(db, path, PASSWORD) };
}

async function withToken(ctx: VaultContext): Promise<string> {
  addItem(ctx, { name: 'github', type: 'api_token', value: 'ghp_valeur', tags: ['ci'] });
  addItem(ctx, { name: 'banque', type: 'password', value: 'hors-perimetre', tags: ['perso'] });
  const created = (await executeAdminOp(
    ctx,
    { op: 'token.create', options: { sensitiveOk: true, name: 'ci-bot', tags: ['ci'], types: [], items: [], ttlSeconds: 3600, uses: null } },
    LOCAL,
  )) as { token: string };
  return created.token;
}

/** Entrées dans l'ordre chronologique. */
const journal = (ctx: VaultContext): AuditEntry[] => readAudit(ctx).entries.reverse();
const sql = (ctx: VaultContext, query: string, ...args: Array<string | number | Uint8Array>) =>
  ctx.db.query(query).run(...args);

function cli(home: string, args: string[], env: Record<string, string> = {}) {
  const proc = Bun.spawnSync(['bun', 'run', 'src/main.ts', ...args, '--home', home], {
    cwd: ROOT,
    env: { ...process.env, HUSH_PASSWORD: PASSWORD, HUSH_SESSION: '', HUSH_TOKEN: '', ...env },
    stdin: 'ignore',
    stdout: 'pipe',
    stderr: 'pipe',
  });
  return { code: proc.exitCode ?? -1, out: proc.stdout.toString(), err: proc.stderr.toString() };
}

describe("journal d'audit — écriture", () => {
  test('une lecture par jeton est consignée sans VMK, et rien n’est en clair', async () => {
    const { ctx } = await setup();
    const token = await withToken(ctx);

    // L'agent n'a que le fichier et son jeton.
    const agent = openDb(ctx.path);
    readWithToken(agent, token, { op: 'get', name: 'github' });
    agent.close();

    const last = journal(ctx).at(-1)!;
    expect(last.actor).toMatchObject({ kind: 'token' });
    expect(last.action).toBe('get');
    expect(last.item?.name).toBe('github');
    expect(last.outcome).toBe('ok');

    ctx.db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
    const raw = readFileSync(ctx.path).toString('latin1');
    expect(raw).not.toContain('ci-bot');
    expect(raw).not.toContain('"action"');
    // Ni la valeur lue, ni le jeton présenté n'entrent dans le journal.
    const all = JSON.stringify(readAudit(ctx));
    expect(all).not.toContain('ghp_valeur');
    expect(all).not.toContain(token);
  });

  test('refus consignés : hors périmètre, jeton inconnu, mauvais mot de passe', async () => {
    const { ctx } = await setup();
    const token = await withToken(ctx);

    expect(() => readWithToken(ctx.db, token, { op: 'get', name: 'banque' })).toThrow();
    expect(() => readWithToken(ctx.db, 'hush_inconnu', { op: 'get', name: 'github' })).toThrow();
    await expect(unlockVault(ctx.db, ctx.path, 'mauvais')).rejects.toThrow();

    const denied = journal(ctx).filter((entry) => entry.outcome === 'denied');
    expect(denied.map((entry) => [entry.actor.kind, entry.action, entry.item?.name ?? null])).toEqual([
      ['token', 'get', 'banque'],
      ['token', 'get', 'github'],
      ['local', 'unlock', null],
    ]);
    expect(denied[0].actor).toMatchObject({ id: expect.any(String) });
    expect(denied[1].actor).toMatchObject({ id: null });
  });

  test('opérations humaines : écritures et lectures consignées, pas les listes', async () => {
    const { ctx } = await setup();
    await executeOp(ctx, { op: 'add', options: { name: 'k', type: 'note', value: 'v', tags: [] } }, LOCAL);
    await executeOp(ctx, { op: 'get', name: 'k' }, LOCAL);
    await executeOp(ctx, { op: 'list' }, LOCAL);
    await executeOp(ctx, { op: 'edit', name: 'k', patch: { value: 'v2' } }, LOCAL);
    await expect(executeOp(ctx, { op: 'get', name: 'absent' }, LOCAL)).rejects.toThrow();

    expect(journal(ctx).map((entry) => `${entry.action}:${entry.item?.name}:${entry.outcome}`)).toEqual([
      'add:k:ok',
      'get:k:ok',
      'edit:k:ok',
      'get:absent:error',
    ]);
  });

  test('administration : création et révocation consignées, inventaires non', async () => {
    const { ctx } = await setup();
    await withToken(ctx);
    const id = journal(ctx).at(-1)!.item!.id!;
    await executeAdminOp(ctx, { op: 'token.list' }, LOCAL);
    await executeAdminOp(ctx, { op: 'clients' }, LOCAL);
    await executeAdminOp(ctx, { op: 'token.revoke', id }, LOCAL);

    const entries = journal(ctx);
    expect(entries.map((entry) => entry.action)).toEqual(['token.create', 'token.revoke']);
    expect(entries[1].item).toMatchObject({ id, name: 'ci-bot' });
  });

  test("un coffre antérieur au journal reçoit sa clé d'audit au déverrouillage", async () => {
    const { ctx } = await setup();
    sql(ctx, "DELETE FROM meta WHERE key LIKE 'audit.%'");
    // Sans clé publique, un agent n'écrit rien (et ne plante pas).
    expect(appendAudit(ctx.db, { actor: { kind: 'token', id: null }, action: 'get', outcome: 'ok' })).toBe(false);

    const reopened = await unlockVault(ctx.db, ctx.path, PASSWORD);
    expect(getMeta(reopened.db, 'audit.pub')).not.toBeNull();
    expect(readAudit(reopened).state).toBe('ok');
  });
});

describe("journal d'audit — intégrité", () => {
  test("journal et clé d'audit effacés : « hush audit » ne dit pas ok", async () => {
    const { home, ctx } = await setup();
    addItem(ctx, { name: 'a', type: 'note', value: 'v', tags: [] });
    sql(ctx, 'DELETE FROM audit');
    sql(ctx, "DELETE FROM meta WHERE key LIKE 'audit.%'");
    // Le déverrouillage recrée une paire de clés : le journal repart de zéro.
    const reopened = await unlockVault(ctx.db, join(home, 'vault.db'), PASSWORD);
    const report = (await executeAdminOp(reopened, { op: 'audit' }, LOCAL)) as { state: string; problems: string[] };
    expect(report.state).toBe('altéré');
    expect(report.problems.length).toBeGreaterThan(0);
  });

  async function filled(): Promise<VaultContext> {
    const { ctx } = await setup();
    for (const name of ['a', 'b', 'c']) {
      await executeOp(ctx, { op: 'add', options: { name, type: 'note', value: name, tags: [] } }, LOCAL);
    }
    expect(readAudit(ctx)).toMatchObject({ state: 'ok', total: 3, anchored: 3, unanchored: 0 });
    return ctx;
  }

  test('une entrée ancrée modifiée est détectée', async () => {
    const ctx = await filled();
    const row = ctx.db.query('SELECT payload FROM audit WHERE seq = 2').get() as { payload: Uint8Array };
    const payload = new Uint8Array(row.payload);
    payload[payload.length - 1] ^= 1;
    sql(ctx, 'UPDATE audit SET payload = ? WHERE seq = 2', payload);

    const report = readAudit(ctx);
    expect(report.state).toBe('altéré');
    expect(report.problems.join(' ')).toContain('entrée 2');
  });

  test('une chaîne recalculée après suppression ne trompe pas l’ancre', async () => {
    const ctx = await filled();
    // Suppression de l'entrée 2, puis renumérotation et rechaînage complets : la
    // chaîne est cohérente, mais l'ancre (HMAC sous la VMK) ne l'est plus.
    const { chainHash } = await import('../src/audit.ts');
    sql(ctx, 'DELETE FROM audit WHERE seq = 2');
    sql(ctx, 'UPDATE audit SET seq = 2 WHERE seq = 3');
    const rows = ctx.db.query('SELECT seq, ts, eph, payload FROM audit ORDER BY seq').all() as Array<{
      seq: number;
      ts: number;
      eph: Uint8Array;
      payload: Uint8Array;
    }>;
    let prev = '0'.repeat(64);
    for (const row of rows) {
      prev = chainHash(prev, row.seq, row.ts, row.eph, row.payload);
      sql(ctx, 'UPDATE audit SET hash = ? WHERE seq = ?', prev, row.seq);
    }

    expect(readAudit(ctx).state).toBe('altéré');
  });

  test('un journal vidé ou tronqué sous l’ancre est détecté', async () => {
    const ctx = await filled();
    sql(ctx, 'DELETE FROM audit');
    expect(readAudit(ctx).state).toBe('altéré');
  });

  test('remettre une ancre plus ancienne et effacer les entrées au-delà est détecté', async () => {
    const ctx = await filled();
    const { getMetaText } = await import('../src/db.ts');
    const { checkIntegrity } = await import('../src/integrity.ts');
    const anchor = getMetaText(ctx.db, 'audit.anchor')!;
    const seq = getMetaText(ctx.db, 'audit.anchor.seq')!;
    await executeOp(ctx, { op: 'add', options: { name: 'd', type: 'note', value: 'd', tags: [] } }, LOCAL);
    await executeOp(ctx, { op: 'add', options: { name: 'e', type: 'note', value: 'e', tags: [] } }, LOCAL);
    expect(readAudit(ctx)).toMatchObject({ state: 'ok', total: 5, anchored: 5 });

    setMeta(ctx.db, 'audit.anchor', anchor);
    setMeta(ctx.db, 'audit.anchor.seq', seq);
    sql(ctx, 'DELETE FROM audit WHERE seq > ?', Number(seq));

    expect(checkIntegrity(ctx)).toBe('altéré');
    const report = (await executeAdminOp(ctx, { op: 'audit' }, LOCAL)) as { state: string };
    expect(report.state).toBe('altéré');
  });

  test('une clé publique remplacée est détectée', async () => {
    const ctx = await filled();
    const { generateKeyPairSync } = await import('node:crypto');
    const jwk = generateKeyPairSync('x25519').publicKey.export({ format: 'jwk' }) as { x: string };
    setMeta(ctx.db, 'audit.pub', Buffer.from(jwk.x, 'base64url'));
    expect(readAudit(ctx).state).toBe('altéré');
  });

  test('une opération suivante ne cautionne pas un journal altéré', async () => {
    const ctx = await filled();
    sql(ctx, 'DELETE FROM audit WHERE seq = 1');
    await executeOp(ctx, { op: 'get', name: 'a' }, LOCAL);
    expect(readAudit(ctx).state).toBe('altéré');
  });

  test('limite connue : une entrée non ancrée peut disparaître sans trace', async () => {
    const ctx = await filled();
    appendAudit(ctx.db, { actor: { kind: 'token', id: null }, action: 'get', outcome: 'denied' });
    expect(readAudit(ctx)).toMatchObject({ state: 'ok', unanchored: 1 });

    sql(ctx, 'DELETE FROM audit WHERE seq = 4');
    expect(readAudit(ctx)).toMatchObject({ state: 'ok', total: 3, unanchored: 0 });
  });

  test('la prochaine opération humaine ancre les entrées des agents', async () => {
    const ctx = await filled();
    appendAudit(ctx.db, { actor: { kind: 'token', id: null }, action: 'get', outcome: 'denied' });
    await executeOp(ctx, { op: 'get', name: 'a' }, LOCAL);
    expect(readAudit(ctx)).toMatchObject({ state: 'ok', total: 5, anchored: 5, unanchored: 0 });
  });
});

describe("journal d'audit — bout en bout", () => {
  test('CLI : session, refus de session et verrouillage', async () => {
    const { home, ctx } = await setup();
    ctx.db.close();
    expect(cli(home, ['add', 'k', '--value', 'v']).code).toBe(0);

    const unlocked = cli(home, ['unlock', '--json']);
    const session = (JSON.parse(unlocked.out) as { session: string }).session;
    expect(cli(home, ['get', 'k'], { HUSH_SESSION: session }).code).toBe(0);
    expect(cli(home, ['audit'], { HUSH_SESSION: 'hushs_faux' }).code).not.toBe(0);
    cli(home, ['lock']);

    const out = cli(home, ['audit', '--json']);
    expect(out.code).toBe(0);
    const report = JSON.parse(out.out) as { state: string; entries: AuditEntry[] };
    expect(report.state).toBe('ok');
    const lines = report.entries.reverse().map((entry) => `${entry.actor.kind}:${entry.action}:${entry.outcome}`);
    expect(lines).toEqual([
      'local:add:ok',
      'session:unlock:ok',
      'session:get:ok',
      'session:audit:denied',
      'local:lock:ok',
    ]);
    // Le jeton de session n'apparaît jamais, seulement son empreinte.
    expect(out.out).not.toContain(session);
  });

  test('RPC : appareil appairé, appareil inconnu, mot de passe distant faux', async () => {
    const { home, ctx } = await setup();
    const code = createInvite(ctx.db).words.join(' ');
    addItem(ctx, { name: 'github', type: 'password', value: 's3cr3t', tags: [] });

    const rpc = (payload: Record<string, unknown>): Reply => {
      const proc = Bun.spawnSync(['bun', 'run', 'src/main.ts', '__rpc'], {
        cwd: ROOT,
        env: { ...process.env, HUSH_HOME: home },
        stdin: Buffer.from(JSON.stringify(payload)),
        stdout: 'pipe',
        stderr: 'pipe',
      });
      return JSON.parse(proc.stdout.toString().trim()) as Reply;
    };

    const client = '11111111-2222-3333-4444-555555555555';
    expect(rpc({ op: 'pair', code, client_id: client, label: 'portable' }).ok).toBe(true);
    expect(rpc({ op: 'get', name: 'github', client_id: client, password: PASSWORD }).ok).toBe(true);
    expect(rpc({ op: 'get', name: 'github', client_id: client, password: 'faux' }).ok).toBe(false);
    expect(rpc({ op: 'get', name: 'github', client_id: 'inconnu', password: PASSWORD }).ok).toBe(false);

    const report = (await executeAdminOp(ctx, { op: 'audit', filter: { actor: 'remote' } })) as {
      entries: AuditEntry[];
    };
    const lines = report.entries.reverse().map((entry) => `${entry.actor_label}:${entry.action}:${entry.outcome}`);
    expect(lines).toEqual([
      'distant portable:pair:ok',
      'distant portable:get:ok',
      'distant portable:unlock:denied',
      'distant inconnu:get:denied',
    ]);
  });

  test('RPC : une proposition refusée à un appareil inconnu garde son nom d’opération', async () => {
    const { home, ctx } = await setup();
    Bun.spawnSync(['bun', 'run', 'src/main.ts', '__rpc'], {
      cwd: ROOT,
      env: { ...process.env, HUSH_HOME: home },
      stdin: Buffer.from(JSON.stringify({ op: 'proposal.create', client_id: 'inconnu' })),
    });
    expect(journal(ctx).slice(-1)[0]?.action).toBe('proposal.create');
  });

  test('RPC : un appareil inconnu n\'écrit au journal ni son opération ni son identifiant bruts', async () => {
    const { home, ctx } = await setup();
    const hostile = `\u001b]52;c;eA==\u0007${'x'.repeat(100_000)}`;
    const proc = Bun.spawnSync(['bun', 'run', 'src/main.ts', '__rpc'], {
      cwd: ROOT,
      env: { ...process.env, HUSH_HOME: home },
      stdin: Buffer.from(JSON.stringify({ op: hostile, client_id: hostile })),
      stdout: 'pipe',
      stderr: 'pipe',
    });
    expect((JSON.parse(proc.stdout.toString().trim()) as Reply).ok).toBe(false);

    const [entry] = journal(ctx).slice(-1);
    expect(entry?.action).toBe('unknown');
    expect(entry?.outcome).toBe('denied');
    expect(JSON.stringify(entry)).not.toContain('xxxx');
    expect(JSON.stringify(entry)).not.toContain('u001b');
  });
});

describe('journal d\'audit — rétention, CLI', () => {
  /** Écrit des entrées datées : la date entre dans l'AAD, donc il faut la fixer à l'écriture. */
  function seed(ctx: VaultContext, old: number, recent: number): void {
    const past = Date.now() - 400 * 86_400_000;
    for (let i = 0; i < old; i += 1) {
      appendAudit(ctx.db, { actor: { kind: 'local' }, action: 'vieux', outcome: 'ok' }, ctx, past + i * 1000);
    }
    for (let i = 0; i < recent; i += 1) {
      appendAudit(ctx.db, { actor: { kind: 'local' }, action: 'recent', outcome: 'ok' }, ctx);
    }
  }

  test('le plan ne supprime rien, l’archive non plus', async () => {
    const { home, ctx } = await setup();
    seed(ctx, 3, 1);
    ctx.db.close();

    const plan = cli(home, ['audit', 'retention', '--json']);
    expect(plan.code).toBe(0);
    const parsed = JSON.parse(plan.out) as { removable: number; keep: number; total: number };
    expect(parsed.removable).toBe(3);
    expect(parsed.keep).toBe(1);

    const archive = cli(home, ['audit', 'export', join(home, 'a.json'), '--json']);
    expect(archive.code).toBe(0);
    expect((JSON.parse(archive.out) as { entries: number }).entries).toBe(3);

    // Seule l'entrée de l'export s'est ajoutée ; rien n'a été purgé.
    const after = JSON.parse(cli(home, ['audit', '--json']).out) as {
      total: number;
      entries: Array<{ action: string }>;
    };
    expect(after.total).toBe(parsed.total + 1);
    expect(after.entries.some((entry) => entry.action === 'audit.export')).toBe(true);
  });

  test('prune sans archive refuse', async () => {
    const { home, ctx } = await setup();
    seed(ctx, 2, 1);
    ctx.db.close();
    const res = cli(home, ['audit', 'prune', '--archive', join(home, 'absent.json'), '--yes']);
    expect(res.code).not.toBe(0);
    expect(cli(home, ['audit', '--json'])).toBeDefined();
  });

  test('prune avec une archive périmée refuse et ne supprime rien', async () => {
    const { home, ctx } = await setup();
    seed(ctx, 3, 0);
    const past = Date.now() - 390 * 86_400_000;
    for (let i = 0; i < 2; i += 1) {
      appendAudit(ctx.db, { actor: { kind: 'local' }, action: 'vieux2', outcome: 'ok' }, ctx, past + i * 1000);
    }
    appendAudit(ctx.db, { actor: { kind: 'local' }, action: 'recent', outcome: 'ok' }, ctx);
    const archive = join(home, 'old.json');
    // L'archive s'arrête avant les entrées de 390 jours, que la purge prendrait.
    cli(home, ['audit', 'export', archive, '--keep-days', '395']);
    const before = (JSON.parse(cli(home, ['audit', '--json']).out) as { total: number }).total;
    ctx.db.close();

    const res = cli(home, ['audit', 'prune', '--archive', archive, '--yes']);
    expect(res.code).not.toBe(0);
    expect(res.err).toMatch(/archive (ne couvre pas|ne correspond pas)/);
    // Le refus est consigné (une entrée de plus), mais aucune entrée n'est purgée.
    const after = JSON.parse(cli(home, ['audit', '--limit', '0', '--json']).out) as {
      total: number;
      state: string;
      entries: Array<{ action: string; outcome: string }>;
    };
    expect(after.total).toBeGreaterThanOrEqual(before);
    expect(after.state).toBe('ok');
    expect(after.entries.filter((entry) => entry.action === 'vieux').length).toBe(3);
    // Une tentative refusée est un événement de sécurité : elle est consignée.
    expect(after.entries.some((entry) => entry.action === 'audit.prune' && entry.outcome === 'error')).toBe(true);
  });

  test('prune heureux : purge, journal intègre, purge consignée', async () => {
    const { home, ctx } = await setup();
    seed(ctx, 4, 2);
    const archive = join(home, 'ok.json');
    expect(cli(home, ['audit', 'export', archive]).code).toBe(0);
    ctx.db.close();

    const res = cli(home, ['audit', 'prune', '--archive', archive, '--yes', '--json']);
    expect(res.code).toBe(0);
    const parsed = JSON.parse(res.out) as { purged: number; kept: number; base: { seq: number } };
    expect(parsed.purged).toBe(4);
    expect(parsed.base.seq).toBe(4);

    const report = JSON.parse(cli(home, ['audit', '--limit', '0', '--json']).out) as {
      state: string;
      total: number;
      entries: Array<{ action: string }>;
    };
    expect(report.state).toBe('ok');
    // 2 entrées récentes + l'export + la purge elle-même.
    expect(report.total).toBe(4);
    expect(report.entries.some((entry) => entry.action === 'audit.retention')).toBe(true);

    // Le diagnostic reste vert.
    const doctor = JSON.parse(cli(home, ['doctor', '--json']).out) as { audit: { state: string } };
    expect(doctor.audit.state).toBe('ok');
  });

  test('une archive d’un autre coffre est refusée', async () => {
    const first = await setup();
    seed(first.ctx, 3, 0);
    const archive = join(first.home, 'foreign.json');
    expect(cli(first.home, ['audit', 'export', archive]).code).toBe(0);
    first.ctx.db.close();

    const second = await setup();
    seed(second.ctx, 3, 0);
    second.ctx.db.close();

    const res = cli(second.home, ['audit', 'prune', '--archive', archive, '--yes']);
    expect(res.code).not.toBe(0);
    expect(res.err).toMatch(/autre coffre/);
  });
});

describe('journal : nom demandé par un jeton', () => {
  test('un nom démesuré ou piégé n’est pas consigné tel quel', async () => {
    const { ctx } = await setup();
    const token = await withToken(ctx);
    const name = `\u001b]52;c;eA==\u0007${'Z'.repeat(100_000)}`;
    expect(() => readWithToken(ctx.db, token, { op: 'get', name })).toThrow();

    const entry = journal(ctx).at(-1)!;
    expect(entry.outcome).toBe('denied');
    expect(JSON.stringify(entry).length).toBeLessThan(1500);
    expect(JSON.stringify(entry)).not.toContain('u001b');
  });
});
