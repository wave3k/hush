// SPDX-License-Identifier: AGPL-3.0-or-later
import { t } from './i18n.ts';
import { appendAudit, auditQuietly, messageOf, type AuditActor } from './audit.ts';
import { createHash, createHmac, timingSafeEqual } from 'node:crypto';
import { safeText } from './text.ts';
import { cleanName, cleanTags, LIMITS, nameKey } from './limits.ts';
import type { Database } from 'bun:sqlite';
import {
  AAD,
  fromUtf8,
  utf8,
  hkdf,
  open,
  randomBytesN,
  seal,
  sha256,
  uuid,
} from './crypto.ts';
import {
  consumeUse,
  deleteTokenKey,
  deleteTokenKeysForItem,
  getStoredItem,
  getToken,
  getTokenKey,
  insertToken,
  insertTokenKey,
  listAllTokenKeys,
  listTokenKeys,
  setTokenAuth,
  setTokenView,
  setTokenKeyMac,
  listTokens,
  revokeToken as revokeTokenRow,
  atomic,
  clearRotation,
  itemsNeedingRotation,
  listStoredVersions,
  listTokenIdsForItem,
  markRotation,
  markRotationForToken,
  setItemKey,
  setTokenScope,
  setVersionPayload,
  type StoredItem,
  type TokenRow,
} from './db.ts';
import {
  contentKey,
  contentKeyById,
  isItemType,
  ITEM_TYPES,
  listItems,
  newContentKey,
  openVersion,
  openWithKey,
  sealVersion,
  sealWithKey,
  type DecryptedItem,
  type ItemPayload,
  type VaultContext,
} from './vault.ts';
import { AuthError, HushError } from './errors.ts';
import { checkIntegrity, keepingSealBroken, sealIntegrity, verifyIntegrity } from './integrity.ts';
import type { ItemFull, ItemSummary } from './ops.ts';

export const TOKEN_PREFIX = 'hush_';
/** Préfixe des jetons émis du temps de ColdVault : toujours acceptés. */
export const LEGACY_TOKEN_PREFIX = 'cv_';
export const TOKEN_BYTES = 16;
/** Courte par défaut : un jeton d'agent oublié doit mourir vite. `--ttl` allonge. */
export const DEFAULT_TOKEN_TTL = '1h';
/** Un jeton autonome lit sans humain : sa durée de vie est plafonnée à un an. */
export const MAX_TOKEN_TTL_SECONDS = 365 * 86400;

/** `30m`, `12h`, `7d`, `365j`. Les secondes sont pour les tests et les durées courtes. */
export function parseTtl(value: string): number {
  const match = /^(\d+)\s*(s|m|h|d|j)$/i.exec(value.trim());
  if (!match) throw new HushError(t('durée invalide — exemples : 30m, 12h, 7d'));
  const amount = Number(match[1]);
  const unit = match[2]!.toLowerCase();
  const factor: Record<string, number> = { s: 1, m: 60, h: 3600, d: 86400, j: 86400 };
  return amount * factor[unit]!;
}

const aad = (kind: string, ...parts: string[]): Buffer =>
  Buffer.from(['coldvault', kind, 'v1', ...parts].join(':'));

const tokenKek = (bytes: Uint8Array): Uint8Array => hkdf(bytes, 'coldvault/token/v1');
const scopeMetaKey = (ctx: VaultContext): Uint8Array =>
  hkdf(ctx.vmk, `coldvault/token-meta/v1:${ctx.meta.vaultId}`);

interface ScopeMeta {
  name: string;
  tags: string[];
  types: string[];
  items: string[];
  /** Absent : jeton antérieur à ce champ, qui gardait l'accès aux secrets sensibles. */
  sensitiveOk?: boolean;
  /** Quota accordé à la création (null : illimité). Absent : jeton antérieur à ce champ. */
  uses?: number | null;
  /**
   * Jeton antérieur dont le décompte était absent au premier déverrouillage après
   * la 0.2.4 : on ne scellera jamais un `uses_left` écrit plus tard dans le fichier.
   */
  usesUnknown?: true;
}

/**
 * le nom de l'agent et le périmètre (dont des noms de secrets) ne sont plus
 * en clair dans le fichier. Seul le coffre déverrouillé les lit ; l'agent n'en a
 * pas besoin pour lire son trousseau.
 */
function sealScope(ctx: VaultContext, tokenId: string, meta: ScopeMeta): Uint8Array {
  return seal(scopeMetaKey(ctx), utf8(JSON.stringify(meta)), aad('token-meta', tokenId));
}

/** Ligne de jeton avec son périmètre déchiffré. */
export function withScope(ctx: VaultContext, row: TokenRow): TokenRow {
  // Pas de périmètre chiffré : la ligne n'a pas été écrite par Hush (ou vient
  // d'un coffre très ancien, migré par backfillTokenAuth avant tout usage). On
  // ne lui fait jamais confiance : un périmètre vide ne couvre rien.
  if (!row.scopeEnc) return { ...row, name: '', tags: [], types: [], items: [] };
  let meta: ScopeMeta;
  try {
    meta = JSON.parse(fromUtf8(open(scopeMetaKey(ctx), row.scopeEnc, aad('token-meta', row.id)))) as ScopeMeta;
  } catch {
    // Périmètre abîmé : ce jeton n'a plus aucun droit (son étiquette ne tient
    // plus, il sera détruit), sans bloquer le reste du coffre.
    return { ...row, name: '', tags: [], types: [], items: [], sensitiveOk: false };
  }
  return {
    ...row,
    name: meta.name,
    tags: meta.tags,
    types: meta.types,
    items: meta.items,
    // Un jeton créé avant ce champ garde ce qu'il avait : on ne lui retire rien
    // en silence. Tout jeton neuf porte une valeur explicite.
    sensitiveOk: meta.sensitiveOk ?? true,
    // usesUnknown : le décompte manquait déjà — quota reste absent à jamais.
    quota: meta.usesUnknown === true ? undefined : meta.uses,
  };
}

/**
 * Sans quota du tout : ni à la création (étiqueté) ni dans le fichier. Un quota
 * inconnu (jeton antérieur) ne vaut pas « illimité ».
 */
