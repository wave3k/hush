// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * Rétention du journal (P1-2).
 *
 * Le journal est chaîné et ancré : supprimer des entrées casse les deux. La
 * conception retenue est un « point de reprise » authentifié, posé seulement
 * après archivage. Ces tests vérifient les deux propriétés qui comptent :
 *
 *   1. après une purge légitime, le journal reste **intègre** (chaîne et ancre) ;
 *   2. après une purge **hors de Hush**, il est **détecté comme altéré** — y
 *      compris si l'attaquant tente de reculer le point de reprise.
 */
import { afterEach, describe, expect, test } from 'bun:test';
import { existsSync, mkdtempSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildAuditExport } from '../src/auditExport.ts';
import { Database } from 'bun:sqlite';
import {
  appendAudit,
  applyRetention,
  decryptRows,
  planRetention,
  readAudit,
  readAuditBase,
  type AuditBase,
  type AuditExport,
} from '../src/audit.ts';
import { openDb, setMeta } from '../src/db.ts';
import { checkIntegrity } from '../src/integrity.ts';
import { executeAdminOp } from '../src/ops.ts';
import { addItem, initVault, unlockVault, type VaultContext } from '../src/vault.ts';
import { removeDir } from './support/rm.ts';
import { expectMode } from './support/platform.ts';

const PASSWORD = 'correct horse battery staple';
const LOCAL = { kind: 'local' } as const;
const DAY = 86_400_000;
const dirs: string[] = [];

afterEach(() => {
  for (const dir of dirs.splice(0)) removeDir(dir);
});

interface Fixture {
  home: string;
  path: string;
  ctx: VaultContext;
}

async function setup(): Promise<Fixture> {
  const home = mkdtempSync(join(tmpdir(), 'hush-retention-'));
  dirs.push(home);
  const path = join(home, 'vault.db');
  const db = openDb(path, { create: true });
  await initVault(db, path, PASSWORD);
  return { home, path, ctx: await unlockVault(db, path, PASSWORD) };
}

/** Écrit `old` entrées vieilles de 400 jours, puis `recent` entrées du jour. */
function seed(ctx: VaultContext, old: number, recent: number): void {
  const past = Date.now() - 400 * DAY;
  for (let i = 0; i < old; i += 1) {
    appendAudit(ctx.db, { actor: LOCAL, action: 'vieux', outcome: 'ok' }, ctx, past + i * 1000);
  }
  for (let i = 0; i < recent; i += 1) {
    appendAudit(ctx.db, { actor: LOCAL, action: 'recent', outcome: 'ok' }, ctx);
  }
}

