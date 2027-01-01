// SPDX-License-Identifier: AGPL-3.0-or-later
import { t } from './i18n.ts';
import type { Database } from 'bun:sqlite';
import { itemsNeedingRotation, listStoredItems, listStoredVersions } from './db.ts';
import { checkIntegrity, sealFingerprint, sealIntegrity, type IntegrityState } from './integrity.ts';
import { decryptItem, openVersion, type VaultContext } from './vault.ts';
import { appendAudit, readAudit, restoreAuditPublicKey, type AuditState } from './audit.ts';
import { checkPermissions, type PermissionReport } from './permissions.ts';
import { describeUnlockLimiter } from './unlockLimit.ts';
import { dirname } from 'node:path';
import { DEFAULT_KDF } from './crypto.ts';

export interface DoctorReport {
  schema: number;
  wrap_version: number;
  kdf: { memoryKiB: number; iterations: number; parallelism: number };
  integrity: IntegrityState;
  items: number;
  unreadable_items: string[];
  unreadable_versions: string[];
  legacy_items: number;
  pending_rotations: number;
  plaintext_token_scopes: number;
  resealed: boolean;
  audit: { state: AuditState; total: number; unanchored: number; problems: string[] };
  permissions: PermissionReport;
  /** Paramètres Argon2id au-delà de 4 fois les défauts : lents, ou posés par un tiers. */
  kdf_heavy: boolean;
  /** État du limiteur de tentatives de déverrouillage, en clair. */
  unlock_limiter: string;
}

/** Diagnostic local. N'écrit rien, sauf si `reseal` accepte l'état actuel. */
export function inspectVault(ctx: VaultContext, reseal = false): DoctorReport {
  const db: Database = ctx.db;
  const stored = listStoredItems(db, true);
  const unreadableItems: string[] = [];
  const unreadableVersions: string[] = [];

  for (const item of stored) {
    try {
      decryptItem(ctx, item);
    } catch {
      unreadableItems.push(item.id);
    }
    for (const entry of listStoredVersions(db, item.id)) {
      try {
        openVersion(ctx, entry);
      } catch {
        unreadableVersions.push(`${item.id}#${entry.version}`);
      }
    }
  }

  if (reseal) {
    const before = sealFingerprint(db);
    restoreAuditPublicKey(ctx);
    sealIntegrity(ctx);
    appendAudit(
      db,
      { actor: { kind: 'local' }, action: 'doctor.reseal', outcome: 'ok', detail: `${before} → ${sealFingerprint(db)}` },
      ctx,
    );
  }

  const journal = readAudit(ctx, { limit: 1 });

  const count = (sql: string): number => (db.query(sql).get() as { n: number }).n;

  return {
    schema: ctx.meta.schema,
    wrap_version: ctx.meta.wrapVersion,
    kdf: ctx.meta.kdf,
    integrity: checkIntegrity(ctx),
    items: stored.length,
    unreadable_items: unreadableItems,
    unreadable_versions: unreadableVersions,
    legacy_items: count('SELECT COUNT(*) AS n FROM items WHERE key_wrap IS NULL'),
    pending_rotations: itemsNeedingRotation(db).length,
    plaintext_token_scopes: count('SELECT COUNT(*) AS n FROM tokens WHERE scope_enc IS NULL'),
    resealed: reseal,
    audit: { state: journal.state, total: journal.total, unanchored: journal.unanchored, problems: journal.problems },
    permissions: checkPermissions(ctx.path),
    kdf_heavy:
      ctx.meta.kdf.memoryKiB > DEFAULT_KDF.memoryKiB * 4 ||
      ctx.meta.kdf.iterations > DEFAULT_KDF.iterations * 4 ||
      ctx.meta.kdf.parallelism > 4,
    unlock_limiter: describeUnlockLimiter(dirname(ctx.path)),
  };
}

const named = (count: number, singular: string, plural: string): string =>
  `${count} ${count === 1 ? t(singular) : t(plural)}`;

