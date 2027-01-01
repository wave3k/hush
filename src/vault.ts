// SPDX-License-Identifier: AGPL-3.0-or-later
import { t } from './i18n.ts';
import type { Database } from 'bun:sqlite';
import {
  AAD,
  DEFAULT_KDF,
  deriveKekChecked,
  openWithPassword,
  fromUtf8,
  hkdf,
  open,
  randomBytesN,
  seal,
  utf8,
  uuid,
} from './crypto.ts';
import {
  atomic,
  createSchema,
  deleteItem,
  getMetaText,
  getStoredItem,
  getStoredVersion,
  insertItem,
  insertVersion,
  listStoredItems,
  listStoredVersions,
  nextVersion,
  readMeta,
  SCHEMA_VERSION,
  setDeleted,
  setMeta,
  updateItem,
  type StoredItem,
  type StoredVersion,
  type VaultMeta,
} from './db.ts';
import { entropyToMnemonic } from './mnemonic.ts';
import { timingSafeEqual } from 'node:crypto';
import { resealing, sealIntegrity, sealVersion as integrityVersion, upgradeIntegrity, verifyIntegrity } from './integrity.ts';
import { appendAudit, auditQuietly, ensureAuditKey, readAudit, restoreAuditPublicKey, type AuditActor } from './audit.ts';
import type { KdfParams } from './crypto.ts';
import { AuthError, HushError } from './errors.ts';
import { checkLength, cleanItemName, cleanName, cleanTags, LIMITS, nameKey } from './limits.ts';
import { assertUnlockAllowed, clearUnlockFailures, registerUnlockFailure, takeUnlockTurn } from './unlockLimit.ts';
import { dirname } from 'node:path';

export const ITEM_TYPES = [
  'password',
  'api_token',
  'note',
  'link',
  'totp',
  'crypto_seed',
  'recovery_code',
  'ssh_key',
  'env',
] as const;

export type ItemType = (typeof ITEM_TYPES)[number];

export interface ItemPayload {
  name: string;
  type: ItemType;
  username?: string;
  url?: string;
  value: string;
  tags: string[];
  notes?: string;
}

export interface DecryptedItem {
  id: string;
  createdAt: number;
  updatedAt: number;
  deletedAt: number | null;
  payload: ItemPayload;
}

export interface VaultContext {
  db: Database;
  meta: VaultMeta;
  vmk: Uint8Array;
  path: string;
}

/*
 * Clés d'un item (schéma 5)
 *
 *   VMK ──HKDF──▶ KEK d'emballage ──▶ clé de contenu (aléatoire, emballée, stockée)
 *                                         └──▶ chiffré courant de l'item
 *   VMK ──HKDF──▶ clé d'historique (par item) ──▶ versions
 *
 * Les jetons d'agent reçoivent la clé de contenu, jamais la clé d'historique.
 * Quand un jeton perd l'accès, la clé de contenu est renouvelée : ce qu'il a pu
 * garder en mémoire ne déchiffre aucune valeur future (voir tokens.ts).
 */

type KeyCtx = Pick<VaultContext, 'vmk' | 'meta'>;

/** Clé héritée des coffres de schéma ≤ 4 : dérivée de la VMK, donc impossible à révoquer. */
export function legacyItemKey(ctx: KeyCtx, itemId: string): Uint8Array {
  return hkdf(ctx.vmk, `coldvault/item/v1:${ctx.meta.vaultId}:${itemId}`);
}

const wrapKek = (ctx: KeyCtx): Uint8Array =>
  hkdf(ctx.vmk, `coldvault/item-key-wrap/v2:${ctx.meta.vaultId}`);

export function historyKey(ctx: KeyCtx, itemId: string): Uint8Array {
  return hkdf(ctx.vmk, `coldvault/history/v2:${ctx.meta.vaultId}:${itemId}`);
}

/** Clé de contenu courante d'un item stocké. */
export function contentKey(ctx: KeyCtx, stored: Pick<StoredItem, 'id' | 'keyWrap'>): Uint8Array {
  if (!stored.keyWrap) return legacyItemKey(ctx, stored.id);
  try {
    return open(wrapKek(ctx), stored.keyWrap, AAD.itemKeyWrap(stored.id));
  } catch {
    throw new HushError(t("clé de l'item {id} illisible (données corrompues ?)", { id: stored.id }));
  }
}

export function contentKeyById(ctx: VaultContext, itemId: string): Uint8Array {
  const stored = getStoredItem(ctx.db, itemId);
  if (!stored) throw new HushError(t('item {id} introuvable', { id: itemId }));
  return contentKey(ctx, stored);
}