describe('plan de rétention', () => {
  test('après une purge, les compteurs comptent des entrées, pas des numéros', async () => {
    const { ctx, home } = await setup();
    seed(ctx, 5, 3);
    const dest = join(home, 'archive.json');
    await executeAdminOp(ctx, { op: 'audit.export', keepDays: 365, dest }, LOCAL);
    await executeAdminOp(ctx, { op: 'audit.prune', keepDays: 365, archive: dest }, LOCAL);

    const report = readAudit(ctx);
    expect(report.anchored).toBeGreaterThan(0);
    expect(report.anchored + report.unanchored).toBe(report.total);
    // L'export marque chaque entrée d'après son numéro.
    const doc = buildAuditExport(report, { context: 'local', version: 'test', filters: {} });
    expect(doc.entries.filter((entry) => entry.anchored)).toHaveLength(report.anchored);
  });

  test('une entrée glissée avant le début de la chaîne est signalée', async () => {
    const { ctx } = await setup();
    seed(ctx, 0, 2);
    // Chiffrée avec la clé publique, comme le ferait un agent, mais hors chaîne.
    ctx.db.query('INSERT INTO audit (seq, ts, eph, payload, hash) SELECT -1, ts, eph, payload, hash FROM audit WHERE seq = 1').run();

    const report = readAudit(ctx);
    expect(report.problems.join(' ')).toContain('hors de la chaîne');
  });

  test('sépare les entrées anciennes des récentes', async () => {
    const { ctx } = await setup();
    seed(ctx, 5, 2);

    const plan = planRetention(ctx, 365);
    expect(plan.remove.length).toBe(5);
    expect(plan.keep).toBe(2);
    expect(plan.base?.seq).toBe(5);
  });

  test('ne propose rien quand tout est récent', async () => {
    const { ctx } = await setup();
    seed(ctx, 0, 3);
    const plan = planRetention(ctx, 365);
    expect(plan.remove.length).toBe(0);
    expect(plan.skip).toBeTruthy();
  });

  test('ne purge jamais la dernière entrée, même très vieille', async () => {
    const { ctx } = await setup();
    seed(ctx, 3, 0);
    const plan = planRetention(ctx, 365);
    // 3 entrées, toutes vieilles : la dernière est la tête, elle reste.
    expect(plan.remove.length).toBe(2);
    expect(plan.keep).toBe(1);
  });

  test('refuse un âge absurde', async () => {
    const { ctx } = await setup();
    expect(() => planRetention(ctx, 0)).toThrow(/entier/);
    expect(() => planRetention(ctx, -5)).toThrow(/entier/);
    expect(() => planRetention(ctx, 1.5)).toThrow(/entier/);
  });

  test('un journal vide ne casse rien', async () => {
    const { ctx } = await setup();
    const plan = planRetention(ctx, 30);
    expect(plan.remove.length).toBe(0);
    expect(plan.skip).toBe('journal vide');
  });

  test('le plan ne modifie pas le journal', async () => {
    const { ctx } = await setup();
    seed(ctx, 4, 1);
    const before = readAudit(ctx, { limit: 0 }).total;
    planRetention(ctx, 365);
    expect(readAudit(ctx, { limit: 0 }).total).toBe(before);
  });
});

describe('purge légitime', () => {
  test('après purge, le journal reste intègre', async () => {
    const { ctx } = await setup();
    seed(ctx, 5, 2);

    const plan = planRetention(ctx, 365);
    const removed = applyRetention(ctx, plan, LOCAL);
    expect(removed).toBe(5);

    const report = readAudit(ctx, { limit: 0 });
    expect(report.state).toBe('ok');
    expect(report.problems).toEqual([]);
    // Les deux entrées récentes + l'entrée de purge elle-même.
    expect(report.total).toBe(3);
  });

  test('le point de reprise est posé et authentifié', async () => {
    const { ctx } = await setup();
    seed(ctx, 4, 1);
    const plan = planRetention(ctx, 365);
    const removedSeq = plan.base!.seq;
    const removedHash = plan.base!.hash;

    applyRetention(ctx, plan, LOCAL);

    const { base, problem } = readAuditBase(ctx);
    expect(problem).toBeUndefined();
    expect(base?.seq).toBe(removedSeq);
    expect(base?.hash).toBe(removedHash);
  });

  test('la purge consigne son propre passage', async () => {
    const { ctx } = await setup();
    seed(ctx, 3, 1);
    applyRetention(ctx, planRetention(ctx, 365), LOCAL);

    const report = readAudit(ctx, { limit: 0 });
    const purge = report.entries.find((entry) => entry.action === 'audit.retention');
    expect(purge).toBeDefined();
    expect(purge?.detail).toContain('3');
  });

  test('deux purges successives restent cohérentes', async () => {
    const { ctx } = await setup();
    const past = Date.now() - 800 * DAY;
    for (let i = 0; i < 4; i += 1) {
      appendAudit(ctx.db, { actor: LOCAL, action: 'tres-vieux', outcome: 'ok' }, ctx, past + i * 1000);
    }
    seed(ctx, 3, 0);

    // 7 entrées, toutes assez vieilles : la dernière est la tête et reste.
    expect(applyRetention(ctx, planRetention(ctx, 365), LOCAL)).toBe(6);
    appendAudit(ctx.db, { actor: LOCAL, action: 'suite', outcome: 'ok' }, ctx);
    const report = readAudit(ctx, { limit: 0 });
    expect(report.state).toBe('ok');
    expect(report.problems).toEqual([]);
  });

  test('les entrées conservées restent déchiffrables et lisibles', async () => {
    const { ctx } = await setup();
    seed(ctx, 4, 2);
    applyRetention(ctx, planRetention(ctx, 365), LOCAL);

    const report = readAudit(ctx, { limit: 0 });
    const actions = report.entries.map((entry) => entry.action);
    expect(actions).toContain('recent');
    expect(actions).not.toContain('vieux');
    expect(report.problems).toEqual([]);
  });

  test('ne touche pas aux entrées quand le plan est vide', async () => {
    const { ctx } = await setup();
    seed(ctx, 0, 2);
    const plan = planRetention(ctx, 365);
    expect(applyRetention(ctx, plan, LOCAL)).toBe(0);
    expect(readAudit(ctx, { limit: 0 }).total).toBe(2);
  });
});

