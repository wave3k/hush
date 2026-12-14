// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * Variables d'environnement de Hush.
 *
 * Le projet s'appelait ColdVault : les anciennes variables COLDVAULT_* restent
 * lues quand la nouvelle HUSH_* n'est pas définie, pour ne casser aucun script.
 */
export function envVar(name: string, env: NodeJS.ProcessEnv = process.env): string | undefined {
  return env[`HUSH_${name}`] ?? env[`COLDVAULT_${name}`];
}