export function newContentKey(ctx: KeyCtx, itemId: string): { key: Uint8Array; wrap: Uint8Array } {
  const key = randomBytesN(32);
  return { key, wrap: seal(wrapKek(ctx), key, AAD.itemKeyWrap(itemId)) };
}

/** AAD du chiffré courant : dépend du schéma de la clé. */
export const payloadAad = (itemId: string, keyWrap: Uint8Array | null): Uint8Array =>
  keyWrap ? AAD.itemV2(itemId) : AAD.item(itemId);

export const sealWithKey = (key: Uint8Array, itemId: string, keyWrap: Uint8Array | null, payload: ItemPayload) =>
  seal(key, utf8(JSON.stringify(payload)), payloadAad(itemId, keyWrap));

export function openWithKey(
  key: Uint8Array,
  itemId: string,
  keyWrap: Uint8Array | null,
  blob: Uint8Array,
): ItemPayload {
  let raw: Uint8Array;
  try {
    raw = open(key, blob, payloadAad(itemId, keyWrap));
  } catch {
    throw new HushError(t('item {itemId} illisible (données corrompues ?)', { itemId }));
  }
  return JSON.parse(fromUtf8(raw)) as ItemPayload;
}

export const sealVersion = (ctx: KeyCtx, itemId: string, version: number, payload: ItemPayload) =>
  seal(historyKey(ctx, itemId), utf8(JSON.stringify(payload)), AAD.version(itemId, version));

export function openVersion(ctx: KeyCtx, entry: StoredVersion): ItemPayload {
  let raw: Uint8Array;
  try {
    raw =
      entry.scheme === 1
        ? open(legacyItemKey(ctx, entry.itemId), entry.payload, AAD.item(entry.itemId))
        : open(historyKey(ctx, entry.itemId), entry.payload, AAD.version(entry.itemId, entry.version));
  } catch {
    throw new HushError(t('version {version} de l’item {id} illisible', { version: entry.version, id: entry.itemId }));
  }
  return JSON.parse(fromUtf8(raw)) as ItemPayload;
}

/** KEK de secours : l'entropie BIP-39 fait déjà 256 bits, pas besoin de la rallonger. */
export function recoveryKek(entropy: Uint8Array): Uint8Array {
  return hkdf(entropy, 'coldvault/recovery/v1');
}

/**
 * Données associées de l'enveloppe « mot de passe » de la VMK.
 * Format 2 : les paramètres Argon2id et le sel y sont liés. Modifier l'un d'eux
 * dans le fichier, ou rétrograder le format, fait échouer le déverrouillage
 * au lieu de passer inaperçu.
 */
export function masterAad(version: number, kdf: KdfParams, salt: Uint8Array): Uint8Array {
  if (version === 1) return AAD.vmk;
  if (version !== 2) throw new HushError(t("format d'enveloppe inconnu : {version}", { version }));
  const params = `${kdf.memoryKiB}:${kdf.iterations}:${kdf.parallelism}:${Buffer.from(salt).toString('hex')}`;
  return Buffer.from(`coldvault/vmk/v2:${params}:integrity`);
}

export interface InitResult {
  path: string;
  vaultId: string;
  recoveryWords: string[];
  kdf: typeof DEFAULT_KDF;
}

/**
 * Coffre créé avec un mot de passe provisoire (installation par un agent) : tant
 * que son propriétaire n'a pas choisi le sien, aucune écriture n'est acceptée.
 * Ce n'est pas une frontière de sécurité (le fichier peut être modifié), seulement
 * un garde-fou pour que le mot de passe simple ne protège jamais de vrais secrets.
 */
const PROVISIONAL_KEY = 'vault.provisional';

export const isProvisional = (db: Database): boolean => getMetaText(db, PROVISIONAL_KEY) === '1';

/**
 * Avant la v6, le sceau ne couvrait pas ce marqueur : s'il manque, rien ne dit s'il
 * a été effacé. Un coffre provisoire n'a jamais de secret, et sa reprise laisse un
 * `vault.key_id` : un coffre vide et jamais repris est donc traité comme provisoire.
 * Un jeton, lui, ne se crée que sur un coffre qui a son propriétaire. Un appareil
 * appairé ne prouve rien : l'appairage est permis sur un coffre provisoire.
 * Au pire, un coffre vide redemande un mot de passe et une clé de secours, et ses
 * appareils sont à appairer de nouveau.
 */
function restoreProvisional(db: Database): void {
  if (integrityVersion(db) >= 6 || isProvisional(db) || vaultKeyId(db) !== '') return;
  if (db.query('SELECT 1 FROM items UNION ALL SELECT 1 FROM item_versions UNION ALL SELECT 1 FROM tokens LIMIT 1').get()) return;
  setMeta(db, PROVISIONAL_KEY, '1');
}

