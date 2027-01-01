// SPDX-License-Identifier: AGPL-3.0-or-later
import { t } from './i18n.ts';
import { Database } from 'bun:sqlite';
import {
  chmodSync,
  closeSync,
  copyFileSync,
  existsSync,
  fsyncSync,
  lstatSync,
  mkdtempSync,
  openSync,
  readSync,
  renameSync,
  rmSync,
  statSync,
  unlinkSync,
  writeSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { appendAudit, readAudit, type AuditActor, type AuditState } from './audit.ts';
import { inspectVault } from './doctor.ts';
import { getMetaText, listClients, openDb, readMeta, type ClientRow } from './db.ts';
import { HushError } from './errors.ts';
import { checkIntegrity, type IntegrityState } from './integrity.ts';
import { ensureHome } from './paths.ts';
import { describeToken, listTokensFull, type TokenSummary } from './tokens.ts';
import { unlockVault, type VaultContext } from './vault.ts';

/*
 * Sauvegardes
 *
 * Une sauvegarde est une copie du fichier du coffre, déjà chiffré : elle ne
 * contient rien en clair de plus que le coffre lui-même. Elle est faite par
 * « VACUUM INTO », qui donne un instantané cohérent même pendant qu'un agent
 * écrit, puis aussitôt relue avec la VMK : sceau d'intégrité, chaque item et
 * chaque version, journal. Une sauvegarde qui ne se relit pas est un échec.
 *
 * La configuration du poste (contextes, préférences) n'en fait pas partie : elle
 * ne contient aucun secret et se refait avec « hush connect ».
 */

export interface BackupCheck {
  path: string;
  bytes: number;
  vault_id: string;
  /** Dernière entrée du journal de la copie : à peu près la date de la sauvegarde. */
  last_activity: number | null;
  schema: number;
  integrity: IntegrityState;
  items: number;
  unreadable: number;
  audit: AuditState;
  audit_entries: number;
  healthy: boolean;
}

export interface BackupResult extends BackupCheck {
  /** La destination est-elle sur le même disque que le coffre ? */
  same_device: boolean;
}

export interface RestoreResult extends BackupCheck {
  /** Copie du coffre remplacé, gardée par précaution. */
  previous: string;
  /** Le coffre remplacé ne se lisait plus : ses fichiers sont gardés tels quels. */
  previous_unreadable: boolean;
  /** Jetons redevenus actifs : révoqués après la sauvegarde, ils revivent. */
  active_tokens: TokenSummary[];
  /** Appareils appairés dans la sauvegarde : un unpair après elle est annulé. */
  paired_clients: Pick<ClientRow, 'id' | 'label'>[];
}

const stamp = (date = new Date()): string => {
  const pad = (value: number) => String(value).padStart(2, '0');
  return `${date.getFullYear()}${pad(date.getMonth() + 1)}${pad(date.getDate())}-${pad(date.getHours())}${pad(date.getMinutes())}${pad(date.getSeconds())}`;
};

/** Fichiers que SQLite pose à côté d'une base et rejoue à l'ouverture suivante. */
const SIDECARS = ['-wal', '-shm', '-journal'];

/** Nom libre pour la copie de l'ancien coffre : deux restaurations dans la même seconde n'en perdent aucune. */
function freeName(base: string): string {
  const taken = (name: string): boolean =>
    ['', ...SIDECARS].some((suffix) => {
      try {
        lstatSync(name + suffix);
        return true;
      } catch {
        return false;
      }
    });
  let name = base;
  for (let n = 2; taken(name); n += 1) name = `${base}-${n}`;
  return name;
}

const isLink = (path: string): boolean => lstatSync(path, { throwIfNoEntry: false })?.isSymbolicLink() ?? false;

/** Copie par blocs : un gros coffre ne tient pas forcément en mémoire. */
function copyInto(source: string, dest: number): void {
  const from = openSync(source, 'r');
  try {
    const block = Buffer.allocUnsafe(1024 * 1024);
    for (let size = readSync(from, block); size > 0; size = readSync(from, block)) {
      for (let done = 0; done < size; ) done += writeSync(dest, block, done, size - done);
    }
  } finally {
    closeSync(from);
  }
}

export const defaultBackupPath = (home: string): string => join(home, 'backups', `hush-${stamp()}.db`);

/**
 * `VACUUM INTO` suit un lien posé à l'emplacement de la copie, et contrôler avant
 * laisse le temps de l'y poser. SQLite écrit donc dans un dossier à nous seuls,
 * puis la copie est créée à sa place en exclusivité (`wx`) : tout ce qui s'y
 * trouve déjà, lien pendant compris, fait échouer. L'umask resserrée vaut pour
 * l'instantané, et l'appel est synchrone.
 */
export function vacuumPrivate(db: Database, dest: string): void {
  refuseSymlink(dest, t('la destination de la sauvegarde'));
  const taken = (): HushError => new HushError(t('{target} existe déjà — choisis un autre nom', { target: dest }));
  if (existsSync(dest)) throw taken();
  const dir = mkdtempSync(join(tmpdir(), 'hush-copie-'));
  const previous = process.umask(0o077);
  try {
    const copy = join(dir, 'vault.db');
    db.query('VACUUM INTO ?').run(copy);
    // Sous Windows, `wx` suit un lien pendant : on regarde juste avant, puis de
    // nouveau une fois ouvert, pour ne jamais écrire le coffre à travers un lien.
    if (isLink(dest)) throw taken();
    let fd: number;
    try {
      fd = openSync(dest, 'wx', 0o600);
    } catch (error) {
      throw (error as NodeJS.ErrnoException).code === 'EEXIST' ? taken() : error;
    }
    if (isLink(dest)) {
      closeSync(fd);
      throw taken();
    }
    try {
      copyInto(copy, fd);
      fsyncSync(fd);
    } catch (error) {
      rmSync(dest, { force: true });
      throw error;
    } finally {
      closeSync(fd);
    }
  } finally {
    process.umask(previous);
    rmSync(dir, { recursive: true, force: true });
  }
}

/** Instantané cohérent du coffre ouvert, hors transaction (SQLite l'exige). */
function snapshot(db: Database, dest: string): void {
  vacuumPrivate(db, dest);
  try {
    chmodSync(dest, 0o600);
  } catch {
    /* systèmes sans permissions POSIX */
  }
}

/** Relit une copie avec une VMK déjà en main, sans rien y écrire. */
function checkWithVmk(path: string, vmk: Uint8Array, expectedVaultId: string): BackupCheck {
  const db = new Database(path, { readonly: true });
  try {
    const meta = readMeta(db);
    if (meta.vaultId !== expectedVaultId) throw new HushError(t('la copie ne correspond pas à ce coffre'));
    return summarize({ db, meta, vmk, path }, path);
  } finally {
    db.close();
  }
}

function summarize(ctx: VaultContext, path: string): BackupCheck {
  const report = inspectVault(ctx);
  const audit = readAudit(ctx, { limit: 1 });
  const unreadable = report.unreadable_items.length + report.unreadable_versions.length;
  return {
    path,
    bytes: statSync(path).size,
    vault_id: ctx.meta.vaultId,
    last_activity: audit.entries[0]?.ts ?? null,
    schema: ctx.meta.schema,
    integrity: checkIntegrity(ctx),
    items: report.items,
    unreadable,
    audit: audit.state,
    audit_entries: audit.total,
    healthy: report.integrity === 'ok' && unreadable === 0 && audit.state !== 'altéré',
  };
}

/**
 * Sauvegarde le coffre ouvert vers `dest` (qui ne doit pas exister) et la relit.
 * Une copie illisible est supprimée : on ne laisse pas une fausse assurance.
 */
/** un lien symbolique redirigerait la copie vers un autre fichier. */
function refuseSymlink(path: string, what: string): void {
  try {
    if (lstatSync(path).isSymbolicLink()) throw new HushError(t('{what} est un lien symbolique : {path}', { what, path }));
  } catch (error) {
    if (error instanceof HushError) throw error;
    /* absent : rien à refuser */
  }
}

export function createBackup(ctx: VaultContext, dest: string, actor: AuditActor): BackupResult {
  const target = resolve(dest);
  refuseSymlink(target, t('la destination de la sauvegarde'));
  if (existsSync(target)) throw new HushError(t('{target} existe déjà — choisis un autre nom', { target }));
  if (target === resolve(ctx.path)) throw new HushError(t('la sauvegarde ne peut pas remplacer le coffre'));
  ensureHome(dirname(target));

  // Le début est consigné avant la copie (la sauvegarde contient son entrée) ;
  // la réussite, seulement une fois la copie relue.
  appendAudit(ctx.db, { actor, action: 'backup.start', outcome: 'ok', detail: target }, ctx);
  snapshot(ctx.db, target);

  let check: BackupCheck;
  try {
    check = checkWithVmk(target, ctx.vmk, ctx.meta.vaultId);
  } catch (error) {
    rmSync(target, { force: true });
    throw new HushError(t('sauvegarde illisible, supprimée : {v}', { v: error instanceof Error ? error.message : String(error) }));
  }
  if (!check.healthy) {
    rmSync(target, { force: true });
    throw new HushError(t('la copie ne passe pas la vérification (intégrité ou lisibilité) — lance « hush doctor »'));
  }

  appendAudit(ctx.db, { actor, action: 'backup', outcome: 'ok', detail: t('{target} · vérifiée', { target }) }, ctx);
  return { ...check, same_device: statSync(target).dev === statSync(ctx.path).dev };
}

/**
 * Vérifie une sauvegarde avec son mot de passe (celui en vigueur au moment de la
 * sauvegarde). Travaille sur une copie temporaire : le fichier n'est pas touché.
 */
export async function verifyBackup(path: string, password: string, limiterHome?: string): Promise<BackupCheck> {
  const source = resolve(path);
  if (!existsSync(source)) throw new HushError(t('aucun fichier {source}', { source }));

  const dir = mkdtempSync(join(tmpdir(), 'hush-verify-'));
  try {
    const copy = join(dir, 'vault.db');
    copyFileSync(source, copy);
    const db = openDb(copy);
    try {
      if (!getMetaText(db, 'vault.id')) throw new HushError(t("{source} n'est pas un coffre Hush", { source }));
      // Sans coffre ici, rien à protéger : on ne crée pas son dossier pour compter.
      const counted = limiterHome !== undefined && existsSync(limiterHome) ? limiterHome : undefined;
      const ctx = await unlockVault(db, copy, password, undefined, counted);
      try {
        return { ...summarize(ctx, copy), path: source, bytes: statSync(source).size };
      } finally {
        ctx.vmk.fill(0);
      }
    } finally {
      db.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/** SQLite ne reconnaît plus le fichier. Un disque plein ou un verrou n'en font pas partie. */
function isDamaged(error: unknown): boolean {
  const code = String((error as { code?: unknown } | null)?.code ?? '');
  return code === 'SQLITE_NOTADB' || code.startsWith('SQLITE_CORRUPT');
}

/**
 * Ouvre la copie entrante là où elle sera installée : le délai posé après des mots
 * de passe faux est celui du vrai dossier, la mise à niveau et l'entrée de journal
 * sont écrites, et rien de tout cela ne peut plus échouer après le remplacement.
 */
async function prepareIncoming(
  incoming: string,
  password: string,
  source: string,
): Promise<{ tokens: TokenSummary[]; clients: Pick<ClientRow, 'id' | 'label'>[] }> {
  const db = openDb(incoming);
  try {
    const ctx = await unlockVault(db, incoming, password);
    try {
      appendAudit(db, { actor: { kind: 'local' }, action: 'restore-backup', outcome: 'ok', detail: source }, ctx);
      const tokens = listTokensFull(ctx)
        .map(describeToken)
        .filter((token) => token.status === 'actif');
      const clients = listClients(db).map((client) => ({ id: client.id, label: client.label }));
      // Le fichier va être renommé seul : tout doit être dedans, rien dans un -wal.
      const mode = db.query<{ journal_mode: string }, []>('PRAGMA journal_mode = DELETE').get()?.journal_mode;
      if (mode !== 'delete') throw new HushError(t('la copie à installer est restée ouverte — restauration annulée'));
      return { tokens, clients };
    } finally {
      ctx.vmk.fill(0);
    }
  } finally {
    db.close();
  }
}

/**
 * Remplace le coffre par une sauvegarde vérifiée. Le coffre actuel est d'abord
 * copié à côté (« vault.db.avant-restauration-… »), ou renommé tel quel s'il est
 * abîmé. La restauration est consignée dans le journal du coffre restauré. Le
 * démon doit être arrêté.
 */
export async function restoreBackup(vaultFile: string, backup: string, password: string): Promise<RestoreResult> {
  const target = resolve(vaultFile);
  const source = resolve(backup);
  refuseSymlink(source, t('la sauvegarde à restaurer'));
  refuseSymlink(target, t('le fichier du coffre'));
  if (!existsSync(source)) throw new HushError(t('aucun fichier {source}', { source }));
  // Machine neuve : le dossier du coffre n'existe pas encore.
  ensureHome(dirname(target));

  // On copie d'abord, puis on vérifie et on installe cette copie-là : le fichier
  // restauré est exactement celui qui a été vérifié, même si la sauvegarde
  // change entre-temps.
  const incoming = `${target}.restauration`;
  refuseSymlink(incoming, t('le fichier temporaire de restauration'));
  const discard = (): void => {
    for (const suffix of ['', ...SIDECARS]) rmSync(incoming + suffix, { force: true });
  };
  // Un reste d'une restauration interrompue s'appliquerait à la nouvelle copie.
  discard();

  let check: BackupCheck;
  let incomingState: { tokens: TokenSummary[]; clients: Pick<ClientRow, 'id' | 'label'>[] } = {
    tokens: [],
    clients: [],
  };
  let previous = '';
  let unreadable = false;
  try {
    copyFileSync(source, incoming);
    try {
      chmodSync(incoming, 0o600);
    } catch {
      /* systèmes sans permissions POSIX */
    }
    check = { ...(await verifyBackup(incoming, password, dirname(target))), path: source };
    if (!check.healthy) throw new HushError(t('la sauvegarde ne passe pas la vérification — restauration annulée'));
    incomingState = await prepareIncoming(incoming, password, source);

    if (existsSync(target)) {
      previous = freeName(`${target}.avant-restauration-${stamp()}`);
      try {
        const current = openDb(target, { allowNewer: true });
        try {
          snapshot(current, previous);
        } finally {
          current.close();
        }
      } catch (error) {
        // Un coffre abîmé est justement ce qu'on vient remplacer.
        if (!isDamaged(error)) throw error;
        rmSync(previous, { force: true });
        unreadable = true;
      }
    }

    // Remplacement : on écarte d'abord l'ancien fichier sous un autre nom, puis
    // son WAL et son journal (rejoués sur le nouveau fichier, ils le
    // corrompraient),
    // puis on installe le nouveau. Chaque étape est atomique, et un arrêt au
    // milieu laisse l'ancien coffre intact sous `<coffre>.remplace-<pid>` (à
    // renommer à la main) plutôt qu'amputé de son WAL. Illisible, l'ancien va
    // directement sous son nom définitif, ces fichiers compris.
    const aside = unreadable ? previous : `${target}.remplace-${process.pid}`;
    const moved: string[] = [];
    if (existsSync(target)) renameSync(target, aside);
    try {
      for (const suffix of SIDECARS) {
        if (!existsSync(target + suffix)) continue;
        if (unreadable) {
          renameSync(target + suffix, aside + suffix);
          moved.push(suffix);
        } else unlinkSync(target + suffix);
      }
      renameSync(incoming, target);
    } catch (error) {
      // Rien n'est perdu : l'ancien coffre est intact sous `aside`.
      if (!existsSync(target) && existsSync(aside)) renameSync(aside, target);
      for (const suffix of moved) renameSync(aside + suffix, target + suffix);
      throw error;
    }
    if (!unreadable && existsSync(aside)) rmSync(aside, { force: true });
  } catch (error) {
    discard();
    throw error;
  }
  // Le SQLite de macOS laisse le -shm de la copie entrante après fermeture.
  discard();
  try {
    chmodSync(target, 0o600);
  } catch {
    /* systèmes sans permissions POSIX */
  }

  return {
    ...check,
    previous,
    previous_unreadable: unreadable,
    active_tokens: incomingState.tokens,
    paired_clients: incomingState.clients,
  };
}
