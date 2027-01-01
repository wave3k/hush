// SPDX-License-Identifier: AGPL-3.0-or-later
import { t } from './i18n.ts';
import { createHash, createHmac, timingSafeEqual } from 'node:crypto';
import type { Database } from 'bun:sqlite';
import { hkdf } from './crypto.ts';
import { getMetaText, setMeta, type VaultMeta } from './db.ts';
import { HushError } from './errors.ts';

/**
 * Sceau d'intégrité.
 *
 * Un HMAC, sous une clé dérivée de la VMK, sur l'état des items et de leur
 * historique : identifiants, dates, corbeille, empreinte de chaque chiffré et de
 * chaque clé emballée. Il est recalculé à chaque écriture faite par Hush et
 * vérifié avant chaque opération qui détient la VMK.
 *
 * Ce qu'il détecte : un item supprimé, ajouté, remis en corbeille ou sorti de la
 * corbeille, une valeur ou une version remplacée par une plus ancienne, des
 * lignes permutées — tout ce qui modifie le fichier hors de Hush.
 * Ce qu'il ne peut pas détecter : le remplacement du fichier entier par une copie
 * plus ancienne, cohérente avec son propre sceau.
 *
 * Hors sceau, volontairement : les jetons, leurs clés et les appareils appairés,
 * que l'agent ou l'appairage modifient sans VMK.
 */

export class IntegrityError extends HushError {
  constructor(message: string) {
    super(message, 1);
    this.name = 'IntegrityError';
  }
}

interface IntegrityCtx {
  db: Database;
  vmk: Uint8Array;
  meta: Pick<VaultMeta, 'vaultId' | 'wrapVersion'>;
}

const MAC_KEY = 'integrity.mac';

const sha = (data: Uint8Array | null): string =>
  data ? createHash('sha256').update(data).digest('hex') : '-';

/**
 * Version 2 du sceau : il couvre aussi la clé d'audit emballée. Sans elle, effacer
 * la clé, l'ancre et la table du journal faisait recréer un journal vierge,
 * « intègre », au déverrouillage suivant. Les sceaux v1 passent en v2 au
 * déverrouillage, s'ils sont intacts.
 */
const VERSION_KEY = 'integrity.v';
/**
 * v4 : l'étiquette d'un jeton couvre son périmètre chiffré. Sans cela, effacer
 * `scope_enc` et écrire des tags en clair laissait l'étiquette valide et le
 * jeton recevait les clés de tous les secrets ajoutés ensuite sous ces tags.
 */
export const INTEGRITY_VERSION = 6;

/**
 * v5 : les rotations en attente. Après une révocation, les clés de contenu des
 * items que le jeton détenait doivent être renouvelées ; effacer ces lignes
 * hors de Hush laissait l'agent révoqué lire les valeurs écrites ensuite.
 * Des lignes peuvent s'ajouter sans VMK (jeton expiré lors d'une lecture), donc
 * le sceau n'exige pas l'égalité : chaque rotation qu'il a vue doit rester à
 * faire tant que son item existe. Elles disparaissent par `maintainKeys`, qui
 * rescelle dans la foulée.
 */
const ROTATION_KEY = 'integrity.rot';

/**
 * v6 : cinq choses qui se réécrivaient dans le fichier sans que rien ne le voie.
 * - la clé publique d'audit : propositions et demandes partaient vers l'attaquant ;
 * - l'ancre du journal : en remettre une ancienne cachait les entrées effacées ;
 * - le marqueur provisoire : sans lui, « passwd » gardait la clé de l'installateur ;
 * - l'enveloppe de récupération : les 24 mots n'ouvraient plus rien ;
 * - les réponses aux demandes, ci-dessous : un refus redevenait « en attente ». La
 *   table, elle, reste hors du sceau, pour qu'un agent y dépose sans VMK.
 */
const REQUEST_KEY = 'integrity.req';

export const sealVersion = (db: Database): number => Number(getMetaText(db, VERSION_KEY) ?? '1');