export function assertNotProvisional(db: Database): void {
  if (isProvisional(db)) {
    throw new HushError(
      t('coffre provisoire : choisis d’abord ton mot de passe (dans la TUI « hush », ou « hush passwd »)'),
    );
  }
}

export async function initVault(
  db: Database,
  path: string,
  password: string,
  options: { provisional?: boolean } = {},
): Promise<InitResult> {
  createSchema(db);

  if (readMetaOrNull(db)) {
    throw new HushError(t('un coffre existe déjà à cet emplacement'));
  }

  const vaultId = uuid();
  const createdAt = Date.now();
  const kdf = DEFAULT_KDF;
  const kdfSalt = randomBytesN(16);
  const vmk = randomBytesN(32);
  const entropy = randomBytesN(32);
  const recoveryWords = entropyToMnemonic(entropy);

  const kekMaster = await deriveKekChecked(password, kdfSalt, kdf);
  const wrapMaster = seal(kekMaster, vmk, masterAad(2, kdf, kdfSalt));
  const wrapRecovery = seal(recoveryKek(entropy), vmk, AAD.vmk);

  // Tout ou rien : un arrêt en cours de route ne doit pas laisser un coffre à
  // moitié écrit, dont la clé de secours n'aurait jamais été affichée.
  atomic(db, () => {
    setMeta(db, 'schema', SCHEMA_VERSION);
    setMeta(db, 'vault.id', vaultId);
    setMeta(db, 'vault.created_at', createdAt);
    setMeta(db, 'kdf.memory_kib', kdf.memoryKiB);
    setMeta(db, 'kdf.iterations', kdf.iterations);
    setMeta(db, 'kdf.parallelism', kdf.parallelism);
    setMeta(db, 'kdf.salt', kdfSalt);
    setMeta(db, 'wrap.master', wrapMaster);
    setMeta(db, 'wrap.master.v', 2);
    setMeta(db, 'wrap.recovery', wrapRecovery);
    if (options.provisional) setMeta(db, PROVISIONAL_KEY, '1');
    // La clé d'audit avant le sceau : le sceau la couvre.
    ensureAuditKey({ db, vmk, meta: { vaultId } });
    sealIntegrity({ db, vmk, meta: { vaultId, wrapVersion: 2 } });
  });
  vmk.fill(0);

  return { path, vaultId, recoveryWords, kdf };
}

function readMetaOrNull(db: Database): VaultMeta | null {
  try {
    return readMeta(db);
  } catch {
    return null;
  }
}

const sameKey = (a: Uint8Array, b: Uint8Array): boolean => a.length === b.length && timingSafeEqual(a, b);

/**
 * `actor` : qui présente le mot de passe, pour le journal d'audit. Un échec y
 * est consigné ; le succès, lui, l'est par l'opération qui suit.
 *
 * Chaque échec alimente le limiteur persisté (`unlockLimit.ts`), et un refus
 * dû au délai est prononcé **avant** de dériver la clé : ni Argon2id ni le mot
 * de passe ne sont calculés.
 */
export async function unlockVault(
  db: Database,
  path: string,
  password: string,
  actor: AuditActor = { kind: 'local' },
  /** Dossier dont le limiteur compte l'essai : pas celui d'une copie temporaire. */
  home = dirname(path),
  /** VMK déjà en main : une enveloppe qui en ouvre une autre est un échec, constaté avant toute écriture. */
  held?: Uint8Array,
): Promise<VaultContext> {
  const release = await takeUnlockTurn(home);
  let meta: VaultMeta;
  let opened: Awaited<ReturnType<typeof openWithPassword>>;
  try {
    assertUnlockAllowed(home);
    meta = readMeta(db);
    const aad = masterAad(meta.wrapVersion, meta.kdf, meta.kdfSalt);
    opened = await openWithPassword(password, meta.kdfSalt, meta.kdf, meta.wrapMaster, aad);
    // Enveloppe remplacée dans le fichier : la suite migrerait et rescellerait
    // le coffre sous la clé de quelqu'un d'autre.
    if (opened && held && !sameKey(opened.plaintext, held)) {
      opened.plaintext.fill(0);
      opened.kek.fill(0);
      opened = null;
    }
    // Une copie ouverte avec un ancien mot de passe n'efface pas les échecs
    // comptés contre le coffre : seul le coffre lui-même le fait.
    if (!opened) registerUnlockFailure(home);
    else if (home === dirname(path)) clearUnlockFailures(home);
  } finally {
    release();
  }
  if (!opened) {
    auditQuietly(db, { actor, action: 'unlock', outcome: 'denied', detail: t('mot de passe maître incorrect') });
    throw new AuthError(t('mot de passe maître incorrect'));
  }
  const { kek, plaintext: vmk } = opened;

  // Coffre antérieur au journal d'audit : la paire de clés est créée ici, avant
  // tout sceau. Sur un coffre dont le sceau couvre déjà la clé (v2), une clé
  // disparue et recréée ne correspond plus au sceau : l'altération est vue.
  ensureAuditKey({ db, vmk, meta });

  // Coffre antérieur : on a le mot de passe en main, on passe l'enveloppe au
  // format 2 et on pose le premier sceau (confiance au premier usage).
  if (meta.wrapVersion < 2) {
    const wrap = seal(kek, vmk, masterAad(2, meta.kdf, meta.kdfSalt));
    atomic(db, () => {
      setMeta(db, 'wrap.master', wrap);
      setMeta(db, 'wrap.master.v', 2);
      sealIntegrity({ db, vmk, meta: { vaultId: meta.vaultId, wrapVersion: 2 } });
    });
    meta.wrapMaster = wrap;
    meta.wrapVersion = 2;
  }
  kek.fill(0);
  const ctx: VaultContext = { db, meta, vmk, path };
  await upgradeSeal(ctx);
  return ctx;
}

