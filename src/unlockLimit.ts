// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * Limitation des tentatives de déverrouillage, persistée par coffre.
 *
 * Pourquoi un fichier et pas une variable : le compteur en mémoire disparaissait
 * au redémarrage du démon, et la CLI hors session (`hush get` avec
 * `HUSH_PASSWORD`) repartait d'un processus neuf à chaque essai. Un attaquant
 * qui relançait la commande n'était donc jamais ralenti.
 *
 * La politique est volontairement simple et lisible :
 *
 *   essais 1 et 2   acceptés immédiatement ;
 *   essai n ≥ 3     refusé tant que le délai n'est pas écoulé, avec le temps
 *                   restant dans le message ; le délai double à chaque échec,
 *                   de 1 s à 64 s ;
 *   essai ≥ 10      verrouillé 15 min, même avec le bon mot de passe.
 *
 * Un refus ne calcule **rien** : Argon2id n'est pas lancé, donc l'attaque ne
 * coûte ni CPU ni mémoire au serveur, et le mot de passe n'est pas vérifié.
 *
 * Ce que ce module ne peut pas faire : un attaquant du même compte Unix peut
 * supprimer le fichier. C'est la limite déjà documentée dans THREAT-MODEL.md —
 * l'outil protège contre un essai automatisé qui respecte le programme, pas
 * contre un processus hostile qui écrit dans le dossier du coffre. Le rempart
 * réel reste le compte dédié (voir contrib/systemd).
 */
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { t } from './i18n.ts';
import { AuthError } from './errors.ts';

/** Premier essai ralenti. */
const FIRST_DELAY_AT = 3;
/** Palier au-delà duquel on ne calcule plus le mot de passe du tout. */
const HARD_LOCK_AT = 10;
/** Durée du verrouillage dur (15 min). */
const HARD_LOCK_MS = 15 * 60 * 1000;

export interface UnlockState {
  /** Échecs consécutifs depuis le dernier succès. */
  failures: number;
  /** Instant (ms) avant lequel aucun essai n'est accepté. */
  lockedUntil: number;
  /** Date du dernier échec, pour l'affichage et le diagnostic. */
  lastFailureAt: number;
}

const EMPTY: UnlockState = { failures: 0, lockedUntil: 0, lastFailureAt: 0 };

/** Le fichier vit à côté du coffre, pas dedans : il ne doit pas être chiffré. */
export function unlockStatePath(home: string): string {
  return join(home, 'unlock-state.json');
}

/**
 * Un fichier absent ou corrompu vaut « aucun échec » : un fichier abîmé ne doit
 * pas verrouiller définitivement un coffre. Une lecture que le système refuse
 * remonte à l'appelant, elle ne dit rien du nombre d'échecs.
 */
function loadUnlockState(home: string): UnlockState {
  let text: string;
  try {
    // Pas d'existsSync avant : il répond « absent » aussi quand l'accès est refusé.
    text = whenFree(() => readFileSync(unlockStatePath(home), 'utf8'));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { ...EMPTY };
    throw error;
  }
  try {
    const raw = JSON.parse(text) as Partial<UnlockState>;
    const failures = Number(raw.failures);
    const lockedUntil = Number(raw.lockedUntil);
    const lastFailureAt = Number(raw.lastFailureAt);
    return {
      failures: Number.isFinite(failures) && failures > 0 ? Math.floor(failures) : 0,
      lockedUntil: Number.isFinite(lockedUntil) && lockedUntil > 0 ? lockedUntil : 0,
      lastFailureAt: Number.isFinite(lastFailureAt) && lastFailureAt > 0 ? lastFailureAt : 0,
    };
  } catch {
    return { ...EMPTY };
  }
}

/** Lecture tolérante, pour l'affichage : un fichier illisible vaut « aucun échec ». */
export function readUnlockState(home: string): UnlockState {
  try {
    return loadUnlockState(home);
  } catch {
    return { ...EMPTY };
  }
}

/**
 * Lecture qui décide d'un essai. Sous Windows, un fichier encore refusé après
 * les nouveaux essais est tenu par un autre programme : l'essai est refusé. Le
 * compter comme « aucun échec » levait le verrouillage et effaçait le compteur.
 */
function readUnlockStateStrict(home: string): UnlockState {
  try {
    return loadUnlockState(home);
  } catch (error) {
    if (!isBusy(error)) return { ...EMPTY };
    throw new AuthError(
      t('compteur d’essais illisible, un autre programme bloque peut-être ce fichier — réessaie dans un instant : {path}', {
        path: unlockStatePath(home),
      }),
    );
  }
}

/** Les refus que Windows renvoie pour un fichier tenu par un autre programme. */
const isBusy = (error: unknown): boolean =>
  process.platform === 'win32' && ['EPERM', 'EACCES', 'EBUSY'].includes((error as NodeJS.ErrnoException).code ?? '');

/**
 * Windows refuse un instant (EPERM, EACCES, EBUSY) le fichier qu'un antivirus ou
 * l'indexation vient d'ouvrir. Sans nouvel essai, le déverrouillage échouait
 * aussitôt. Un quart de seconde au plus.
 */
export function whenFree<T>(run: () => T): T {
  for (let left = 10; ; left -= 1) {
    try {
      return run();
    } catch (error) {
      if (left === 0 || !isBusy(error)) throw error;
      Bun.sleepSync(25);
    }
  }
}