function stateDigest(db: Database, version: number): Buffer {
  const hash = createHash('sha256');
  if (version >= 2) {
    hash.update(`hush/integrity/v${version}\n`);
    const auditKey = db.query("SELECT value FROM meta WHERE key = 'audit.key'").get() as { value: Uint8Array } | null;
    hash.update(`A\0${sha(auditKey ? new Uint8Array(auditKey.value) : null)}\n`);
  }
  if (version >= 3) {
    // v3 : l'étiquette de chaque jeton. Un agent ne peut ni la forger
    // ni remettre une ancienne ligne de jeton sans que le sceau le voie.
    const tokens = db.query('SELECT id, auth_tag FROM tokens ORDER BY id').all() as Array<{
      id: string;
      auth_tag: Uint8Array | null;
    }>;
    for (const row of tokens) hash.update(`T\0${row.id}\0${sha(row.auth_tag ? new Uint8Array(row.auth_tag) : null)}\n`);
  }

  if (version >= 5) hash.update(`R\0${getMetaText(db, ROTATION_KEY) ?? ''}\n`);
  if (version >= 6) {
    const blob = (key: string): string => {
      const row = db.query('SELECT value FROM meta WHERE key = ?').get(key) as { value: Uint8Array } | null;
      return sha(row ? new Uint8Array(row.value) : null);
    };
    hash.update(`U\0${blob('audit.pub')}\n`);
    hash.update(`N\0${getMetaText(db, 'audit.anchor.seq') ?? ''}\0${getMetaText(db, 'audit.anchor') ?? ''}\n`);
    hash.update(`P\0${getMetaText(db, 'vault.provisional') ?? ''}\n`);
    hash.update(`C\0${blob('wrap.recovery')}\n`);
    hash.update(`Q\0${getMetaText(db, REQUEST_KEY) ?? ''}\n`);
  }

  const items = db
    .query('SELECT id, created_at, updated_at, deleted_at, payload, key_wrap FROM items ORDER BY id')
    .all() as Array<{
    id: string;
    created_at: number;
    updated_at: number;
    deleted_at: number | null;
    payload: Uint8Array;
    key_wrap: Uint8Array | null;
  }>;
  for (const row of items) {
    hash.update(
      `I\0${row.id}\0${row.created_at}\0${row.updated_at}\0${row.deleted_at ?? '-'}\0${sha(row.payload)}\0${sha(row.key_wrap)}\n`,
    );
  }

  const versions = db
    .query('SELECT item_id, version, created_at, payload, scheme FROM item_versions ORDER BY item_id, version')
    .all() as Array<{ item_id: string; version: number; created_at: number; payload: Uint8Array; scheme: number }>;
  for (const row of versions) {
    hash.update(`V\0${row.item_id}\0${row.version}\0${row.created_at}\0${row.scheme}\0${sha(row.payload)}\n`);
  }

  return hash.digest();
}

function computeMac(ctx: IntegrityCtx, version: number): Buffer {
  const key = hkdf(ctx.vmk, `coldvault/integrity/v1:${ctx.meta.vaultId}`);
  return createHmac('sha256', key).update(stateDigest(ctx.db, version)).digest();
}

export function sealIntegrity(ctx: IntegrityCtx): void {
  sealIntegrityAt(ctx, INTEGRITY_VERSION);
}

/** Scelle dans une version donnée (sert aux tests de mise à niveau). */
export function sealIntegrityAt(ctx: IntegrityCtx, version: number): void {
  setMeta(ctx.db, VERSION_KEY, version);
  if (version >= 5) {
    const rows = ctx.db.query('SELECT item_id FROM pending_rotations ORDER BY item_id').all() as Array<{ item_id: string }>;
    setMeta(ctx.db, ROTATION_KEY, rows.map((row) => row.item_id).join(','));
  }
  if (version >= 6) setMeta(ctx.db, REQUEST_KEY, requestDecisions(ctx.db));
  setMeta(ctx.db, MAC_KEY, computeMac(ctx, version).toString('hex'));
}

/** Demandes déjà closes, dans un ordre stable. Les pending ne sont pas listées : un agent les dépose sans VMK. */
function requestDecisions(db: Database): string {
  const rows = db
    .query(
      "SELECT id, status, COALESCE(decided_at, 0) AS decided_at FROM requests WHERE status != 'pending' ORDER BY id",
    )
    .all() as Array<{ id: string; status: string; decided_at: number }>;
  return rows.map((row) => `${row.id}:${row.status}:${row.decided_at}`).join(',');
}

/**
 * Sceau plus ancien et intact : on le repose dans la version courante, au
 * déverrouillage. `beforeSeal` complète l'état couvert par la nouvelle version
 * (étiquettes des jetons pour la v3) — seulement si l'ancien sceau était intact.
 */
export function upgradeIntegrity(ctx: IntegrityCtx, beforeSeal?: () => void): void {
  if (sealVersion(ctx.db) >= INTEGRITY_VERSION) return;
  if (checkIntegrity(ctx) !== 'ok') return;
  beforeSeal?.();
  sealIntegrity(ctx);
}