/**
 * Sceau d'un coffre plus ancien, intact : reposé dans la version courante, qui
 * couvre la clé d'audit (v2) et les étiquettes des jetons (v3, posées ici une
 * fois, après contrôle). Import tardif : tokens.ts dépend de ce module.
 */
async function upgradeSeal(ctx: VaultContext): Promise<void> {
  const { backfillTokenAuth } = await import('./tokens.ts');
  atomic(ctx.db, () => {
    let replaced = false;
    upgradeIntegrity(ctx, () => {
      backfillTokenAuth(ctx);
      restoreProvisional(ctx.db);
      replaced = restoreAuditPublicKey(ctx);
    });
    if (replaced) {
      appendAudit(ctx.db, { actor: { kind: 'local' }, action: 'audit.key', outcome: 'error', detail: t('la clé publique d\'audit a été remplacée') }, ctx);
    }
  });
}

/** Contextes ouverts par « recover --force » : un coffre altéré, accepté tel quel. */
const recoveryForced = new WeakSet<VaultContext>();

/**
 * `force` : accepte d'ouvrir un coffre dont le sceau ne correspond plus (un
 * changement connu, par exemple une restauration manuelle). Sans lui, la clé de
 * secours ne sert pas à réenvelopper un coffre modifié hors de Hush.
 */
export async function unlockWithRecovery(
  db: Database,
  path: string,
  entropy: Uint8Array,
  options: { force?: boolean } = {},
): Promise<VaultContext> {
  // Même limiteur que le mot de passe : une clé de secours de 24 mots se
  // devine encore moins, mais l'essai reste gratuit pour l'attaquant.
  const home = dirname(path);
  const release = await takeUnlockTurn(home);
  let meta: VaultMeta;
  let vmk: Uint8Array | null = null;
  try {
    assertUnlockAllowed(home);
    meta = readMeta(db);
    try {
      vmk = open(recoveryKek(entropy), meta.wrapRecovery, AAD.vmk);
    } catch {
      /* mauvaise clé : comptée juste après */
    }
    if (vmk) clearUnlockFailures(home);
    else registerUnlockFailure(home);
  } finally {
    release();
  }
  if (!vmk) {
    auditQuietly(db, { actor: { kind: 'local' }, action: 'recover', outcome: 'denied', detail: t('clé de secours invalide') });
    throw new AuthError(t('clé de secours invalide pour ce coffre'));
  }

  const ctx = { db, meta, vmk, path };
  ensureAuditKey(ctx);
  await upgradeSeal(ctx);
  if (options.force === true) {
    recoveryForced.add(ctx);
  } else {
    try {
      verifyIntegrity(ctx);
    } catch (error) {
      vmk.fill(0);
      throw new HushError(
        `${error instanceof Error ? error.message : String(error)} ${t('La récupération est refusée ; si le changement est connu : hush recover --force')}`,
      );
    }
  }
  appendAudit(db, { actor: { kind: 'local' }, action: 'recover', outcome: 'ok', detail: t('coffre ouvert avec la clé de secours') }, ctx);
  return ctx;
}

/** Chiffre la valeur courante avec la clé de contenu actuelle de l'item. */
function sealCurrent(ctx: VaultContext, stored: Pick<StoredItem, 'id' | 'keyWrap'>, payload: ItemPayload): Uint8Array {
  return sealWithKey(contentKey(ctx, stored), stored.id, stored.keyWrap, payload);
}

