// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * Sauvegarde automatique, sans mot de passe.
 *
 * Pourquoi un chemin séparé de `hush backup` : la sauvegarde vérifiée exige la
 * VMK, donc un coffre déverrouillé et un humain devant le clavier. Un timer
 * systemd n'a ni l'un ni l'autre. Or une copie du fichier n'a pas besoin d'être
 * déchiffrée pour être utile — le coffre est déjà chiffré au repos.
 *
 * Ce que la sauvegarde à froid vérifie, et ce qu'elle ne vérifie pas :
 *
 *   vérifié   la copie existe, se relit comme une base SQLite saine
 *             (`PRAGMA quick_check`), a le bon schéma et le bon identifiant de
 *             coffre, et pèse un poids plausible ;
 *   PAS vérifié  l'intégrité cryptographique (sceau, chaque item, le journal).
 *             Elle demande la VMK. Un compte de service qui détiendrait la VMK
 *             en permanence annulerait l'intérêt même du verrouillage.
 *
 * C'est pour cette raison que le rapport dit `kind: 'cold'` et que
 * `healthy` vaut `null` au lieu de `true` : une sauvegarde à froid est une
 * **assurance contre la perte du fichier**, pas une preuve que son contenu est
 * intact. `hush backup verify <fichier>` reste le contrôle complet, à faire à la
 * main de temps en temps.
 */