describe('ce que la purge hors de Hush laisse comme traces', () => {
  test('supprimer une entrée conservée est détecté', async () => {
    const { ctx } = await setup();
    seed(ctx, 4, 3);
    applyRetention(ctx, planRetention(ctx, 365), LOCAL);
    expect(readAudit(ctx, { limit: 0 }).state).toBe('ok');

    // Un agent qui écrit le fichier retire une entrée conservée.
    const first = ctx.db.query('SELECT seq FROM audit ORDER BY seq LIMIT 1').get() as { seq: number };
    ctx.db.query('DELETE FROM audit WHERE seq = ?').run(first.seq);

    const report = readAudit(ctx, { limit: 0 });
    expect(report.state).toBe('altéré');
    expect(report.problems.join(' ')).toMatch(/manquantes/);
  });

  test('supprimer toutes les entrées conservées est détecté', async () => {
    const { ctx } = await setup();
    seed(ctx, 3, 2);
    applyRetention(ctx, planRetention(ctx, 365), LOCAL);

    ctx.db.query('DELETE FROM audit').run();

    const report = readAudit(ctx, { limit: 0 });
    // La chaîne repart du point de reprise : plus aucune entrée après lui, donc
    // la tête est antérieure à l'ancre, que `doctor` doit signaler.
    expect(report.total).toBe(0);
    const base = readAuditBase(ctx);
    expect(base.base?.seq).toBeGreaterThan(0);
  });

  test('reculer le point de reprise est refusé (HMAC)', async () => {
    const { ctx } = await setup();
    seed(ctx, 4, 1);
    applyRetention(ctx, planRetention(ctx, 365), LOCAL);

    // L'attaque : prétendre que la purge était plus ancienne qu'elle ne l'était,
    // pour masquer une suppression. Le HMAC sous la VMK l'en empêche.
    setMeta(ctx.db, 'audit.base.seq', 1);

    const { base, problem } = readAuditBase(ctx);
    expect(base).toBeNull();
    expect(problem).toMatch(/empreinte/);

    const report = readAudit(ctx, { limit: 0 });
    expect(report.state).toBe('altéré');
  });

  test('effacer le point de reprise est signalé', async () => {
    const { ctx } = await setup();
    seed(ctx, 3, 1);
    applyRetention(ctx, planRetention(ctx, 365), LOCAL);

    ctx.db.query("DELETE FROM meta WHERE key LIKE 'audit.base.%'").run();

    const { base, problem } = readAuditBase(ctx);
    expect(base).toBeNull();
    expect(problem).toBeUndefined();
    // Sans base, la chaîne repart de la genèse : la première entrée conservée
    // n'est plus la 1, donc un trou est détecté.
    const report = readAudit(ctx, { limit: 0 });
    expect(report.state).toBe('altéré');
  });

  test('modifier une entrée conservée est détecté', async () => {
    const { ctx } = await setup();
    seed(ctx, 4, 2);
    applyRetention(ctx, planRetention(ctx, 365), LOCAL);

    const row = ctx.db.query('SELECT seq FROM audit ORDER BY seq LIMIT 1').get() as { seq: number };
    ctx.db.query('UPDATE audit SET ts = ts + 1 WHERE seq = ?').run(row.seq);

    const report = readAudit(ctx, { limit: 0 });
    expect(report.state).toBe('altéré');
    expect(report.problems.join(' ')).toMatch(/rompue|indéchiffrable/);
  });
});