function storedOrThrow(ctx: VaultContext, id: string): StoredItem {
  const stored = getStoredItem(ctx.db, id);
  if (!stored) throw new HushError(t('item {id} introuvable', { id }));
  return stored;
}

export function decryptItem(ctx: VaultContext, stored: StoredItem): DecryptedItem {
  return {
    id: stored.id,
    createdAt: stored.createdAt,
    updatedAt: stored.updatedAt,
    deletedAt: stored.deletedAt,
    payload: openWithKey(contentKey(ctx, stored), stored.id, stored.keyWrap, stored.payload),
  };
}

export function listItems(ctx: VaultContext, includeDeleted = false): DecryptedItem[] {
  return listStoredItems(ctx.db, includeDeleted).map((stored) => decryptItem(ctx, stored));
}

export function findItem(ctx: VaultContext, name: string): DecryptedItem | null {
  const target = nameKey(name);
  return listItems(ctx).find((item) => nameKey(item.payload.name) === target) ?? null;
}

export function findAnyItem(ctx: VaultContext, name: string): DecryptedItem | null {
  const target = nameKey(name);
  return listItems(ctx, true).find((item) => nameKey(item.payload.name) === target) ?? null;
}

/** Bornes des champs d'un item. */
function checkPayload(payload: ItemPayload): void {
  checkLength(payload.value, LIMITS.value, t('la valeur'));
  checkLength(payload.username, LIMITS.username, "l'identifiant");
  checkLength(payload.url, LIMITS.url, "l'URL");
  checkLength(payload.notes, LIMITS.notes, t('les notes'));
}

export interface AddOptions {
  name: string;
  type: ItemType;
  value: string;
  username?: string;
  url?: string;
  tags: string[];
  notes?: string;
}

export function addItem(ctx: VaultContext, options: AddOptions): DecryptedItem {
  // Vérifications et écritures sous le même verrou : pas de doublon de nom ni
  // de collision de numéro de version entre deux processus.
  return atomic(ctx.db, () => {
    const name = cleanItemName(options.name);

    if (findAnyItem(ctx, name)) {
      throw new HushError(t('un item nommé « {name} » existe déjà', { name }));
    }

    const payload: ItemPayload = {
      name,
      type: options.type,
      value: options.value,
      tags: cleanTags(options.tags),
      ...(options.username ? { username: options.username } : {}),
      ...(options.url ? { url: options.url } : {}),
      ...(options.notes ? { notes: options.notes } : {}),
    };

    checkPayload(payload);
    const id = uuid();
    const now = Date.now();
    const { key, wrap } = newContentKey(ctx, id);
    const blob = sealWithKey(key, id, wrap, payload);

    insertItem(ctx.db, { id, createdAt: now, updatedAt: now, deletedAt: null, payload: blob, keyWrap: wrap });
    insertVersion(ctx.db, id, 1, now, sealVersion(ctx, id, 1, payload));

    sealIntegrity(ctx);
    return { id, createdAt: now, updatedAt: now, deletedAt: null, payload };
  });
}

export interface EditPatch {
  name?: string;
  type?: ItemType;
  value?: string;
  username?: string | null;
  url?: string | null;
  notes?: string | null;
  tags?: string[];
}

function applyPatch(current: ItemPayload, patch: EditPatch): ItemPayload {
  const next: ItemPayload = { ...current };

  if (patch.name !== undefined) next.name = patch.name.trim();
  if (patch.type !== undefined) next.type = patch.type;
  if (patch.value !== undefined) next.value = patch.value;
  if (patch.tags !== undefined) next.tags = [...patch.tags];

  const optional = ['username', 'url', 'notes'] as const;
  for (const field of optional) {
    const value = patch[field];
    if (value === undefined) continue;
    if (value === null || value === '') delete next[field];
    else next[field] = value;
  }

  return next;
}

export function editItem(ctx: VaultContext, name: string, patch: EditPatch): DecryptedItem {
  // Vérifications et écritures sous le même verrou : pas de doublon de nom ni
  // de collision de numéro de version entre deux processus.
  return atomic(ctx.db, () => {
    const existing = findItem(ctx, name);
    if (!existing) throw new HushError(t('aucun item nommé « {name} »', { name }));

    const next = applyPatch(existing.payload, patch);
    // Un nom existant avec espace reste modifiable ; seul un nouveau nom est contrôlé.
    next.name = next.name === existing.payload.name ? cleanName(next.name) : cleanItemName(next.name);
    next.tags = cleanTags(next.tags);
    checkPayload(next);
    if (!next.value && next.type !== 'note') {
      throw new HushError(t('la valeur d’un item ne peut pas être vide'));
    }

    if (nameKey(next.name) !== nameKey(existing.payload.name) && findAnyItem(ctx, next.name)) {
      throw new HushError(t('un item nommé « {name} » existe déjà', { name: next.name }));
    }

    const blob = sealCurrent(ctx, storedOrThrow(ctx, existing.id), next);
    const version = nextVersion(ctx.db, existing.id);
    const updatedAt = updateItem(ctx.db, existing.id, blob);
    insertVersion(ctx.db, existing.id, version, updatedAt, sealVersion(ctx, existing.id, version, next));

    sealIntegrity(ctx);
    return { ...existing, updatedAt, payload: next };
  });
}