const unlimited = (row: TokenRow): boolean => row.usesLeft === null && row.quota === null;

/** Le fichier annonce plus d'usages que ce qui a été accordé : modifié hors de Hush. */
const quotaRaised = (row: TokenRow): boolean =>
  row.quota !== undefined &&
  (row.quota === null ? row.usesLeft !== null : row.usesLeft === null || row.usesLeft > row.quota);

export const listTokensFull = (ctx: VaultContext): TokenRow[] =>
  listTokens(ctx.db).map((row) => withScope(ctx, row));

export function getTokenFull(ctx: VaultContext, id: string): TokenRow | null {
  const row = getToken(ctx.db, id);
  return row ? withScope(ctx, row) : null;
}

/**
 * Jetons créés avant le chiffrement du périmètre : on le chiffre maintenant.
 * Réservé aux lignes antérieures au schéma 8 (`auth_tag` NULL) : une ligne
 * déjà étiquetée dont le périmètre chiffré a disparu est une altération, pas
 * une migration, et ne doit jamais être rescellée depuis des colonnes en clair.
 */
function sealPlainScopes(ctx: VaultContext): void {
  for (const row of listTokens(ctx.db)) {
    if (row.scopeEnc || row.authTag) continue;
    setTokenScope(
      ctx.db,
      row.id,
      sealScope(ctx, row.id, {
        name: row.name,
        tags: row.tags,
        types: row.types,
        items: row.items,
        sensitiveOk: true,
        // Un décompte présent est figé. Absent, il peut avoir été effacé : on ne
        // scelle pas « illimité ».
        uses: row.usesLeft ?? undefined,
      }),
    );
  }
}
const scopeKek = (vmk: Uint8Array, tokenId: string): Uint8Array =>
  hkdf(vmk, `coldvault/token-scope/v1:${tokenId}`);

export interface TokenScope {
  tags: string[];
  types: string[];
  items: string[];
  /**
   * Accepte que les secrets sensibles (SENSITIVE_TYPES) rejoignent le jeton par
   * leurs tags, y compris ceux ajoutés plus tard. Sans cela, un jeton sans
   * filtre de type ne reçoit ni les clés ni les secrets sensibles tagués :
   * l'humain qui a choisi un tag anodin n'a pas accepté un mot de passe root
   * ajouté ensuite. Un secret nommé dans `items` reste couvert : il est choisi.
   */
  sensitiveOk?: boolean;
}

export interface CreateTokenOptions extends TokenScope {
  name: string;
  ttlSeconds: number;
  uses: number | null;
  /**
   * Échéance exacte, réservée à la rotation : recalculer `now + ttl` à partir
   * de secondes entières peut dépasser l'ancienne échéance de quelques
   * millisecondes, et « renouveler » ne doit jamais prolonger un jeton.
   */
  expiresAt?: number;
}

export function generateToken(): { token: string; bytes: Uint8Array } {
  const bytes = randomBytesN(TOKEN_BYTES);
  return { token: `${TOKEN_PREFIX}${Buffer.from(bytes).toString('base64url')}`, bytes };
}

/**
 * Forme canonique stricte : préfixe, puis exactement 22 caractères
 * base64url sans « = », qui se réencodent à l'identique. Un même jeton n'a
 * qu'une seule écriture acceptée.
 */
export function parseToken(token: string): Uint8Array | null {
  const prefix = [TOKEN_PREFIX, LEGACY_TOKEN_PREFIX].find((p) => token.startsWith(p));
  if (!prefix) return null;
  const encoded = token.slice(prefix.length);
  if (!/^[A-Za-z0-9_-]{22}$/.test(encoded)) return null;
  const bytes = Buffer.from(encoded, 'base64url');
  if (bytes.length !== TOKEN_BYTES || bytes.toString('base64url') !== encoded) return null;
  return new Uint8Array(bytes);
}

export function hashToken(salt: Uint8Array, bytes: Uint8Array): string {
  const input = new Uint8Array(salt.length + bytes.length);
  input.set(salt, 0);
  input.set(bytes, salt.length);
  return Buffer.from(sha256(input)).toString('hex');
}

/** Un item entre-t-il dans le périmètre ? Un tag commun OU un nom explicite, et le type autorisé. */
export function matchesScope(scope: TokenScope, payload: ItemPayload): boolean {
  if (scope.types.length > 0 && !scope.types.includes(payload.type)) return false;
  if (scope.tags.length === 0 && scope.items.length === 0) return false;

  const nfc = (tag: string) => tag.normalize('NFC');
  const scopeTags = scope.tags.map(nfc);
  const byTag = scopeTags.length > 0 && payload.tags.some((tag) => scopeTags.includes(nfc(tag)));
  const target = nameKey(payload.name);
  const byName = scope.items.some((name) => nameKey(name) === target);

  // Un tag seul n'accorde pas un secret sensible sans acceptation explicite.
  const sensitiveByTag =
    byTag && !byName && scope.types.length === 0 && SENSITIVE_TYPES.has(payload.type) && scope.sensitiveOk !== true;

  return (byTag || byName) && !sensitiveByTag;
}

export type TokenStatus = 'actif' | 'expiré' | 'révoqué' | 'épuisé';

/**
 * Le statut est une donnée de domaine, pas un texte : il se compare au littéral
 * français, jamais à `t('révoqué')` (qui vaut « revoked » en anglais).
 */
export const isRevoked = (status: TokenStatus | string): boolean => status === 'révoqué';

export interface TokenSummary {
  id: string;
  name: string;
  tags: string[];
  types: string[];
  items: string[];
  created_at: number;
  expires_at: number;
  uses_left: number | null;
  last_used_at: number | null;
  status: TokenStatus;
  /** Les tags couvrent-ils aussi les secrets sensibles ? Absent d’un serveur plus ancien. */
  sensitive_ok?: boolean;
}

export const describeToken = (row: TokenRow): TokenSummary => ({
  id: row.id,
  name: row.name,
  tags: row.tags,
  types: row.types,
  items: row.items,
  created_at: row.createdAt,
  expires_at: row.expiresAt,
  uses_left: row.usesLeft,
  last_used_at: row.lastUsedAt,
  status: tokenStatus(row),
  sensitive_ok: row.sensitiveOk === true,
});