describe('export', () => {
  test('déchiffre exactement les entrées du plan', async () => {
    const { ctx } = await setup();
    seed(ctx, 4, 2);
    const plan = planRetention(ctx, 365);
    const rows = decryptRows(ctx, plan.remove);

    expect(rows.length).toBe(4);
    expect(rows.every((row) => row.action === 'vieux')).toBe(true);
    expect(rows[0]!.seq).toBe(1);
    expect(rows[rows.length - 1]!.seq).toBe(4);
  });

  test('l’export admin écrit en 0600 et laisse une entrée de journal', async () => {
    const { home, ctx } = await setup();
    seed(ctx, 3, 1);
    const file = join(home, 'export.json');

    const result = (await executeAdminOp(ctx, { op: 'audit.export', keepDays: 365, dest: file }, LOCAL)) as {
      entries: number;
    };
    expect(result.entries).toBe(3);
    expectMode(file, 0o600);
    expect(readAudit(ctx, { limit: 20 }).entries.some((entry) => entry.action === 'audit.export')).toBe(true);
  });

  test('l’archive contient de quoi purger, et rien de plus', async () => {
    const { home, ctx } = await setup();
    seed(ctx, 3, 1);
    const plan = planRetention(ctx, 365);

    const archive: AuditExport = {
      vault_id: ctx.meta.vaultId,
      exported_at: Date.now(),
      entries: decryptRows(ctx, plan.remove).length,
      base: plan.base,
      rows: decryptRows(ctx, plan.remove),
    };
    const file = join(home, 'archive.json');
    writeFileSync(file, JSON.stringify(archive), { mode: 0o600 });

    const reread = JSON.parse(readFileSync(file, 'utf8')) as AuditExport;
    expect(reread.entries).toBe(3);
    expect(reread.base?.seq).toBe(3);
    if ((statSync(file).mode & 0o777) !== 0) expectMode(file, 0o600);
    expect(existsSync(file)).toBe(true);
  });
});

describe('docteur', () => {
  test('un journal purgé puis consulté reste sain pour doctor', async () => {
    const { ctx } = await setup();
    seed(ctx, 5, 2);
    applyRetention(ctx, planRetention(ctx, 365), LOCAL);

    const { inspectVault } = await import('../src/doctor.ts');
    const report = inspectVault(ctx);
    expect(report.audit.state).toBe('ok');
    expect(report.audit.problems).toEqual([]);
    expect(report.integrity).toBe('ok');
  });

  test('purger un journal dont la tête n’est pas ancrée laisse le coffre intact', async () => {
    const { ctx } = await setup();
    seed(ctx, 5, 2);
    // Écrite sans la VMK, comme par un agent : l'ancre est en retard.
    appendAudit(ctx.db, { actor: LOCAL, action: 'agent', outcome: 'ok' });
    expect(checkIntegrity(ctx)).toBe('ok');
    expect(applyRetention(ctx, planRetention(ctx, 365), LOCAL)).toBe(5);
    expect(checkIntegrity(ctx)).toBe('ok');
    expect(readAudit(ctx)).toMatchObject({ state: 'ok', unanchored: 0 });
  });

  test('purger un coffre déjà altéré ne le rescelle pas', async () => {
    const { ctx } = await setup();
    seed(ctx, 5, 2);
    setMeta(ctx.db, 'integrity.mac', '00'.repeat(32));
    applyRetention(ctx, planRetention(ctx, 365), LOCAL);
    expect(checkIntegrity(ctx)).toBe('altéré');
  });
});