/** Corbeille : l'item reste chiffré dans le coffre, mais invisible. */
export function removeItem(ctx: VaultContext, name: string): DecryptedItem {
  const existing = findItem(ctx, name);
  if (!existing) throw new HushError(t('aucun item nommé « {name} »', { name }));

  return atomic(ctx.db, () => {
    const deletedAt = Date.now();
    setDeleted(ctx.db, existing.id, deletedAt);
    sealIntegrity(ctx);
    return { ...existing, deletedAt };
  });
}

export function restoreItem(ctx: VaultContext, name: string): DecryptedItem {
  const existing = findAnyItem(ctx, name);
  if (!existing) throw new HushError(t('aucun item nommé « {name} »', { name }));
  if (existing.deletedAt === null) throw new HushError(t("« {name} » n'est pas dans la corbeille", { name }));

  if (findItem(ctx, name)) {
    throw new HushError(t('un item actif nommé « {name} » existe déjà', { name }));
  }

  return atomic(ctx.db, () => {
    setDeleted(ctx.db, existing.id, null);
    sealIntegrity(ctx);
    return { ...existing, deletedAt: null };
  });
}

/** Suppression définitive : les versions partent avec l'item. */
export function purgeItem(ctx: VaultContext, name: string): DecryptedItem {
  const existing = findAnyItem(ctx, name);
  if (!existing) throw new HushError(t('aucun item nommé « {name} »', { name }));

  atomic(ctx.db, () => {
    deleteItem(ctx.db, existing.id);
    sealIntegrity(ctx);
  });
  return existing;
}

export interface VersionInfo {
  version: number;
  createdAt: number;
  current: boolean;
  changes: string[];
}

const FIELD_LABELS: Array<[keyof ItemPayload, string]> = [
  ['name', 'nom'],
  ['type', 'type'],
  ['value', 'valeur'],
  ['username', 'identifiant'],
  ['url', 'url'],
  ['notes', 'notes'],
  ['tags', 'tags'],
];

function diffPayloads(previous: ItemPayload, next: ItemPayload): string[] {
  const changes: string[] = [];
  for (const [field, label] of FIELD_LABELS) {
    const a = JSON.stringify(previous[field] ?? null);
    const b = JSON.stringify(next[field] ?? null);
    if (a !== b) changes.push(label);
  }
  return changes;
}

export function itemHistory(
  ctx: VaultContext,
  name: string,
): { item: DecryptedItem; versions: VersionInfo[] } {
  const item = findAnyItem(ctx, name);
  if (!item) throw new HushError(t('aucun item nommé « {name} »', { name }));

  const stored = listStoredVersions(ctx.db, item.id);
  const payloads = stored.map((entry) => openVersion(ctx, entry));

  const versions = stored.map((entry, index) => ({
    version: entry.version,
    createdAt: entry.createdAt,
    current: index === stored.length - 1,
    changes: index === 0 ? ['création'] : diffPayloads(payloads[index - 1], payloads[index]),
  }));

  return { item, versions };
}

export function rollbackItem(ctx: VaultContext, name: string, version: number): DecryptedItem {
  // Vérifications et écritures sous le même verrou : pas de doublon de nom ni
  // de collision de numéro de version entre deux processus.
  return atomic(ctx.db, () => {
    const existing = findAnyItem(ctx, name);
    if (!existing) throw new HushError(t('aucun item nommé « {name} »', { name }));

    const stored = getStoredVersion(ctx.db, existing.id, version);
    if (!stored) throw new HushError(t('version {version} introuvable pour « {name} »', { version, name }));

    const payload = openVersion(ctx, stored);
    // La version peut porter un ancien nom, repris depuis par un autre secret.
    if (nameKey(payload.name) !== nameKey(existing.payload.name) && findAnyItem(ctx, payload.name)) {
      throw new HushError(t('un item nommé « {name} » existe déjà', { name: payload.name }));
    }
    const blob = sealCurrent(ctx, storedOrThrow(ctx, existing.id), payload);
    const next = nextVersion(ctx.db, existing.id);
    const updatedAt = updateItem(ctx.db, existing.id, blob);
    insertVersion(ctx.db, existing.id, next, updatedAt, sealVersion(ctx, existing.id, next, payload));

    sealIntegrity(ctx);
    return { ...existing, updatedAt, payload };
  });
}