export function tokenStatus(row: TokenRow, now = Date.now()): TokenStatus {
  if (row.revokedAt !== null) return 'révoqué';
  if (row.expiresAt <= now) return 'expiré';
  if (row.usesLeft !== null && row.usesLeft <= 0) return 'épuisé';
  return 'actif';
}

export const isTokenUsable = (row: TokenRow): boolean => tokenStatus(row) === 'actif';

/** SK = clé de portée, emballée par la VMK (pour le coffre) et par le jeton (pour l'agent). */
export function scopeKeyFromVmk(ctx: VaultContext, row: TokenRow): Uint8Array {
  return open(scopeKek(ctx.vmk, row.id), row.skVmk, aad('token-sk', row.id));
}

export function scopeKeyFromToken(row: TokenRow, bytes: Uint8Array): Uint8Array {
  return open(tokenKek(bytes), row.skToken, aad('token-sk', row.id));
}

function wrapItemKey(sk: Uint8Array, tokenId: string, itemId: string, key: Uint8Array): Uint8Array {
  return seal(sk, key, aad('token-item', tokenId, itemId));
}

export interface CreatedToken {
  token: string;
  row: TokenRow;
  items: number;
  /** Items sensibles que le périmètre atteindrait sans filtre de type. */
  sensitive: string[];
  /** Vrai : ils sont couverts. Faux : laissés de côté, faute d'acceptation. */
  sensitiveCovered: boolean;
}

/**
 * Types qui exigent une acceptation explicite : clés et codes de récupération,
 * mais aussi mots de passe, jetons d'API, variables d'environnement et secrets
 * TOTP. Un mot de passe root ou un PAT GitHub compte autant qu'une clé SSH.
 */
export const SENSITIVE_TYPES = new Set([
  'crypto_seed',
  'ssh_key',
  'recovery_code',
  'password',
  'api_token',
  'env',
  'totp',
]);

export function createToken(ctx: VaultContext, options: CreateTokenOptions): CreatedToken {
  // Pas de clé héritée ni de rotation en attente dans un trousseau tout neuf,
  // et rien d'emballé depuis un coffre modifié hors de Hush.
  verifyIntegrity(ctx);
  maintainKeys(ctx);

  // Périmètre propre et borné : pas de vide, pas de doublon.
  options = {
    ...options,
    name: cleanName(options.name, t('le nom de l\'agent'), LIMITS.agentName),
    tags: cleanTags(options.tags),
    items: [...new Set(options.items.map((item) => cleanName(item, t('un item du périmètre'))))],
    types: [...new Set(options.types)],
  };
  if (options.items.length > LIMITS.scopeItems) throw new HushError(t('au plus {scopeItems} items dans un périmètre', { scopeItems: LIMITS.scopeItems }));
  if (options.types.length > LIMITS.types) throw new HushError(t('au plus {types} types', { types: LIMITS.types }));
  // Un type inconnu ne couvre rien : le jeton serait créé et ne lirait jamais.
  const unknown = options.types.find((type) => !isItemType(type));
  if (unknown !== undefined) {
    throw new HushError(t('type inconnu « {type} ». Valeurs : {v}', { type: unknown, v: ITEM_TYPES.join(', ') }));
  }
  if (options.tags.length === 0 && options.items.length === 0) {
    throw new HushError(t('un jeton doit avoir au moins un --tag ou un --item'));
  }
  if (!Number.isInteger(options.ttlSeconds) || options.ttlSeconds <= 0) {
    throw new HushError(t('la durée de vie d\'un jeton doit être un nombre entier de secondes positif'));
  }
  if (options.ttlSeconds > MAX_TOKEN_TTL_SECONDS) {
    throw new HushError(t('durée de vie trop longue : un jeton vit au plus 365 jours (--ttl 365d)'));
  }

  const id = uuid();
  const { token, bytes } = generateToken();
  const salt = randomBytesN(16);
  const sk = randomBytesN(32);

  const skVmk = seal(scopeKek(ctx.vmk, id), sk, aad('token-sk', id));
  const skToken = seal(tokenKek(bytes), sk, aad('token-sk', id));

  const now = Date.now();
  const row: TokenRow = {
    id,
    name: options.name,
    hash: hashToken(salt, bytes),
    salt,
    tags: options.tags,
    types: options.types,
    items: options.items,
    skVmk,
    skToken,
    createdAt: now,
    expiresAt: options.expiresAt ?? now + options.ttlSeconds * 1000,
    usesLeft: options.uses,
    quota: options.uses,
    lastUsedAt: null,
    revokedAt: null,
    scopeEnc: sealScope(ctx, id, {
      name: options.name,
      tags: options.tags,
      types: options.types,
      items: options.items,
      sensitiveOk: options.sensitiveOk === true,
      uses: options.uses,
    }),
    authTag: null,
  };
  row.authTag = liveTag(ctx, row);
  row.scopeView = sealView(sk, id, { ...row, sensitiveOk: options.sensitiveOk === true });

  const keys = listItemsForScope(ctx, options);
  atomic(ctx.db, () => {
    // Sur disque, seul le périmètre chiffré subsiste.
    insertToken(ctx.db, { ...row, name: '', tags: [], types: [], items: [] });
    for (const item of keys) {
      const blob = wrapItemKey(sk, id, item.id, contentKeyById(ctx, item.id));
      insertTokenKey(ctx.db, id, item.id, blob, keyMac(ctx, id, item.id, blob));
    }
    // L'étiquette du jeton entre dans le sceau : il est scellé avec le reste.
    sealIntegrity(ctx);
  });

  // Sensibles couverts avec acceptation, ou laissés de côté sans elle : dans les
  // deux cas l'humain doit les voir.
  const ungated = { ...options, sensitiveOk: true };
  const sensitive =
    options.types.length === 0
      ? listItemsForScope(ctx, ungated)
          .filter((item) => SENSITIVE_TYPES.has(item.payload.type))
          .map((item) => item.payload.name)
      : [];

  return { token, row, items: keys.length, sensitive, sensitiveCovered: options.sensitiveOk === true };
}

function listItemsForScope(ctx: VaultContext, scope: TokenScope): DecryptedItem[] {
  return listItems(ctx).filter((item) => matchesScope(scope, item.payload));
}

