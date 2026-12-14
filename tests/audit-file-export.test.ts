// SPDX-License-Identifier: AGPL-3.0-or-later
import { afterEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  AUDIT_EXPORT_SCHEMA,
  buildAuditExport,
  parseWhen,
  writeAuditExport,
} from '../src/auditExport.ts';
import type { AuditEntry, AuditReport } from '../src/audit.ts';
import { removeDir } from './support/rm.ts';
import { expectMode } from './support/platform.ts';

const dirs: string[] = [];
const tempDir = (): string => {
  const dir = mkdtempSync(join(tmpdir(), 'hush-audit-file-'));
  dirs.push(dir);
  return dir;
};
afterEach(() => {
  for (const dir of dirs.splice(0)) removeDir(dir);
});

const T0 = Date.UTC(2026, 11, 10, 12, 0, 0);
const entry = (seq: number, minutes: number, patch: Partial<AuditEntry> = {}): AuditEntry => ({
  seq,
  ts: T0 + minutes * 60_000,
  actor: { kind: 'local' },
  action: 'get',
  item: { id: `id-${seq}`, name: `secret-${seq}` },
  outcome: 'ok',
  ...patch,
});

// Du plus récent au plus ancien, comme le journal les rend.
const report = (): AuditReport => ({
  state: 'ok',
  total: 4,
  anchored: 3,
  unanchored: 1,
  problems: [],
  entries: [
    entry(4, 30, { actor: { kind: 'token', id: 'tok1' }, action: 'get', outcome: 'denied', detail: 'hors périmètre' }),
    entry(3, 20, { actor: { kind: 'agent', label: 'claude' }, action: 'request' }),
    entry(2, 10, { action: 'add' }),
    entry(1, 0, { action: 'init', item: null }),
  ],
});

describe('export du journal en JSON', () => {
  test('ordre chronologique, heure lisible, ancrage par entrée, résumé', () => {
    const doc = buildAuditExport(report(), {
      context: 'vps',
      version: '0.2.1',
      filters: { limit: 0 },
      now: T0 + 3_600_000,
    });

    expect(doc.schema).toBe(AUDIT_EXPORT_SCHEMA);
    expect(doc.context).toBe('vps');
    expect(doc.exported_at).toBe('2026-12-10T13:00:00.000Z');
    expect(doc.entries.map((row) => row.seq)).toEqual([1, 2, 3, 4]);
    expect(doc.entries[0]!.time).toBe('2026-12-10T12:00:00.000Z');
    expect(doc.entries.map((row) => row.anchored)).toEqual([true, true, true, false]);

    expect(doc.integrity).toEqual({ state: 'ok', total: 4, anchored: 3, unanchored: 1, problems: [] });
    expect(doc.summary.entries).toBe(4);
    expect(doc.summary.not_ok).toBe(1);
    expect(doc.summary.by_outcome).toEqual({ ok: 3, denied: 1 });
    expect(doc.summary.by_actor).toEqual({ local: 2, agent: 1, token: 1 });
    expect(doc.summary.first).toBe('2026-12-10T12:00:00.000Z');
    expect(doc.summary.last).toBe('2026-12-10T12:30:00.000Z');
  });

  test('--since / --until bornent les entrées, et le fichier le dit', () => {
    const doc = buildAuditExport(report(), {
      context: 'local',
      version: '0.2.1',
      filters: {},
      since: T0 + 5 * 60_000,
      until: T0 + 25 * 60_000,
    });
    expect(doc.entries.map((row) => row.seq)).toEqual([2, 3]);
    expect(doc.filters.since).toBe('2026-12-10T12:05:00.000Z');
    expect(doc.filters.until).toBe('2026-12-10T12:25:00.000Z');
  });

  test('un journal altéré reste signalé dans le fichier', () => {
    const bad = { ...report(), state: 'altéré' as const, problems: ['chaîne rompue à 3'] };
    const doc = buildAuditExport(bad, { context: 'local', version: 'x', filters: {} });
    expect(doc.integrity.state).toBe('altéré');
    expect(doc.integrity.problems).toEqual(['chaîne rompue à 3']);
  });

  test('écriture en 0600, refus d’écraser, --force, dossier absent', () => {
    const dir = tempDir();
    const file = join(dir, 'audit.json');
    const doc = buildAuditExport(report(), { context: 'local', version: '0.2.1', filters: {} });

    const size = writeAuditExport(file, doc);
    expect(size).toBeGreaterThan(100);
    expectMode(file, 0o600);
    expect(JSON.parse(readFileSync(file, 'utf8')).schema).toBe(AUDIT_EXPORT_SCHEMA);

    expect(() => writeAuditExport(file, doc)).toThrow(/existe déjà/);

    writeFileSync(file, 'ancien', { mode: 0o644 });
    writeAuditExport(file, doc, true);
    expectMode(file, 0o600);
    expect(readFileSync(file, 'utf8')).toContain('hush.audit-export/1');

    expect(() => writeAuditExport(join(dir, 'absent', 'a.json'), doc)).toThrow(/n’existe pas/);
  });

  test('parseWhen : durées et dates, sinon une erreur claire', () => {
    const now = Date.UTC(2026, 11, 10, 12, 0, 0);
    expect(parseWhen('30m', 'since', now)).toBe(now - 30 * 60_000);
    expect(parseWhen('24h', 'since', now)).toBe(now - 24 * 3_600_000);
    expect(parseWhen('7d', 'since', now)).toBe(now - 7 * 86_400_000);
    expect(parseWhen('2w', 'since', now)).toBe(now - 14 * 86_400_000);
    expect(parseWhen('2026-12-01', 'since', now)).toBe(Date.parse('2026-12-01'));
    expect(() => parseWhen('hier', 'since', now)).toThrow(/--since/);
  });
});