export function isItemType(value: string): value is ItemType {
  return (ITEM_TYPES as readonly string[]).includes(value);
}

/**
 * Nouveau mot de passe maître : seule l'enveloppe de la VMK change, les secrets
 * ne sont pas réécrits. Les paramètres Argon2id passent aux valeurs actuelles
 * par défaut au passage, et le sel est renouvelé.
 */
export async function changeMasterPassword(ctx: VaultContext, newPassword: string): Promise<void> {
  if (!newPassword) throw new HushError(t('le nouveau mot de passe ne peut pas être vide'));
  // On ne réenveloppe pas un coffre modifié hors de Hush. Pour une
  // récupération, unlockWithRecovery a déjà vérifié, ou --force a été donné.
  if (!recoveryForced.has(ctx)) verifyIntegrity(ctx);

  const kdf = DEFAULT_KDF;
  const salt = randomBytesN(16);
  const kek = await deriveKekChecked(newPassword, salt, kdf);
  const wrap = seal(kek, ctx.vmk, masterAad(2, kdf, salt));
  kek.fill(0);

  atomic(ctx.db, () => {
    setMeta(ctx.db, 'kdf.memory_kib', kdf.memoryKiB);
    setMeta(ctx.db, 'kdf.iterations', kdf.iterations);
    setMeta(ctx.db, 'kdf.parallelism', kdf.parallelism);
    setMeta(ctx.db, 'kdf.salt', salt);
    setMeta(ctx.db, 'wrap.master', wrap);
    setMeta(ctx.db, 'wrap.master.v', 2);
    ctx.db.query('DELETE FROM meta WHERE key = ?').run(PROVISIONAL_KEY);
    appendAudit(ctx.db, { actor: { kind: 'local' }, action: 'passwd', outcome: 'ok' }, ctx);
  });
  ctx.meta.wrapVersion = 2;
}

/**
 * Pose le vrai mot de passe. Un coffre provisoire change en plus de clé
 * maîtresse et de clé de secours. Renvoie alors les nouveaux mots, à montrer
 * une seule fois, sinon null.
 */
export async function setOwnerPassword(ctx: VaultContext, newPassword: string): Promise<string[] | null> {
  if (isProvisional(ctx.db)) return rekeyProvisionalVault(ctx, newPassword);
  await changeMasterPassword(ctx, newPassword);
  return null;
}

/** Change à chaque nouvelle VMK : le démon y voit que la sienne ne vaut plus rien. */
export const vaultKeyId = (db: Database): string => getMetaText(db, KEY_ID) ?? '';
const KEY_ID = 'vault.key_id';

/**
 * L'installateur connaît le mot de passe provisoire, donc la VMK, et a pu
 * garder une copie du fichier. Réemballer la même clé lui laisserait lire tout
 * ce qui sera ajouté ensuite : avant le premier secret, tout est refait sous une
 * VMK neuve. Le coffre garde son identifiant, donc son empreinte d'appairage.
 */
