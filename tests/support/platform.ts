// SPDX-License-Identifier: AGPL-3.0-or-later
import { expect } from 'bun:test';
import { statSync } from 'node:fs';

export const WINDOWS = process.platform === 'win32';

/**
 * Vérifie les bits de droits POSIX d'un fichier. Windows n'en a pas : il garde
 * des listes d'accès (ACL), et `stat` renvoie 0666 quoi qu'on demande. Le test
 * est alors sans objet, et le journal de la CI le dit en ne l'exécutant pas.
 */
export function expectMode(path: string, mode: number): void {
  if (WINDOWS) return;
  expect(statSync(path).mode & 0o777).toBe(mode);
}