/** Écriture atomique : un lecteur concurrent voit l'ancien ou le nouveau, jamais un fichier tronqué. */
function writeUnlockState(home: string, state: UnlockState): void {
  const path = unlockStatePath(home);
  const dir = dirname(path);
  if (!existsSync(dir)) mkdirSync(dir, { recursive: true, mode: 0o700 });
  const tmp = `${path}.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify(state), { mode: 0o600 });
  whenFree(() => renameSync(tmp, path));
  try {
    chmodSync(path, 0o600);
  } catch {
    /* systèmes sans permissions POSIX */
  }
}

/** Délai imposé avant l'essai numéro `failures + 1`. */
export function delayFor(failures: number): number {
  if (failures < FIRST_DELAY_AT) return 0;
  if (failures >= HARD_LOCK_AT) return HARD_LOCK_MS;
  return 1000 * 2 ** (failures - FIRST_DELAY_AT);
}

/** Un détenteur disparu ne bloque pas les suivants au-delà. */
const STALE_MS = 60_000;
const WAIT_MS = 50;

export const alive = (pid: number): boolean => {
  if (!Number.isInteger(pid) || pid <= 0) return true;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== 'ESRCH';
  }
};

/**
 * Un essai à la fois par coffre, tous processus confondus, du contrôle du délai
 * jusqu'à l'enregistrement du résultat : sinon des essais lancés ensemble
 * passent tous le contrôle avant qu'aucun échec ne soit écrit. Les bons mots de
 * passe attendent leur tour, ils ne sont pas refusés. Renvoie la libération.
 */
export async function takeUnlockTurn(home: string): Promise<() => void> {
  const lock = `${unlockStatePath(home)}.lock`;
  if (!existsSync(home)) mkdirSync(home, { recursive: true, mode: 0o700 });
  const deadline = Date.now() + 2 * STALE_MS;

  for (;;) {
    try {
      writeFileSync(lock, String(process.pid), { flag: 'wx', mode: 0o600 });
      return () => {
        try {
          unlinkSync(lock);
        } catch {
          /* déjà retiré */
        }
      };
    } catch (error) {
      // Dossier en lecture seule : le compteur ne s'écrira pas non plus, et
      // refuser d'ouvrir le coffre n'aiderait personne.
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') return () => {};
    }

    try {
      if (Date.now() - statSync(lock).mtimeMs > STALE_MS || !alive(Number(readFileSync(lock, 'utf8')))) {
        unlinkSync(lock);
        continue;
      }
    } catch {
      // Libéré entre-temps, ou illisible : on attend comme pour un verrou tenu,
      // sans quoi un fichier illisible ferait tourner la boucle à vide.
    }
    if (Date.now() > deadline) throw new AuthError(t('trop de tentatives — réessaie dans {n} s', { n: STALE_MS / 1000 }));
    await new Promise((resolve) => setTimeout(resolve, WAIT_MS));
  }
}

/**
 * À appeler **avant** de dériver la clé. Lève une `AuthError` (code 2) tant que
 * le délai court, avec le nombre de secondes restantes.
 */
export function assertUnlockAllowed(home: string, now = Date.now()): void {
  const state = readUnlockStateStrict(home);
  if (state.lockedUntil <= now) return;
  const seconds = Math.max(1, Math.ceil((state.lockedUntil - now) / 1000));
  throw new AuthError(
    t('trop de tentatives — réessaie dans {n} s', { n: seconds }),
  );
}

/**
 * Enregistre un échec et renvoie l'état mis à jour. Le verrouillage est calculé
 * à partir de la date de l'échec, pas du prochain essai : le délai court même si
 * personne ne réessaie.
 */
export function registerUnlockFailure(home: string, now = Date.now()): UnlockState {
  const previous = readUnlockStateStrict(home);
  const failures = previous.failures + 1;
  const delay = delayFor(failures);
  const state: UnlockState = {
    failures,
    lockedUntil: delay > 0 ? now + delay : 0,
    lastFailureAt: now,
  };
  writeUnlockState(home, state);
  return state;
}

/**
 * Le mot de passe était bon : le compteur et le verrouillage repartent de zéro.
 *
 * La date du dernier échec est conservée : `doctor` ne peut s'exécuter qu'après
 * un déverrouillage réussi, donc effacer cette date rendrait la ligne
 * « tentatives » toujours vide.
 */
export function clearUnlockFailures(home: string): void {
  const path = unlockStatePath(home);
  if (!existsSync(path)) return;
  const previous = readUnlockState(home);
  writeUnlockState(home, { failures: 0, lockedUntil: 0, lastFailureAt: previous.lastFailureAt });
}

/** Pour `hush doctor` et la TUI : lisible sans rien modifier. */
export function describeUnlockLimiter(home: string, now = Date.now()): string {
  const state = readUnlockState(home);
  if (state.lockedUntil > now) {
    const seconds = Math.max(1, Math.ceil((state.lockedUntil - now) / 1000));
    return t('{n} {failures} — verrouillé {s} s', { n: state.failures, failures: state.failures === 1 ? t('tentative') : t('tentatives'), s: seconds });
  }
  if (state.failures > 0) {
    return t('{n} {failures} — prochain essai ralenti', { n: state.failures, failures: state.failures === 1 ? t('tentative') : t('tentatives') });
  }
  if (state.lastFailureAt > 0) {
    const minutes = Math.max(0, Math.round((now - state.lastFailureAt) / 60_000));
    return t('aucun échec en cours · dernier il y a {m} min', { m: minutes });
  }
  return t('aucun échec enregistré');
}