/**
 * Appelé après un ajout ou une modification : le périmètre par tag est
 * dynamique, donc les clés emballées doivent suivre.
 */
export function syncTokenKeys(ctx: VaultContext, itemId: string, payload: ItemPayload): void {
  const now = Date.now();

  for (const row of listTokensFull(ctx)) {
    if (row.revokedAt !== null || row.expiresAt <= now) continue;
    // Seul un jeton authentique et vivant reçoit une clé.
    if (!tokenTrusted(ctx, row)) continue;

    const shouldMatch = matchesScope(row, payload);
    const hasKey = getTokenKey(ctx.db, row.id, itemId) !== null;

    // Un jeton à quota ne reçoit rien après sa création : le décompte vit dans
    // le fichier, écrit sans VMK, donc un jeton épuisé peut y être « rechargé »
    // sans que rien ne le montre.
    if (shouldMatch && !hasKey) {
      if (!unlimited(row)) continue;
      const sk = scopeKeyFromVmk(ctx, row);
      const blob = wrapItemKey(sk, row.id, itemId, contentKeyById(ctx, itemId));
      insertTokenKey(ctx.db, row.id, itemId, blob, keyMac(ctx, row.id, itemId, blob));
    } else if (!shouldMatch && hasKey) {
      deleteTokenKey(ctx.db, row.id, itemId);
    }
  }
}

export function dropItemKeys(db: Database, itemId: string): void {
  deleteTokenKeysForItem(db, itemId);
}

/** Détruit les clés des jetons morts. Appelé à chaque opération sur les jetons. */
export function sweepTokens(db: Database): number {
  return atomic(db, () => sweepTokensNow(db));
}

function sweepTokensNow(db: Database): number {
  const now = Date.now();
  let removed = 0;

  for (const row of listTokens(db)) {
    if (row.revokedAt !== null) continue;
    if (row.expiresAt <= now || (row.usesLeft !== null && row.usesLeft <= 0)) {
      // Sans VMK ici (lecture par jeton) : on note les items, la rotation se
      // fera au prochain déverrouillage, avant toute nouvelle écriture.
      markRotationForToken(db, row.id);
      db.query('DELETE FROM token_keys WHERE token_id = ?').run(row.id);
      db.query("UPDATE tokens SET sk_vmk = X'00', sk_token = X'00' WHERE id = ?").run(row.id);
      removed += 1;
    }
  }

  return removed;
}

/** Ce que le porteur d'un jeton apprend de son propre périmètre. */
export interface TokenView {
  name: string;
  tags: string[];
  types: string[];
  items: string[];
  sensitiveOk: boolean;
}

const sealView = (sk: Uint8Array, tokenId: string, row: TokenRow): Uint8Array =>
  seal(
    sk,
    utf8(
      JSON.stringify({
        name: row.name,
        tags: row.tags,
        types: row.types,
        items: row.items,
        sensitiveOk: row.sensitiveOk === true,
      } satisfies TokenView),
    ),
    aad('token-view', tokenId),
  );

/** `null` : jeton créé avant cette copie, que le coffre n'a pas encore complété. */
export function readTokenView(read: TokenRead): TokenView | null {
  if (!read.row.scopeView) return null;
  return JSON.parse(fromUtf8(open(read.sk, read.row.scopeView, aad('token-view', read.row.id)))) as TokenView;
}

/** « tag:dev · item:ci-key · types:note · hors secrets sensibles » */
export function describeScope(view: TokenView): string {
  return [
    view.tags.length ? `tag:${view.tags.join(',')}` : null,
    view.items.length ? `item:${view.items.join(',')}` : null,
    view.types.length ? `types:${view.types.join(',')}` : null,
    view.tags.length && !view.types.length && !view.sensitiveOk ? t('hors secrets sensibles par tag') : null,
  ]
    .filter(Boolean)
    .join(' · ');
}

/** Complète les jetons plus anciens : il faut la VMK pour lire leur périmètre. */
function backfillTokenViews(ctx: VaultContext): void {
  for (const row of listTokensFull(ctx)) {
    if (row.scopeView || !row.scopeEnc || !tokenTrusted(ctx, row)) continue;
    setTokenView(ctx.db, row.id, sealView(scopeKeyFromVmk(ctx, row), row.id, row));
  }
}

export interface TokenInfo extends TokenView {
  /** Faux : le périmètre n'est pas lisible avec ce jeton, seule la liste l'est. */
  scope_known: boolean;
  expires_at: number;
  uses_left: number | null;
  secrets: string[];
}

export function infoForToken(read: TokenRead, db: Database): TokenInfo {
  const view = readTokenView(read);
  return {
    name: view?.name ?? '',
    tags: view?.tags ?? [],
    types: view?.types ?? [],
    items: view?.items ?? [],
    sensitiveOk: view?.sensitiveOk ?? false,
    scope_known: view !== null,
    expires_at: read.row.expiresAt,
    uses_left: read.row.usesLeft,
    secrets: listForToken(read, db).map((item) => item.name),
  };
}

export interface AuthenticatedToken {
  row: TokenRow;
  bytes: Uint8Array;
}

/** Cherche le jeton par hash. Peu de jetons : un balayage suffit. */
export function authenticateToken(db: Database, token: string): AuthenticatedToken | null {
  const bytes = parseToken(token);
  if (!bytes) return null;

  for (const row of listTokens(db)) {
    if (!isTokenUsable(row)) continue;
    const candidate = Buffer.from(hashToken(row.salt, bytes), 'hex');
    const expected = Buffer.from(row.hash, 'hex');
    if (candidate.length !== expected.length) continue;
    if (timingSafeEqual(candidate, expected)) return { row, bytes };
  }

  return null;
}

function decryptItemWithSk(sk: Uint8Array, tokenId: string, wrapped: Uint8Array, stored: StoredItem): ItemPayload {
  const key = open(sk, wrapped, aad('token-item', tokenId, stored.id));
  return openWithKey(key, stored.id, stored.keyWrap, stored.payload);
}

export interface TokenRead {
  sk: Uint8Array;
  row: TokenRow;
}