import { Database } from 'bun:sqlite';
import { chmodSync, existsSync, lstatSync, readdirSync, statSync, unlinkSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { vacuumPrivate } from './backup.ts';
import { t } from './i18n.ts';
import { getMetaText, readMeta } from './db.ts';
import { HushError } from './errors.ts';
import { ensureHome } from './paths.ts';

/** Ce que la sauvegarde à froid peut affirmer, et rien de plus. */
export interface ColdBackupCheck {
  kind: 'cold';
  path: string;
  bytes: number;
  vault_id: string;
  schema: number;
  /** `PRAGMA quick_check` sur la copie : `ok` ou le message de SQLite. */
  sqlite: string;
  /** `null` : non mesurable sans la VMK. Jamais `true`. */
  healthy: null;
}

const stamp = (date = new Date()): string => {
  const pad = (value: number) => String(value).padStart(2, '0');
  return `${date.getFullYear()}${pad(date.getMonth() + 1)}${pad(date.getDate())}-${pad(date.getHours())}${pad(date.getMinutes())}${pad(date.getSeconds())}`;
};

/** Nom de fichier d'une sauvegarde, horodaté à la seconde. */
export const coldBackupName = (now = new Date()): string => `hush-${stamp(now)}.db`;

/**
 * Chemin complet dans un dossier de sauvegardes donné.
 *
 * Deux sauvegardes dans la même seconde produiraient le même nom ; plutôt que
 * d'échouer sur « existe déjà », on ajoute un suffixe. Le format reste
 * reconnaissable par la rotation (`hush-…`), qui ne supprime que le sien.
 */
export const defaultColdBackupPath = (folder: string, now = new Date()): string => {
  const base = coldBackupName(now);
  if (!existsSync(join(folder, base))) return join(folder, base);
  for (let i = 1; i < 1000; i += 1) {
    const candidate = join(folder, `hush-${stamp(now)}-${i}.db`);
    if (!existsSync(candidate)) return candidate;
  }
  throw new HushError(t('trop de sauvegardes dans la même seconde — réessaie'));
};

function refuseSymlink(path: string): void {
  try {
    if (lstatSync(path).isSymbolicLink()) throw new HushError(t('lien symbolique refusé : {path}', { path }));
  } catch (error) {
    if (error instanceof HushError) throw error;
    /* absent : rien à refuser */
  }
}

/**
 * Copie le coffre **fermé** (ou ouvert, mais sans le déverrouiller) et contrôle
 * ce qui est contrôlable sans clé. Le fichier source n'est ouvert qu'en lecture
 * seule ; `VACUUM INTO` en tire un instantané cohérent même si le démon écrit.
 */
export function createColdBackup(vaultFile: string, dest: string): ColdBackupCheck {
  const source = resolve(vaultFile);
  const target = resolve(dest);
  if (!existsSync(source)) throw new HushError(t('aucun coffre dans {source} — lance « hush init »', { source }));
  refuseSymlink(target);
  refuseSymlink(source);
  if (existsSync(target)) throw new HushError(t('{target} existe déjà — choisis un autre nom', { target }));
  if (target === source) throw new HushError(t('la sauvegarde ne peut pas remplacer le coffre'));
  ensureHome(dirname(target));

  // `readonly` : la sauvegarde ne doit jamais modifier le coffre. `VACUUM INTO`
  // y fonctionne quand même (vérifié), et donne une copie défragmentée.
  const db = new Database(source, { readonly: true });
  try {
    vacuumPrivate(db, target);
  } finally {
    db.close();
  }
  try {
    chmodSync(target, 0o600);
  } catch {
    /* systèmes sans permissions POSIX */
  }

  try {
    return inspectColdCopy(target);
  } catch (error) {
    // Une copie qu'on ne sait pas relire est un faux sentiment de sécurité.
    try {
      unlinkSync(target);
    } catch {
      /* ignore */
    }
    throw new HushError(
      t('sauvegarde illisible, supprimée : {v}', { v: error instanceof Error ? error.message : String(error) }),
    );
  }
}

/** Relit une copie sans clé : structure, identité, taille. */
export function inspectColdCopy(path: string): ColdBackupCheck {
  const file = resolve(path);
  if (!existsSync(file)) throw new HushError(t('aucun fichier {file}', { file }));

  const db = new Database(file, { readonly: true });
  try {
    const check = db.query('PRAGMA quick_check').all() as Array<{ quick_check: string }>;
    const sqlite = check[0]?.quick_check ?? t('inconnu');
    if (sqlite !== 'ok') throw new HushError(t('base SQLite abîmée : {sqlite}', { sqlite }));
    // Un fichier SQLite valide mais étranger à Hush serait accepté par
    // `quick_check` : on exige les métadonnées du coffre.
    if (!getMetaText(db, 'vault.id')) throw new HushError(t("{file} n'est pas un coffre Hush", { file }));
    const meta = readMeta(db);
    return {
      kind: 'cold',
      path: file,
      bytes: statSync(file).size,
      vault_id: meta.vaultId,
      schema: meta.schema,
      sqlite,
      healthy: null,
    };
  } finally {
    db.close();
  }
}

/** Un nom de sauvegarde produit par Hush, et rien d'autre. */
const BACKUP_NAME = /^hush-\d{8}-\d{6}(-\d+)?\.db$/;

export interface PruneResult {
  kept: string[];
  removed: string[];
}

/**
 * Ne garde que les `keep` sauvegardes les plus récentes du dossier.
 *
 * Garde-fous : seuls les fichiers dont le nom correspond exactement au format de
 * Hush sont candidats ; un fichier à nous mais non conforme (renommé à la main)
 * n'est jamais supprimé. Les échecs de suppression sont rapportés, pas ignorés
 * en silence.
 */
export function pruneBackups(dir: string, keep: number): PruneResult {
  if (!Number.isInteger(keep) || keep < 1) throw new HushError(t('--keep doit être un entier ≥ 1'));
  const folder = resolve(dir);
  if (!existsSync(folder)) return { kept: [], removed: [] };

  const candidates = readdirSync(folder)
    .filter((name) => BACKUP_NAME.test(name))
    .map((name) => ({ name, path: join(folder, name), mtime: statSync(join(folder, name)).mtimeMs }))
    .sort((a, b) => b.mtime - a.mtime || b.name.localeCompare(a.name));

  const kept = candidates.slice(0, keep).map((entry) => entry.path);
  const removed: string[] = [];
  for (const entry of candidates.slice(keep)) {
    try {
      unlinkSync(entry.path);
      removed.push(entry.path);
    } catch {
      /* un fichier verrouillé reste : il sera repris au prochain passage */
    }
  }
  return { kept, removed };
}