/**
 * Une ligne de diagnostic et son niveau. Le niveau existe pour que l'écran
 * puisse distinguer un coffre altéré d'un coffre sain : sans lui, `intégrité
 * altéré` s'affichait dans la même couleur grise que `schéma 8`.
 */
export interface DoctorLine {
  text: string;
  level: 'ok' | 'warn' | 'bad';
}

export function doctorLines(report: DoctorReport): DoctorLine[] {
  const integrityBad = report.integrity !== 'ok';
  const lines: DoctorLine[] = [
    { text: t('schéma {schema} · enveloppe v{wrap_version}', { schema: report.schema, wrap_version: report.wrap_version }), level: 'ok' },
    {
      text: `argon2id ${report.kdf.memoryKiB / 1024} ${t('Mio')} · ${report.kdf.iterations} ${t('passes')} · ${named(report.kdf.parallelism, 'fil', 'fils')}`,
      level: report.kdf_heavy ? 'warn' : 'ok',
    },
    {
      text: t('intégrité {integrity}{v}', { integrity: t(report.integrity), v: report.resealed ? t(' (rescellé)') : '' }),
      level: integrityBad ? 'bad' : 'ok',
    },
    {
      text: `items ${report.items}${report.unreadable_items.length ? ` · ${named(report.unreadable_items.length, 'illisible', 'illisibles')}` : t(' · tous lisibles')}`,
      level: report.unreadable_items.length ? 'bad' : 'ok',
    },
    {
      text: report.unreadable_versions.length
        ? `versions ${named(report.unreadable_versions.length, 'illisible', 'illisibles')}`
        : t('versions toutes lisibles'),
      level: report.unreadable_versions.length ? 'bad' : 'ok',
    },
  ];

  if (report.legacy_items || report.pending_rotations || report.plaintext_token_scopes) {
    lines.push({
      text: t('à migrer : {v}, {v2}, {v3} en clair', { v: named(report.legacy_items, 'héritage', 'héritages'), v2: named(report.pending_rotations, 'rotation', 'rotations'), v3: named(report.plaintext_token_scopes, 'périmètre', 'périmètres') }),
      level: 'warn',
    });
  }

  lines.push({
    text: `${t('journal')} ${t(report.audit.state)} · ${named(report.audit.total, 'entrée', 'entrées')}${report.audit.unanchored ? ` · ${named(report.audit.unanchored, 'non ancrée', 'non ancrées')}` : ''}`,
    level: report.audit.state !== 'ok' ? 'bad' : report.audit.unanchored ? 'warn' : 'ok',
  });
  for (const problem of report.audit.problems) lines.push({ text: `  ${problem}`, level: 'bad' });
  if (report.kdf_heavy) {
    lines.push({
      text: t('argon2id : paramètres inhabituellement lourds (hush passwd les remet aux défauts)'),
      level: 'warn',
    });
  }
  lines.push({ text: `${t('tentatives')} ${report.unlock_limiter}`, level: 'ok' });
  lines.push({
    text: report.permissions.unsupported ? t('droits non vérifiés sous Windows') : `${t('droits')} ${report.permissions.status}`,
    level: report.permissions.status === 'danger' ? 'bad' : report.permissions.status === 'warn' ? 'warn' : 'ok',
  });
  for (const entry of report.permissions.entries.filter((e) => e.status !== 'ok')) {
    lines.push({
      text: t('  {path} : {mode} (attendu {expected}){v}', { path: entry.path, mode: entry.mode, expected: entry.expected, v: entry.note ? ` · ${t(entry.note)}` : '' }),
      level: entry.status === 'danger' ? 'bad' : 'warn',
    });
  }

  if (integrityBad) {
    lines.push({
      text: t('Fichier modifié hors de Hush. s accepte cet état si le changement est connu.'),
      level: 'warn',
    });
  }

  return lines;
}