export function openTokenRead(db: Database, auth: AuthenticatedToken): TokenRead {
  sweepTokens(db);
  const row = getToken(db, auth.row.id);
  if (!row) throw new HushError(t('jeton introuvable'));
  if (!isTokenUsable(row)) throw new HushError(t('jeton expiré, révoqué ou épuisé'), 2);
  return { sk: scopeKeyFromToken(row, auth.bytes), row };
}

export function listForToken(read: TokenRead, db: Database): ItemSummary[] {
  const out: ItemSummary[] = [];

  for (const { itemId, blob } of listTokenKeys(db, read.row.id)) {
    const stored = getStoredItem(db, itemId);
    if (!stored || stored.deletedAt !== null) continue;

    const payload = decryptItemWithSk(read.sk, read.row.id, blob, stored);
    out.push({
      id: itemId,
      name: payload.name,
      type: payload.type,
      tags: payload.tags,
      updated_at: stored.updatedAt,
      deleted_at: null,
    });
  }

  return out.sort((a, b) => b.updated_at - a.updated_at);
}

export function getForToken(read: TokenRead, db: Database, name: string): ItemFull {
  const target = nameKey(name);

  for (const { itemId, blob } of listTokenKeys(db, read.row.id)) {
    const stored = getStoredItem(db, itemId);
    if (!stored || stored.deletedAt !== null) continue;

    const payload = decryptItemWithSk(read.sk, read.row.id, blob, stored);
    if (nameKey(payload.name) !== target) continue;

    return {
      id: itemId,
      name: payload.name,
      type: payload.type,
      tags: payload.tags,
      updated_at: stored.updatedAt,
      deleted_at: null,
      username: payload.username ?? null,
      url: payload.url ?? null,
      value: payload.value,
      notes: payload.notes ?? null,
      created_at: stored.createdAt,
    };
  }

  const view = readTokenView(read);
  const sensitiveGap = view !== null && view.tags.length > 0 && view.types.length === 0 && !view.sensitiveOk;
  throw new HushError(
    view
      ? t('le jeton ne donne pas accès à « {name} » : il couvre {scope} (voir « hush whoami »)', {
          name,
          scope: describeScope(view),
        }) +
          (sensitiveGap
            ? t(' — un tag ne donne pas les secrets sensibles (mot de passe, clé, jeton d’API…) : l’humain doit créer le jeton avec --allow-sensitive, ou nommer l’item avec --item')
            : '')
      : t('le jeton ne donne pas accès à « {name} »', { name }),
    2,
  );
}

const clip = (text: unknown, max: number): string => safeText(String(text).slice(0, max));

/**
 * Lecture complète par jeton, sous un seul verrou d'écriture : authentification,
 * balayage, déchiffrement et décompte du quota. Sans transaction, plusieurs
 * agents simultanés pouvaient lire au-delà du quota.
 * Seul `get` consomme un usage ; il n'est décompté que si la lecture réussit.
 */
export function readWithToken(
  db: Database,
  token: string,
  op: { op: 'get'; name: string } | { op: 'list' } | { op: 'whoami' },
  /** Appareil appairé par lequel la requête est arrivée (accès distant). */
  client: string | null = null,
): ItemFull | ItemSummary[] | TokenInfo {
  // Sans VMK : l'entrée est chiffrée vers la clé publique d'audit, et ancrée à
  // la prochaine opération humaine. Le jeton présenté n'est jamais consigné.
  let tokenId: string | null = null;
  const actor = (): AuditActor => ({ kind: 'token', id: tokenId, ...(client ? { client } : {}) });
  // Le nom demandé vient du porteur du jeton : borné avant d'entrer au journal.
  const requested = op.op === 'get' ? { name: clip(op.name, LIMITS.name) } : null;

  // Le balayage d'abord, dans sa propre transaction : un jeton expiré
  // perd ses clés dès sa première tentative — même si la lecture échoue ensuite,
  // ce qui annulerait une transaction commune.
  sweepTokens(db);
  try {
    return atomic(db, () => {
      const auth = authenticateToken(db, token);
      if (!auth) throw new AuthError(t('jeton invalide, expiré, révoqué ou épuisé'));
      tokenId = auth.row.id;

      const read = openTokenRead(db, auth);
      // Se renseigner sur son périmètre ne consomme pas d'usage.
      if (op.op === 'whoami') {
        const info = infoForToken(read, db);
        appendAudit(db, { actor: actor(), action: 'whoami', outcome: 'ok' });
        return info;
      }
      if (op.op === 'list') {
        const items = listForToken(read, db);
        appendAudit(db, { actor: actor(), action: 'list', outcome: 'ok', detail: `${items.length} item(s)` });
        return items;
      }

      const item = getForToken(read, db, op.name);
      if (!consumeUse(db, read.row.id)) throw new AuthError(t('jeton épuisé'));
      // Dans la transaction : une lecture réussie laisse toujours une trace.
      appendAudit(db, { actor: actor(), action: 'get', item: { id: item.id, name: item.name }, outcome: 'ok' });
      return item;
    });
  } catch (error) {
    auditQuietly(db, { actor: actor(), action: op.op, item: requested, outcome: 'denied', detail: clip(messageOf(error), 300) });
    throw error;
  }
}

/**
 * Le jeton donne-t-il accès à ce secret ? Sans rien consommer ni journaliser :
 * sert à choisir lequel de ses jetons un agent présente.
 */
export function tokenCovers(db: Database, token: string, name: string): boolean {
  try {
    const auth = authenticateToken(db, token);
    if (!auth) return false;
    const target = nameKey(name);
    return listForToken(openTokenRead(db, auth), db).some((item) => nameKey(item.name) === target);
  } catch {
    return false;
  }
}

export { revokeToken } from './db.ts';

/**
 * Rotations sur un coffre altéré : un item illisible reste en attente, sans
 * empêcher ni la révocation ni le renouvellement des autres.
 */
function rotateWhatOpens(ctx: VaultContext): void {
  enforceTokenAuth(ctx);
  for (const id of itemsNeedingRotation(ctx.db)) {
    try {
      atomic(ctx.db, () => rotateItemKey(ctx, id));
    } catch {
      /* fichier retouché : la rotation se fera une fois l'item rétabli */
    }
  }
}

