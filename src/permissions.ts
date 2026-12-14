// SPDX-License-Identifier: AGPL-3.0-or-later
import { existsSync, lstatSync, statSync, chmodSync } from 'node:fs';
import { dirname, join } from 'node:path';

/** Droits d'un fichier du coffre, comparés à ce qu'ils devraient être. */
export interface PermissionEntry {
  path: string;
  mode: string;
  expected: string;
  status: 'ok' | 'warn' | 'danger';
  note?: string;
}

export interface PermissionReport {
  status: 'ok' | 'warn' | 'danger';
  entries: PermissionEntry[];
  /** Windows n'a pas de bits 0600/0700 : rien n'a pu être comparé. */
  unsupported?: boolean;
}

const octal = (mode: number) => (mode & 0o777).toString(8).padStart(3, '0');

/**
 * Le dossier en 0700, le coffre, ses fichiers WAL et le socket en 0600.
 * « danger » : écriture possible par le groupe ou les autres ; « warn » :
 * lecture possible, ou lien symbolique.
 */
export function checkPermissions(vaultFile: string): PermissionReport {
  if (process.platform === 'win32') return { status: 'ok', entries: [], unsupported: true };
  const home = dirname(vaultFile);
  const targets: Array<[string, number]> = [
    [home, 0o700],
    [vaultFile, 0o600],
    [`${vaultFile}-wal`, 0o600],
    [`${vaultFile}-shm`, 0o600],
    [join(home, 'session.sock'), 0o600],
  ];
  const entries: PermissionEntry[] = [];

  for (const [path, expected] of targets) {
    if (!existsSync(path)) continue;
    const link = lstatSync(path).isSymbolicLink();
    const mode = statSync(path).mode & 0o777;
    const status: PermissionEntry['status'] =
      mode & 0o022 ? 'danger' : mode & 0o044 || link ? 'warn' : 'ok';
    entries.push({
      path,
      mode: octal(mode),
      expected: octal(expected),
      status,
      ...(link ? { note: 'lien symbolique' } : {}),
    });
  }

  const status = entries.some((e) => e.status === 'danger') ? 'danger' : entries.some((e) => e.status === 'warn') ? 'warn' : 'ok';
  return { status, entries };
}

/** Repose les droits attendus. Seulement à la demande (doctor --fix-permissions). */
export function fixPermissions(report: PermissionReport): number {
  let fixed = 0;
  for (const entry of report.entries) {
    if (entry.status === 'ok' || entry.note) continue;
    chmodSync(entry.path, Number.parseInt(entry.expected, 8));
    fixed += 1;
  }
  return fixed;
}