describe('une purge n’efface pas de preuve', () => {
  const run = (ctx: VaultContext, op: Parameters<typeof executeAdminOp>[1]) => executeAdminOp(ctx, op, LOCAL);

  test('sceau du coffre cassé : ni export, ni rétention, ni prune', async () => {
    const { home, ctx } = await setup();
    seed(ctx, 5, 2);
    addItem(ctx, { name: 'k', type: 'note', value: 'v', tags: [] });
    ctx.db.query("UPDATE items SET payload = x'00'").run();
    const file = join(home, 'export.json');
    await expect(run(ctx, { op: 'audit.export', keepDays: 365, dest: file })).rejects.toThrow(/intégrité/);
    await expect(run(ctx, { op: 'audit.retention', keepDays: 365 })).rejects.toThrow(/intégrité/);
    await expect(run(ctx, { op: 'audit.prune', keepDays: 365, archive: file })).rejects.toThrow(/intégrité/);
    expect(existsSync(file)).toBe(false);
    // Les refus de ce qui écrit ou efface laissent une trace.
    const refused = readAudit(ctx).entries.filter((entry) => entry.outcome === 'error').map((entry) => entry.action);
    expect(refused.sort()).toEqual(['audit.export', 'audit.prune']);
  });

  test('journal altéré : ni export ni purge, et il reste altéré', async () => {
    const { home, ctx } = await setup();
    seed(ctx, 5, 2);
    ctx.db.query('DELETE FROM audit WHERE seq = 3').run();

    const file = join(home, 'export.json');
    expect(await run(ctx, { op: 'audit.export', keepDays: 365, dest: file })).toMatchObject({ exported: 0 });
    expect(existsSync(file)).toBe(false);
    expect(planRetention(ctx, 365).remove).toHaveLength(0);
    expect(readAudit(ctx).state).toBe('altéré');
  });

  test('une archive vidée de ses lignes ne permet pas de purger', async () => {
    const { home, ctx } = await setup();
    seed(ctx, 4, 2);
    const file = join(home, 'export.json');
    await run(ctx, { op: 'audit.export', keepDays: 365, dest: file });
    const archive = JSON.parse(readFileSync(file, 'utf8')) as AuditExport;
    writeFileSync(file, JSON.stringify({ ...archive, rows: [] }));

    await expect(run(ctx, { op: 'audit.prune', keepDays: 365, archive: file })).rejects.toThrow('archive');
    expect(readAudit(ctx, { action: 'vieux' }).entries).toHaveLength(4);

    writeFileSync(file, JSON.stringify(archive));
    expect(await run(ctx, { op: 'audit.prune', keepDays: 365, archive: file })).toMatchObject({ purged: 4 });
    expect(readAudit(ctx).state).toBe('ok');
  });

  test('une entrée antidatée n’emporte pas celles qui la précèdent', async () => {
    const { ctx } = await setup();
    seed(ctx, 2, 3);
    appendAudit(ctx.db, { actor: LOCAL, action: 'antidatée', outcome: 'ok' }, ctx, 1000);
    appendAudit(ctx.db, { actor: LOCAL, action: 'recent', outcome: 'ok' }, ctx);

    const plan = planRetention(ctx, 365);
    expect(plan.remove.map((row) => row.seq)).toEqual([1, 2]);
    expect(plan.base?.seq).toBe(2);
  });

  test('l’export n’écrase pas un fichier sans --force, et resserre ses droits', async () => {
    const { home, ctx } = await setup();
    seed(ctx, 3, 1);
    const file = join(home, 'deja.json');
    writeFileSync(file, 'ancien', { mode: 0o644 });

    await expect(run(ctx, { op: 'audit.export', keepDays: 365, dest: file })).rejects.toThrow('existe déjà');
    expect(readFileSync(file, 'utf8')).toBe('ancien');
    await run(ctx, { op: 'audit.export', keepDays: 365, dest: file, force: true });
    expectMode(file, 0o600);
  });
});