/** Révocation avec la VMK en main : les clés vues par le jeton changent tout de suite. */
export function revokeAndRotate(ctx: VaultContext, id: string): boolean {
  return atomic(ctx.db, () => {
    // Les clés du jeton sont détruites même si le sceau est rompu. La rotation
    // des items suit toujours : sinon un agent remet l'ancien jeton et l'ancien
    // sceau après coup, et relit les valeurs écrites après la révocation.
    const revoked = revokeTokenRow(ctx.db, id);
    if (checkIntegrity(ctx) === 'ok') maintainKeys(ctx);
    else if (revoked) keepingSealBroken(ctx, () => rotateWhatOpens(ctx));
    return revoked;
  });
}

/**
 * Renouvelle la clé de contenu d'un item.
 *
 * La valeur courante est rechiffrée avec une clé neuve, puis réemballée pour les
 * jetons qui y ont encore droit. Un agent qui aurait gardé l'ancienne clé ne lit
 * plus aucune valeur écrite après ce point. Un item hérité (clé dérivée) passe
 * au schéma 5 au passage, historique compris.
 */
export function rotateItemKey(ctx: VaultContext, itemId: string): void {
  const stored = getStoredItem(ctx.db, itemId);
  if (!stored) {
    clearRotation(ctx.db, itemId);
    return;
  }

  const payload = openWithKey(contentKey(ctx, stored), stored.id, stored.keyWrap, stored.payload);
  const { key, wrap } = newContentKey(ctx, itemId);
  setItemKey(ctx.db, itemId, sealWithKey(key, itemId, wrap, payload), wrap);

  if (!stored.keyWrap) {
    for (const entry of listStoredVersions(ctx.db, itemId)) {
      if (entry.scheme !== 1) continue;
      const old = openVersion(ctx, entry);
      setVersionPayload(ctx.db, itemId, entry.version, sealVersion(ctx, itemId, entry.version, old), 2);
    }
  }

  // La rotation ne crée jamais de droit : elle ne ré-emballe que pour
  // un jeton authentique, vivant, dont le périmètre couvre encore l'item. Une
  // ligne token_keys injectée dans le fichier ne suffit plus.
  for (const tokenId of listTokenIdsForItem(ctx.db, itemId)) {
    const row = getToken(ctx.db, tokenId);
    if (!row || !tokenTrusted(ctx, row) || stored.deletedAt !== null || !matchesScope(withScope(ctx, row), payload)) {
      db_deleteKey(ctx, tokenId, itemId);
      continue;
    }
    const blob = wrapItemKey(scopeKeyFromVmk(ctx, row), tokenId, itemId, key);
    insertTokenKey(ctx.db, tokenId, itemId, blob, keyMac(ctx, tokenId, itemId, blob));
  }

  clearRotation(ctx.db, itemId);
}

const db_deleteKey = (ctx: VaultContext, tokenId: string, itemId: string): void => {
  ctx.db.query('DELETE FROM token_keys WHERE token_id = ? AND item_id = ?').run(tokenId, itemId);
};

/**
 * Entretien des clés, à chaque opération qui détient la VMK : jetons morts
 * balayés, rotations en attente faites, items hérités mis à niveau.
 */
// ---------------------------------------------------------------- authenticité

/*
 * État des jetons authentifié sous la VMK.
 *
 * Un agent écrit le fichier sans VMK (quota, balayage) : on ne peut pas sceller
 * toutes ses lignes. Mais il ne peut fabriquer ni étiquette de jeton, ni MAC de
 * clé emballée. Toute décision prise avec la VMK (emballer, ré-emballer) exige :
 *   - un jeton dont l'étiquette est valide (champs fixés à la création :
 *     hash, sel, clés de portée, dates) et qui est dans ses limites ;
 *   - une ligne token_keys dont le MAC est valide ;
 *   - un périmètre qui couvre l'item.
 * Le sceau d'intégrité couvre les étiquettes : remettre une ancienne ligne de
 * jeton (« ressusciter ») se voit.
 *
 * Le quota restant, lui, est décompté sans VMK : il ne peut pas être
 * authentifié. Un jeton à quota ne reçoit donc aucune clé après sa création.
 * Limite qui reste : un agent qui écrit le fichier peut remettre son compteur à
 * une valeur accordée et LIRE ce qu'il détient déjà (ses clés emballées),
 * jusqu'à l'échéance ou la révocation. Voir THREAT-MODEL.md.
 */

type AuthCtx = Pick<VaultContext, 'vmk' | 'meta'>;

const authKey = (ctx: AuthCtx): Uint8Array => hkdf(ctx.vmk, `hush/token-auth/v1:${ctx.meta.vaultId}`);
const b64 = (data: Uint8Array): string => Buffer.from(data).toString('base64');
const mac = (ctx: AuthCtx, parts: Array<string | number>): Uint8Array =>
  new Uint8Array(createHmac('sha256', authKey(ctx)).update(parts.join('\0')).digest());
const sameBytes = (a: Uint8Array | null, b: Uint8Array): boolean =>
  a !== null && a.length === b.length && timingSafeEqual(Buffer.from(a), Buffer.from(b));

/**
 * Empreinte du périmètre effectif. Seul `scope_enc` compte : les colonnes en
 * clair sont vidées à la création et ne sont jamais relues quand le périmètre
 * chiffré existe. La marque « aucun » distingue une ligne sans périmètre
 * chiffré : elle ne peut pas porter la même étiquette qu'un jeton scellé, donc
 * retirer `scope_enc` invalide le jeton au lieu de le laisser s'octroyer les
 * clés des tags qu'il aurait écrits en clair.
 */
function scopeDigest(row: TokenRow): string {
  return row.scopeEnc ? createHash('sha256').update(row.scopeEnc).digest('hex') : 'aucun';
}

const tagParts = (row: TokenRow): Array<string | number> => [
  'live',
  row.id,
  row.hash,
  b64(row.salt),
  b64(row.skVmk),
  b64(row.skToken),
  row.createdAt,
  row.expiresAt,
];

export function liveTag(ctx: AuthCtx, row: TokenRow): Uint8Array {
  return mac(ctx, [...tagParts(row), scopeDigest(row)]);
}

