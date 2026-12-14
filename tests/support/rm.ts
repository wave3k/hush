// SPDX-License-Identifier: AGPL-3.0-or-later
import { rmSync } from 'node:fs';

/**
 * Supprime un dossier de test.
 *
 * Windows refuse de supprimer un fichier encore ouvert (EBUSY), alors que
 * Linux et macOS le permettent : une base SQLite pas encore refermée ou un démon
 * qui s'arrête suffisent. Le nettoyage réessaie, puis, sous Windows seulement,
 * laisse le dossier au système plutôt que de faire échouer un test qui a réussi.
 */
export function removeDir(dir: string): void {
  try {
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (process.platform === 'win32' && (code === 'EBUSY' || code === 'EPERM' || code === 'ENOTEMPTY')) return;
    throw error;
  }
}
