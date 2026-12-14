// SPDX-License-Identifier: AGPL-3.0-or-later
import { envVar } from './env.ts';
import { chmodSync, existsSync, mkdirSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

/**
 * Dossier de données. `HUSH_HOME` (ou l'ancien `COLDVAULT_HOME`) l'emporte, ce
 * qui permet d'avoir plusieurs coffres de test sans toucher au vrai.
 *
 * Sinon `~/.hush`. Un poste qui n'a encore que l'ancien `~/.coldvault` continue
 * de l'utiliser tel quel : rien n'est déplacé dans son dos (un démon de session
 * peut y tourner, son socket y vit).
 */
export function hushHome(): string {
  const fromEnv = envVar('HOME');
  if (fromEnv && fromEnv.length > 0) return fromEnv;
  const current = join(homedir(), '.hush');
  const legacy = join(homedir(), '.coldvault');
  return !existsSync(current) && existsSync(legacy) ? legacy : current;
}

export function vaultPath(home: string = hushHome()): string {
  return join(home, 'vault.db');
}

export function configPath(home: string = hushHome()): string {
  return join(home, 'config.toml');
}

/**
 * Le dossier ne doit être lisible que par son propriétaire : il contient le
 * coffre chiffré, le socket de session et bientôt la config des contextes.
 */
/**
 * Crée le dossier en 0700. Un dossier qui existe déjà n'est pas touché : HUSH_HOME
 * peut désigner un dossier partagé (~/Documents) dont on ne doit pas changer les
 * droits — le coffre et le socket ont, eux, leurs propres droits (0600).
 */
export function ensureHome(home: string): void {
  if (existsSync(home)) return;
  mkdirSync(home, { recursive: true, mode: 0o700 });
  try {
    chmodSync(home, 0o700);
  } catch {
    /* systèmes sans permissions POSIX */
  }
}