/**
 * Étiquette vivante d'un sceau v3, sans le périmètre. Ne sert qu'à reconnaître,
 * pendant la mise à niveau vers la v4, les jetons que l'humain avait bien créés.
 * Exportée pour les tests de migration.
 */
export const legacyLiveTagV3 = (ctx: AuthCtx, row: TokenRow): Uint8Array => mac(ctx, tagParts(row));

const deadTag = (ctx: AuthCtx, id: string): Uint8Array => mac(ctx, ['dead', id]);

export const keyMac = (ctx: AuthCtx, tokenId: string, itemId: string, blob: Uint8Array): Uint8Array =>
  mac(ctx, ['key', tokenId, itemId, b64(blob)]);

export type TokenAuthState = 'live' | 'dead' | 'invalid';

export function tokenAuthState(ctx: AuthCtx, row: TokenRow): TokenAuthState {
  if (sameBytes(row.authTag, deadTag(ctx, row.id))) return 'dead';
  return sameBytes(row.authTag, liveTag(ctx, row)) ? 'live' : 'invalid';
}

/** Un jeton à qui l'on peut, sous VMK, confier une clé. */
export const tokenTrusted = (ctx: AuthCtx, row: TokenRow): boolean =>
  row.revokedAt === null && tokenAuthState(ctx, row) === 'live' && isTokenUsable(row);

function markRotationForScope(ctx: VaultContext, row: TokenRow): void {
  let covered: DecryptedItem[];
  try {
    // Corbeille comprise : un item restauré puis modifié garderait sinon son ancienne clé.
    const scope = withScope(ctx, row);
    covered = listItems(ctx, true).filter((item) => matchesScope(scope, item.payload));
  } catch {
    // Périmètre ou item illisible (fichier retouché) : reste la liste des clés.
    return;
  }
  for (const item of covered) markRotation(ctx.db, item.id);
}

/** Jeton mort : clés détruites, items marqués pour rotation, étiquette « morte ». */
function killToken(ctx: VaultContext, row: TokenRow): void {
  markRotationForToken(ctx.db, row.id);
  // La liste de ses clés s'efface sans la VMK : ce que son périmètre couvre,
  // authentifié lui, est renouvelé aussi.
  markRotationForScope(ctx, row);
  ctx.db.query('DELETE FROM token_keys WHERE token_id = ?').run(row.id);
  ctx.db.query("UPDATE tokens SET sk_vmk = X'00', sk_token = X'00' WHERE id = ?").run(row.id);
  setTokenAuth(ctx.db, row.id, deadTag(ctx, row.id));
}

/**
 * Applique les règles ci-dessus. Renvoie true si l'état scellé a changé (une
 * étiquette passée à « morte »).
 */
function enforceTokenAuth(ctx: VaultContext): boolean {
  let changed = false;
  const trusted = new Set<string>();

  for (const row of listTokens(ctx.db)) {
    const state = tokenAuthState(ctx, row);
    if (state === 'live' && row.revokedAt === null && isTokenUsable(row) && !quotaRaised(withScope(ctx, row))) {
      trusted.add(row.id);
      continue;
    }
    if (state === 'dead') continue;
    // Expiré, épuisé, révoqué, ou modifié hors de Hush : il ne recevra plus rien.
    killToken(ctx, row);
    changed = true;
  }

  for (const key of listAllTokenKeys(ctx.db)) {
    const valid = trusted.has(key.tokenId) && sameBytes(key.mac, keyMac(ctx, key.tokenId, key.itemId, key.blob));
    if (!valid) db_deleteKey(ctx, key.tokenId, key.itemId);
  }

  return changed;
}

/**
 * Coffre antérieur au schéma 8 : étiquettes posées une fois, au premier
 * déverrouillage (confiance au premier usage), mais seulement après contrôle —
 * jeton vivant, clé d'un item non supprimé que son périmètre couvre. Une clé
 * injectée avant la mise à niveau n'est donc pas cautionnée.
 */
export function backfillTokenAuth(ctx: VaultContext): void {
  sweepTokensNow(ctx.db);
  sealPlainScopes(ctx);
  const items = new Map(listItems(ctx).map((item) => [item.id, item.payload]));
  const scopes = new Map<string, TokenRow>();

  for (const row of listTokens(ctx.db)) {
    if (row.authTag) {
      // Sceau antérieur à la v4 : l'étiquette a été calculée sans le périmètre.
      // On la repose une seule fois, ici, avant que la v4 ne la déclare
      // invalide. Une étiquette « morte » reste morte, et un scope_enc absent
      // reste absent : jamais de confiance à un périmètre en clair.
      if (row.scopeEnc && sameBytes(row.authTag, legacyLiveTagV3(ctx, row))) {
        setTokenAuth(ctx.db, row.id, liveTag(ctx, row));
      }
      continue;
    }
    if (row.revokedAt === null && isTokenUsable(row) && row.skVmk.length > 1) {
      setTokenAuth(ctx.db, row.id, liveTag(ctx, row));
      scopes.set(row.id, withScope(ctx, row));
    } else {
      killToken(ctx, row);
    }
  }

  for (const key of listAllTokenKeys(ctx.db)) {
    if (key.mac) continue;
    const scope = scopes.get(key.tokenId);
    const payload = items.get(key.itemId);
    if (scope && payload && matchesScope(scope, payload)) {
      setTokenKeyMac(ctx.db, key.tokenId, key.itemId, keyMac(ctx, key.tokenId, key.itemId, key.blob));
    } else {
      db_deleteKey(ctx, key.tokenId, key.itemId);
    }
  }
}

/**
 * Efface les lignes des jetons morts (révoqués, expirés, épuisés). Leurs clés
 * sont déjà détruites ; les rotations qu'ils laissent sont faites d'abord. Les
 * anciennes entrées du journal gardent leur identifiant, plus leur nom.
 */
export function purgeTokens(ctx: VaultContext): { removed: number; names: string[] } {
  verifyIntegrity(ctx);
  maintainKeys(ctx);
  return atomic(ctx.db, () => {
    const dead = listTokensFull(ctx).filter((row) => !isTokenUsable(row));
    for (const row of dead) {
      ctx.db.query('DELETE FROM token_keys WHERE token_id = ?').run(row.id);
      ctx.db.query('DELETE FROM tokens WHERE id = ?').run(row.id);
    }
    if (dead.length > 0) sealIntegrity(ctx);
    return { removed: dead.length, names: dead.map((row) => row.name) };
  });
}