async function rekeyProvisionalVault(ctx: VaultContext, newPassword: string): Promise<string[]> {
  if (!newPassword) throw new HushError(t('le nouveau mot de passe ne peut pas être vide'));
  if (!recoveryForced.has(ctx)) verifyIntegrity(ctx);

  const kdf = DEFAULT_KDF;
  const salt = randomBytesN(16);
  const vmk = randomBytesN(32);
  const entropy = randomBytesN(32);
  const words = entropyToMnemonic(entropy);
  const kek = await deriveKekChecked(newPassword, salt, kdf);
  const wrapMaster = seal(kek, vmk, masterAad(2, kdf, salt));
  const wrapRecovery = seal(recoveryKek(entropy), vmk, AAD.vmk);
  kek.fill(0);
  entropy.fill(0);

  atomic(ctx.db, () => {
    // Hush refuse toute écriture sur un coffre provisoire : un secret déjà là a
    // été posé avec la clé de l'installateur, on ne le reprend pas à son compte.
    if (ctx.db.query('SELECT 1 FROM items UNION ALL SELECT 1 FROM item_versions LIMIT 1').get()) {
      throw new HushError(
        t('ce coffre provisoire contient déjà des secrets, écrits en contournant Hush : crée un coffre neuf (hush init)'),
      );
    }

    // Le journal de l'installation est relu avec l'ancienne clé puis réécrit.
    const history = readAudit(ctx, { limit: 0 });
    // Rien de ce que l'installateur a pu préparer ne survit : lignes, et aussi
    // triggers / vues / tables hors schéma (sqlite_master n'est pas au sceau).
    dropInstallerSchema(ctx.db);
    for (const table of ['audit', 'tokens', 'token_keys', 'requests', 'proposals', 'pairing_codes', 'pending_rotations', 'clients']) {
      ctx.db.query(`DELETE FROM ${table}`).run();
    }
    ctx.db.query("DELETE FROM meta WHERE key LIKE 'audit.%' OR key = ?").run(PROVISIONAL_KEY);
    setMeta(ctx.db, 'kdf.memory_kib', kdf.memoryKiB);
    setMeta(ctx.db, 'kdf.iterations', kdf.iterations);
    setMeta(ctx.db, 'kdf.parallelism', kdf.parallelism);
    setMeta(ctx.db, 'kdf.salt', salt);
    setMeta(ctx.db, 'wrap.master', wrapMaster);
    setMeta(ctx.db, 'wrap.master.v', 2);
    setMeta(ctx.db, 'wrap.recovery', wrapRecovery);
    setMeta(ctx.db, KEY_ID, uuid());

    const fresh = { db: ctx.db, vmk, meta: { vaultId: ctx.meta.vaultId, wrapVersion: 2 } };
    ensureAuditKey(fresh);
    for (const entry of history.entries.reverse()) {
      const { actor, action, item, outcome, detail } = entry;
      appendAudit(ctx.db, { actor, action, item, outcome, detail }, undefined, entry.ts);
    }
    const detail =
      history.state === 'altéré'
        ? t('coffre provisoire repris, clé maîtresse renouvelée · journal d’installation altéré')
        : t('coffre provisoire repris, clé maîtresse renouvelée');
    appendAudit(ctx.db, { actor: { kind: 'local' }, action: 'passwd', outcome: 'ok', detail }, fresh);
    sealIntegrity(fresh);
  });

  ctx.vmk.fill(0);
  ctx.vmk = vmk;
  ctx.meta = readMeta(ctx.db);
  return words;
}

const HUSH_TABLES = new Set([
  'meta',
  'items',
  'item_versions',
  'pending_rotations',
  'clients',
  'pairing_codes',
  'tokens',
  'token_keys',
  'audit',
  'requests',
  'proposals',
]);

const HUSH_INDEXES = new Set(['items_updated']);

function quoteIdent(name: string): string {
  return `"${name.replaceAll('"', '""')}"`;
}

/**
 * Triggers, vues et tables que l'installateur a pu poser avec le mot de passe provisoire.
 * Pas de filtre par LIKE 'sqlite_%' : « _ » y vaut n'importe quel caractère. Et SQLite
 * ne crée lui-même ni trigger ni vue : tous partent, quel que soit leur nom.
 */
function dropInstallerSchema(db: Database): void {
  const rows = db.query('SELECT type, name, sql FROM sqlite_master').all() as Array<{ type: string; name: string; sql: string | null }>;
  const internal = (name: string): boolean => name.toLowerCase().startsWith('sqlite_');
  const drop = (type: string, name: string): void => void db.exec(`DROP ${type} IF EXISTS ${quoteIdent(name)}`);
  // Les triggers d'abord : ils ne doivent pas s'exécuter pendant le ménage.
  for (const row of rows) if (row.type === 'trigger') drop('TRIGGER', row.name);
  for (const row of rows) if (row.type === 'view') drop('VIEW', row.name);
  for (const row of rows) {
    if (row.type === 'table' && !HUSH_TABLES.has(row.name) && !internal(row.name)) drop('TABLE', row.name);
    // Sans `sql` : l'index automatique d'une clé, qui suit sa table.
    else if (row.type === 'index' && row.sql !== null && !HUSH_INDEXES.has(row.name)) drop('INDEX', row.name);
  }
}

/** Nouvelle clé de secours : les 24 anciens mots n'ouvrent plus rien. */
export function rotateRecoveryKey(ctx: VaultContext): string[] {
  if (!recoveryForced.has(ctx)) verifyIntegrity(ctx);
  const entropy = randomBytesN(32);
  const words = entropyToMnemonic(entropy);
  // Après « recover --force », le coffre peut être altéré : il doit le rester aux
  // yeux de « doctor », jusqu'à un « --reseal » explicite.
  atomic(ctx.db, () =>
    resealing(ctx, () => {
      setMeta(ctx.db, 'wrap.recovery', seal(recoveryKek(entropy), ctx.vmk, AAD.vmk));
      appendAudit(ctx.db, { actor: { kind: 'local' }, action: 'recovery-key', outcome: 'ok' }, ctx);
    }),
  );
  entropy.fill(0);
  return words;
}