export type IntegrityState = 'ok' | 'altéré' | 'absent';

export function checkIntegrity(ctx: IntegrityCtx): IntegrityState {
  const stored = getMetaText(ctx.db, MAC_KEY);
  if (!stored) return 'absent';
  const expected = Buffer.from(stored, 'hex');
  const version = sealVersion(ctx.db);
  const actual = computeMac(ctx, version);
  if (expected.length !== actual.length || !timingSafeEqual(expected, actual)) return 'altéré';
  if (version >= 5 && rotationsDropped(ctx.db)) return 'altéré';
  if (version >= 6 && revivedRequests(ctx.db).size > 0) return 'altéré';
  return 'ok';
}

/**
 * Les demandes scellées comme closes dont la ligne dit autre chose : remises en
 * attente, ou changées de réponse, hors de Hush. Une ligne effacée n'est pas une
 * réouverture : sans ligne, rien ne peut être accordé.
 */
export function revivedRequests(db: Database): Set<string> {
  const revived = new Set<string>();
  const sealed = (getMetaText(db, REQUEST_KEY) ?? '').split(',').filter(Boolean);
  if (sealed.length === 0) return revived;
  const rows = db.query('SELECT id, status FROM requests').all() as Array<{ id: string; status: string }>;
  const now = new Map(rows.map((row) => [row.id, row.status]));
  for (const part of sealed) {
    const [id, status] = part.split(':') as [string, string];
    if (now.has(id) && now.get(id) !== status) revived.add(id);
  }
  return revived;
}

/**
 * Écrit un changement couvert par le sceau, et ne rescelle que si le coffre était
 * intact avant. Sceller sans regarder validerait un fichier modifié hors de Hush.
 */
export function resealing<T>(ctx: IntegrityCtx, write: () => T): T {
  const intact = checkIntegrity(ctx) === 'ok';
  const result = write();
  if (intact) sealIntegrity(ctx);
  return result;
}

/** Une rotation scellée a disparu alors que son item existe encore. */
function rotationsDropped(db: Database): boolean {
  const sealed = (getMetaText(db, ROTATION_KEY) ?? '').split(',').filter(Boolean);
  const pending = new Set(
    (db.query('SELECT item_id FROM pending_rotations').all() as Array<{ item_id: string }>).map((row) => row.item_id),
  );
  const exists = db.query('SELECT 1 FROM items WHERE id = ?');
  return sealed.some((id) => !pending.has(id) && exists.get(id) !== null);
}

/**
 * Écrit dans un coffre déjà altéré sans cautionner l'altération : le sceau
 * d'avant est remis tel quel, donc « doctor » la signale toujours. Il ne peut
 * pas redevenir valide de lui-même, puisque l'état qu'il couvrait a changé.
 */
export function keepingSealBroken<T>(ctx: IntegrityCtx, write: () => T): T {
  const keys = [MAC_KEY, VERSION_KEY, ROTATION_KEY, REQUEST_KEY];
  const before = keys.map((key) => (ctx.db.query('SELECT value FROM meta WHERE key = ?').get(key) as { value: Uint8Array } | null)?.value ?? null);
  const result = write();
  keys.forEach((key, index) => {
    const value = before[index];
    if (value) ctx.db.query('INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)').run(key, value);
    else ctx.db.query('DELETE FROM meta WHERE key = ?').run(key);
  });
  return result;
}

/** Début du sceau actuel, pour le journal : sert à voir ce qu'un re-scellement a remplacé. */
export const sealFingerprint = (db: Database): string => (getMetaText(db, MAC_KEY) ?? 'aucun').slice(0, 16);

/**
 * Refuse de travailler sur un coffre modifié hors de Hush.
 * Un coffre dont l'enveloppe est au format 2 doit avoir un sceau : sa disparition
 * est elle-même une altération (le format de l'enveloppe, lui, est authentifié).
 */
export function verifyIntegrity(ctx: IntegrityCtx): void {
  const state = checkIntegrity(ctx);
  if (state === 'ok') return;
  if (state === 'absent' && ctx.meta.wrapVersion < 2) return;

  throw new IntegrityError(
    state === 'absent'
      ? t('intégrité : le sceau du coffre a disparu — le fichier a été modifié hors de Hush. Lance « hush doctor ».')
      : t('intégrité : le contenu du coffre ne correspond plus à son sceau — il a été modifié hors de Hush. Lance « hush doctor ».'),
  );
}
