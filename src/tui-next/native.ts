// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * Chargement de la partie native d'OpenTUI.
 *
 * Laissé à lui-même, un binaire compilé l'extrait dans /tmp, un dossier
 * partagé, puis la charge dans le processus où l'on tape le mot de passe
 * maître. Ici elle est copiée dans le dossier privé de Hush, et son empreinte
 * est comparée à la version embarquée à chaque lancement.
 *
 * Ce module doit être appelé AVANT tout import de « @opentui/core ».
 */
import { createHash, randomBytes } from 'node:crypto';
import { chmodSync, lstatSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import embedded from '../../node_modules/@opentui/core-linux-x64/libopentui.so' with { type: 'file' };
import { t } from '../i18n.ts';
import { HushError } from '../errors.ts';
import { ensureHome } from '../paths.ts';

const digest = (data: Uint8Array): string => createHash('sha256').update(data).digest('hex');

const refuse = (path: string): HushError =>
  new HushError(t('{path} n’est pas un dossier à toi seul en écriture : la bibliothèque n’y sera pas chargée', { path }));

/**
 * Le dossier de Hush appartient à l'utilisateur : s'il existe, on ne touche ni à
 * ses droits ni au lien qui y mène. On refuse seulement un dossier où quelqu'un
 * d'autre pourrait remplacer « lib ».
 */
function trustedHome(path: string): void {
  ensureHome(path);
  const info = statSync(path);
  if (!info.isDirectory() || info.uid !== process.getuid!() || (info.mode & 0o022) !== 0) throw refuse(path);
}

/** « lib » est à nous : un vrai dossier, fermé aux autres. Un lien symbolique est refusé. */
function privateDir(path: string): void {
  mkdirSync(path, { recursive: true, mode: 0o700 });
  const info = lstatSync(path);
  if (!info.isDirectory() || info.uid !== process.getuid!()) throw refuse(path);
  chmodSync(path, 0o700);
}

/** Vrai seulement pour un fichier ordinaire, à nous, non modifiable par d'autres, au contenu attendu. */
function intact(path: string, expected: string): boolean {
  try {
    const info = lstatSync(path);
    return info.isFile() && info.uid === process.getuid!() && (info.mode & 0o022) === 0 && digest(readFileSync(path)) === expected;
  } catch {
    return false;
  }
}

/** Installe la bibliothèque sous `home/lib` et renvoie son chemin. */
export function installLibrary(home: string, bytes: Uint8Array): string {
  const expected = digest(bytes);
  const dir = join(home, 'lib');
  trustedHome(home);
  privateDir(dir);

  const target = join(dir, `opentui-${expected.slice(0, 16)}.so`);
  if (!intact(target, expected)) {
    // Écriture à côté puis renommage : jamais de fichier à moitié écrit à l'emplacement chargé.
    const incoming = join(dir, `.${randomBytes(8).toString('hex')}.tmp`);
    try {
      writeFileSync(incoming, bytes, { mode: 0o600, flag: 'wx' });
      renameSync(incoming, target);
    } finally {
      rmSync(incoming, { force: true });
    }
    if (!intact(target, expected)) throw new HushError(t('la bibliothèque d’affichage ne peut pas être vérifiée'));
  }
  return target;
}

export function prepareOpenTui(home: string, env: NodeJS.ProcessEnv = process.env): string {
  // Ces variables changeraient la bibliothèque chargée, ou écriraient les
  // appels natifs (donc le contenu de l'écran) dans un fichier.
  for (const key of Object.keys(env)) if (/^(OTUI_|OPENTUI_)/.test(key)) delete env[key];

  const path = installLibrary(home, new Uint8Array(readFileSync(embedded)));
  env.OPENTUI_LIB_PATH = path;
  return path;
}
