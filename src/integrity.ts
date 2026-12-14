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
export const INTEGRITY_VERSION = 5;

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
  setMeta(ctx.db, MAC_KEY, computeMac(ctx, version).toString('hex'));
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
  return version >= 5 && rotationsDropped(ctx.db) ? 'altéré' : 'ok';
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