/**
 * Jetons créés avant que le quota accordé ne soit authentifié : on le fige à ce
 * qu'il en reste, pour qu'il ne puisse plus être relevé ni effacé.
 */
function backfillQuotas(ctx: VaultContext): boolean {
  let changed = false;
  for (const raw of listTokens(ctx.db)) {
    if (!raw.scopeEnc || !tokenTrusted(ctx, raw)) continue;
    const row = withScope(ctx, raw);
    if (row.quota !== undefined) continue;
    // Déjà figé comme « inconnu » : un uses_left écrit plus tard ne compte pas.
    let meta: ScopeMeta;
    try {
      meta = JSON.parse(fromUtf8(open(scopeMetaKey(ctx), raw.scopeEnc!, aad('token-meta', raw.id)))) as ScopeMeta;
    } catch {
      continue;
    }
    if (meta.usesUnknown === true) continue;

    if (row.usesLeft === null) {
      // Sans décompte : on ne scelle pas « illimité », et on empêche qu'un
      // uses_left apparaisse ensuite pour débloquer rotate / backfill.
      row.scopeEnc = sealScope(ctx, row.id, {
        name: row.name,
        tags: row.tags,
        types: row.types,
        items: row.items,
        sensitiveOk: row.sensitiveOk === true,
        usesUnknown: true,
      });
      setTokenScope(ctx.db, row.id, row.scopeEnc);
      setTokenAuth(ctx.db, row.id, liveTag(ctx, row));
      changed = true;
      continue;
    }
    // Un décompte était encore là au premier passage : on le fige.
    row.scopeEnc = sealScope(ctx, row.id, {
      name: row.name,
      tags: row.tags,
      types: row.types,
      items: row.items,
      sensitiveOk: row.sensitiveOk === true,
      uses: row.usesLeft,
    });
    setTokenScope(ctx.db, row.id, row.scopeEnc);
    setTokenAuth(ctx.db, row.id, liveTag(ctx, row));
    changed = true;
  }
  return changed;
}

export function maintainKeys(ctx: VaultContext): number {
  return atomic(ctx.db, () => {
    sweepTokensNow(ctx.db);
    sealPlainScopes(ctx);
    const enforced = enforceTokenAuth(ctx);
    const frozen = backfillQuotas(ctx);
    backfillTokenViews(ctx);
    const ids = itemsNeedingRotation(ctx.db);
    for (const id of ids) rotateItemKey(ctx, id);
    if (ids.length > 0 || enforced || frozen) sealIntegrity(ctx);
    return ids.length;
  });
}

/**
 * Rotation : un nouveau jeton au même périmètre, l'ancien révoqué.
 * Les deux écritures sont faites dans une seule transaction, pour qu'on ne se
 * retrouve jamais avec deux jetons actifs ou aucun.
 */
export function rotateToken(ctx: VaultContext, id: string): CreatedToken {
  const row = getTokenFull(ctx, id);
  if (!row) throw new HushError(t('jeton introuvable : {id}', { id }));
  if (row.revokedAt !== null) throw new HushError(t('jeton déjà révoqué : {name}', { name: row.name }));
  if (row.usesLeft !== null && row.usesLeft <= 0) {
    throw new HushError(t('jeton épuisé : {name} — crée-en un nouveau avec « token create »', { name: row.name }));
  }

  // Le temps qui restait, pas la durée d'origine ni un plancher : renouveler un
  // jeton ne doit pas prolonger sa vie.
  const remaining = Math.floor((row.expiresAt - Date.now()) / 1000);
  if (remaining < 1) {
    throw new HushError(t("jeton trop proche de l'échéance : {name} — crée-en un nouveau avec « token create »", { name: row.name }));
  }

  // Après les refus « normaux » (épuisé, échu), pour garder leurs messages.
  // Renouveler une ligne retouchée en ferait un jeton authentique.
  if (tokenAuthState(ctx, getToken(ctx.db, id)!) !== 'live' || quotaRaised(row)) {
    throw new HushError(t('jeton modifié hors de Hush : {name} — crée-en un nouveau avec « token create »', { name: row.name }));
  }
  // Quota inconnu (jeton d'avant la 0.2.4) : il a pu être effacé dans le fichier,
  // et le renouveler donnerait un jeton illimité.
  // Quota inconnu (périmètre sans « uses », éventuellement figé usesUnknown) :
  // un uses_left écrit dans le fichier ne doit jamais débloquer le renouvellement.
  if (row.quota === undefined) {
    throw new HushError(t('nombre d’usages inconnu pour ce jeton ancien : {name} — crée-en un nouveau avec « token create »', { name: row.name }));
  }

  return ctx.db.transaction(() => {
    // Un jeton à quota ne doit pas gagner, au renouvellement, les secrets
    // ajoutés après sa création (THREAT-MODEL). createToken emballe tout le
    // périmètre courant : on retire ce que l'ancien jeton n'avait pas.
    // Les clés d'abord contrôlées : une ligne ajoutée à la main dans le fichier
    // ferait sinon passer un secret pour déjà accordé.
    verifyIntegrity(ctx);
    maintainKeys(ctx);
    const held = new Set(listTokenKeys(ctx.db, row.id).map((key) => key.itemId));
    const created = createToken(ctx, {
      name: row.name,
      tags: row.tags,
      types: row.types,
      items: row.items,
      sensitiveOk: row.sensitiveOk === true,
      ttlSeconds: Math.min(MAX_TOKEN_TTL_SECONDS, remaining),
      expiresAt: row.expiresAt,
      uses: row.usesLeft,
    });
    if (!unlimited(row)) {
      for (const key of listTokenKeys(ctx.db, created.row.id)) {
        if (held.has(key.itemId)) continue;
        deleteTokenKey(ctx.db, created.row.id, key.itemId);
        created.items -= 1;
      }
    }
    revokeAndRotate(ctx, row.id);
    return created;
  })();
}
