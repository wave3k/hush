// SPDX-License-Identifier: AGPL-3.0-or-later
import { chmodSync, existsSync, statSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { t } from './i18n.ts';
import { HushError } from './errors.ts';
import type { AuditEntry, AuditReport } from './audit.ts';

/**
 * Export du journal d'audit en un fichier JSON, à relire à la main ou à confier à
 * un agent pour qu'il l'audite.
 *
 * Le journal ne contient jamais de valeur de secret : des noms, des identifiants,
 * des acteurs, des résultats. Le fichier est en clair pour autant — il dit qui a lu
 * quoi et quand — d'où les droits 0600 et le refus d'écraser sans `--force`.
 *
 * À ne pas confondre avec `hush audit export`, l'archive de rétention qui précède
 * une purge.
 */

export const AUDIT_EXPORT_SCHEMA = 'hush.audit-export/1';

export interface AuditExportEntry extends AuditEntry {
  /** Même instant que `ts`, lisible : un agent n'a pas à convertir des millisecondes. */
  time: string;
  /** Faux : écrite depuis la dernière ancre, donc pas encore couverte par le contrôle d'intégrité. */
  anchored: boolean;
}

export interface AuditExport {
  schema: typeof AUDIT_EXPORT_SCHEMA;
  exported_at: string;
  hush_version: string;
  /** Coffre dont le journal vient (nom du contexte). */
  context: string;
  filters: Record<string, string | number | boolean | null>;
  integrity: {
    state: AuditReport['state'];
    total: number;
    anchored: number;
    unanchored: number;
    problems: string[];
  };
  summary: {
    entries: number;
    first: string | null;
    last: string | null;
    by_outcome: Record<string, number>;
    by_actor: Record<string, number>;
    by_action: Record<string, number>;
    /** Refus et échecs, du plus récent au plus ancien : ce qu'un audit regarde d'abord. */
    not_ok: number;
  };
  /** Du plus ancien au plus récent. */
  entries: AuditExportEntry[];
}

export interface AuditExportMeta {
  context: string;
  version: string;
  filters: AuditExport['filters'];
  now?: number;
  /** Bornes en millisecondes, appliquées ici : le journal ne filtre pas par date. */
  since?: number | null;
  until?: number | null;
}

const bump = (counts: Record<string, number>, key: string): void => {
  counts[key] = (counts[key] ?? 0) + 1;
};

export function buildAuditExport(report: AuditReport, meta: AuditExportMeta): AuditExport {
  const since = meta.since ?? null;
  const until = meta.until ?? null;

  const entries: AuditExportEntry[] = [...report.entries]
    .filter((entry) => (since === null || entry.ts >= since) && (until === null || entry.ts <= until))
    .sort((a, b) => a.seq - b.seq)
    .map((entry) => ({
      ...entry,
      time: new Date(entry.ts).toISOString(),
      anchored: entry.seq <= (report.anchor_seq ?? report.anchored),
    }));

  const summary: AuditExport['summary'] = {
    entries: entries.length,
    first: entries[0]?.time ?? null,
    last: entries.at(-1)?.time ?? null,
    by_outcome: {},
    by_actor: {},
    by_action: {},
    not_ok: 0,
  };
  for (const entry of entries) {
    bump(summary.by_outcome, entry.outcome);
    bump(summary.by_actor, entry.actor.kind);
    bump(summary.by_action, entry.action);
    if (entry.outcome !== 'ok') summary.not_ok += 1;
  }

  return {
    schema: AUDIT_EXPORT_SCHEMA,
    exported_at: new Date(meta.now ?? Date.now()).toISOString(),
    hush_version: meta.version,
    context: meta.context,
    filters: {
      ...meta.filters,
      since: since === null ? null : new Date(since).toISOString(),
      until: until === null ? null : new Date(until).toISOString(),
    },
    integrity: {
      state: report.state,
      total: report.total,
      anchored: report.anchored,
      unanchored: report.unanchored,
      problems: report.problems,
    },
    summary,
    entries,
  };
}

/**
 * Écrit le fichier en 0600, sans écraser un fichier existant (sauf `force`).
 * Renvoie la taille écrite.
 */
export function writeAuditExport(file: string, doc: AuditExport, force = false): number {
  const dir = dirname(file);
  if (!existsSync(dir) || !statSync(dir).isDirectory()) {
    throw new HushError(t('le dossier {dir} n’existe pas', { dir }));
  }
  if (!force && existsSync(file)) {
    throw new HushError(t('{file} existe déjà — --force pour l’écraser', { file }));
  }

  const body = `${JSON.stringify(doc, null, 2)}\n`;
  writeFileSync(file, body, { mode: 0o600, flag: force ? 'w' : 'wx' });
  // Un fichier écrasé garde ses anciens droits : on les resserre.
  chmodSync(file, 0o600);
  return Buffer.byteLength(body);
}

const UNITS: Record<string, number> = { m: 60_000, h: 3_600_000, d: 86_400_000, w: 604_800_000 };

/**
 * `--since` / `--until` : une durée avant maintenant (`30m`, `24h`, `7d`, `2w`) ou
 * une date (`2026-12-01`, `2026-12-01T08:00`, lue en heure locale sans fuseau).
 */
export function parseWhen(text: string, flag: string, now = Date.now()): number {
  const relative = /^(\d+)([mhdw])$/.exec(text.trim());
  if (relative) return now - Number(relative[1]) * UNITS[relative[2]!]!;

  const parsed = Date.parse(text.trim());
  if (Number.isNaN(parsed)) {
    throw new HushError(t('--{flag} : une durée (24h, 7d) ou une date (2026-12-01)', { flag }));
  }
  return parsed;
}
