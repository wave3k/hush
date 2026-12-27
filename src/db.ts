// SPDX-License-Identifier: AGPL-3.0-or-later
import { t } from './i18n.ts';
import { Database } from 'bun:sqlite';
import { chmodSync, existsSync } from 'node:fs';
import { dirname } from 'node:path';
import { HushError } from './errors.ts';
import { ensureHome } from './paths.ts';
import type { KdfParams } from './crypto.ts';
import { fromUtf8, utf8 } from './crypto.ts';

export const SCHEMA_VERSION = 8;

export interface VaultMeta {
  schema: number;
  vaultId: string;
  createdAt: number;
  kdf: KdfParams;
  kdfSalt: Uint8Array;
  wrapMaster: Uint8Array;
  wrapRecovery: Uint8Array;
  /** 1 = enveloppe historique ; 2 = paramètres KDF et sel liés à l'enveloppe, sceau exigé. */
  wrapVersion: number;
}

/**
 * Bornes des paramètres Argon2id lus dans le fichier : sans elles, un fichier
 * modifié pouvait demander des gigaoctets de mémoire au déverrouillage.
 */
export const KDF_LIMITS = {
  // 1 Gio au plus : ces paramètres sont lus AVANT de vérifier le mot de
  // passe, une copie altérée ne doit pas pouvoir épuiser la mémoire.
  memoryKiB: [8 * 1024, 1024 * 1024],
  iterations: [1, 64],
  parallelism: [1, 8],
} as const;

function checkKdf(kdf: KdfParams): KdfParams {
  for (const [key, [min, max]] of Object.entries(KDF_LIMITS) as Array<[keyof KdfParams, readonly [number, number]]>) {
    const value = kdf[key];
    if (!Number.isInteger(value) || value < min || value > max) {
      throw new HushError(t('paramètre Argon2id invalide dans le coffre : {key} = {value} (attendu {min}–{max})', { key, value, min, max }));
    }
  }
  return kdf;
}

export interface StoredItem {
  id: string;
  createdAt: number;
  updatedAt: number;
  deletedAt: number | null;
  payload: Uint8Array;
  /**
   * Clé de contenu de l'item, emballée par la VMK (schéma 5). null = item
   * hérité d'un coffre plus ancien, dont la clé est dérivée de la VMK.
   */
  keyWrap: Uint8Array | null;
}

/** 1 = chiffrée avec la clé dérivée héritée ; 2 = chiffrée avec la clé d'historique. */
export type VersionScheme = 1 | 2;

export interface StoredVersion {
  itemId: string;
  version: number;
  createdAt: number;
  payload: Uint8Array;
  scheme: VersionScheme;
}

/**
 * Ouvre le coffre et le met à niveau. Un coffre écrit par un Hush plus récent
 * est refusé avant toute écriture : on ne sait pas ce qu'il faut y préserver.
 * `allowNewer` ne sert qu'à le copier de côté, sans le migrer.
 */
export function openDb(path: string, opts: { create?: boolean; allowNewer?: boolean } = {}): Database {
  const create = opts.create ?? false;

  if (!create && !existsSync(path)) {
    throw new HushError(t('aucun coffre dans {path} — lance « hush init »', { path }));
  }
  if (create) {
    ensureHome(dirname(path));
  }

  const db = new Database(path, { create });
  try {
    prepareDb(db, path, create, opts.allowNewer ?? false);
  } catch (error) {
    // Un fichier illisible doit pouvoir être renommé ensuite (Windows).
    db.close();
    throw error;
  }
  return db;
}

function prepareDb(db: Database, path: string, create: boolean, allowNewer: boolean): void {
  // Le démon et une commande ponctuelle peuvent écrire en même temps : on attend
  // le verrou au lieu d'échouer aussitôt avec SQLITE_BUSY. En premier, avant
  // même le passage en WAL, qui demande lui aussi un verrou à l'ouverture.
  db.exec('PRAGMA busy_timeout = 5000;');

  const hasMeta = db
    .query("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'meta'")
    .get();
  const found = hasMeta ? Number(getMetaText(db, 'schema') ?? 0) : 0;
  const newer = found > SCHEMA_VERSION;
  if (newer && !allowNewer) {
    throw new HushError(
      t('ce coffre vient d’une version plus récente de Hush (schéma {found}, cette version lit jusqu’au {supported}) — mets Hush à jour', {
        found,
        supported: SCHEMA_VERSION,
      }),
    );
  }

  db.exec('PRAGMA journal_mode = WAL;');
  db.exec('PRAGMA foreign_keys = ON;');

  // Le coffre chiffré n'a rien à faire lisible par les autres comptes locaux.
  // SQLite donne à -wal et -shm les droits du fichier principal ; on les
  // repose quand même, pour ceux créés par une version antérieure.
  for (const file of [path, `${path}-wal`, `${path}-shm`]) {
    try {
      if (existsSync(file)) chmodSync(file, 0o600);
    } catch {
      /* systèmes sans permissions POSIX */
    }
  }

  // Migration idempotente : les coffres créés avec un schéma plus ancien
  // doivent continuer à s'ouvrir.
  if (!newer && (create || hasMeta)) migrate(db);
}

export function createSchema(db: Database): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS meta (
      key   TEXT PRIMARY KEY,
      value BLOB NOT NULL
    );
    CREATE TABLE IF NOT EXISTS items (
      id         TEXT PRIMARY KEY,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      deleted_at INTEGER,
      key_wrap   BLOB,
      payload    BLOB NOT NULL
    );
    CREATE TABLE IF NOT EXISTS item_versions (
      item_id    TEXT NOT NULL,
      version    INTEGER NOT NULL,
      created_at INTEGER NOT NULL,
      payload    BLOB NOT NULL,
      scheme     INTEGER NOT NULL DEFAULT 2,
      PRIMARY KEY (item_id, version)
    );
    CREATE TABLE IF NOT EXISTS pending_rotations (
      item_id TEXT PRIMARY KEY
    );
    CREATE TABLE IF NOT EXISTS clients (
      id           TEXT PRIMARY KEY,
      label        TEXT NOT NULL,
      fingerprint  TEXT,
      paired_at    INTEGER NOT NULL,
      last_seen_at INTEGER
    );
    CREATE TABLE IF NOT EXISTS pairing_codes (
      hash       TEXT PRIMARY KEY,
      created_at INTEGER NOT NULL,
      expires_at INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS tokens (
      id           TEXT PRIMARY KEY,
      name         TEXT NOT NULL,
      hash         TEXT NOT NULL,
      salt         BLOB NOT NULL,
      tags         TEXT NOT NULL,
      types        TEXT NOT NULL,
      items        TEXT NOT NULL,
      sk_vmk       BLOB NOT NULL,
      sk_token     BLOB NOT NULL,
      created_at   INTEGER NOT NULL,
      expires_at   INTEGER NOT NULL,
      uses_left    INTEGER,
      last_used_at INTEGER,
      revoked_at   INTEGER,
      scope_enc    BLOB
    );
    CREATE TABLE IF NOT EXISTS token_keys (
      token_id TEXT NOT NULL,
      item_id  TEXT NOT NULL,
      blob     BLOB NOT NULL,
      PRIMARY KEY (token_id, item_id)
    );
    -- Schéma 6 : journal d'audit chaîné, entrées chiffrées vers la clé publique
    -- d'audit (voir audit.ts). Seuls le numéro et la date sont en clair.
    CREATE TABLE IF NOT EXISTS audit (
      seq     INTEGER PRIMARY KEY,
      ts      INTEGER NOT NULL,
      eph     BLOB NOT NULL,
      payload BLOB NOT NULL,
      hash    TEXT NOT NULL
    );
    -- Schéma 7 : demandes dt('accès d')agents sans jeton (serveur MCP). Ce qui est
    -- demandé, et pourquoi, est chiffré vers la clé publique d'audit ; le jeton
    -- accordé, vers la clé éphémère du demandeur (voir requests.ts).
    CREATE TABLE IF NOT EXISTS requests (
      id         TEXT PRIMARY KEY,
      created_at INTEGER NOT NULL,
      expires_at INTEGER NOT NULL,
      status     TEXT NOT NULL,
      pubkey     BLOB NOT NULL,
      body       BLOB NOT NULL,
      decided_at INTEGER,
      token_id   TEXT,
      grant_enc  BLOB
    );
    -- Secrets proposés par un agent (proposals.ts), scellés vers la clé publique
    -- d'audit. Table facultative : pas de nouveau numéro de schéma, les anciens
    -- binaires l'ignorent. « value » est effacée dès que la proposition est close.
    CREATE TABLE IF NOT EXISTS proposals (
      id         TEXT PRIMARY KEY,
      created_at INTEGER NOT NULL,
      expires_at INTEGER NOT NULL,
      status     TEXT NOT NULL,
      pubkey     BLOB NOT NULL,
      body       BLOB NOT NULL,
      value      BLOB,
      decided_at INTEGER
    );
    CREATE INDEX IF NOT EXISTS items_updated ON items(updated_at DESC);
  `);
}

/**
 * Migration idempotente : un coffre créé en v0.1 (schéma 1) doit continuer
 * à s'ouvrir. On ajoute les colonnes manquantes sans toucher aux données.
 */
/**
 * Exécute `fn` dans une transaction IMMEDIATE : le verrou d'écriture est pris
 * dès le début, donc deux processus ne peuvent pas lire le même état puis
 * écrire chacun de leur côté. Imbriquée, elle devient un SAVEPOINT.
 */
export function atomic<T>(db: Database, fn: () => T): T {
  const tx = db.transaction(fn);
  return db.inTransaction ? tx() : tx.immediate();
}

export function migrate(db: Database): void {
  createSchema(db);

  const has = (table: string, column: string): boolean =>
    (db.query(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>).some(
      (entry) => entry.name === column,
    );

  if (!has('items', 'deleted_at')) db.exec('ALTER TABLE items ADD COLUMN deleted_at INTEGER');
  // Schéma 5 : les items existants gardent leur clé dérivée (key_wrap NULL) et
  // leurs versions le schéma 1, jusqu'à leur mise à niveau au prochain
  // déverrouillage (voir maintainKeys dans tokens.ts).
  if (!has('items', 'key_wrap')) db.exec('ALTER TABLE items ADD COLUMN key_wrap BLOB');
  // le périmètre des jetons passe dans scope_enc (chiffré sous la VMK) ;
  // les colonnes en clair sont vidées à la mise à niveau (maintainKeys).
  if (!has('tokens', 'scope_enc')) db.exec('ALTER TABLE tokens ADD COLUMN scope_enc BLOB');
  // Schéma 8 : l'état des jetons et leurs clés emballées sont
  // authentifiés sous la VMK. Les jetons existants reçoivent leur étiquette au
  // prochain déverrouillage, après contrôle (voir backfillTokenAuth).
  if (!has('tokens', 'auth_tag')) db.exec('ALTER TABLE tokens ADD COLUMN auth_tag BLOB');
  // Copie du périmètre lisible par le porteur du jeton (« hush whoami »). Colonne
  // facultative : pas de nouveau numéro de schéma, les anciens binaires l'ignorent.
  if (!has('tokens', 'scope_view')) db.exec('ALTER TABLE tokens ADD COLUMN scope_view BLOB');
  if (!has('token_keys', 'mac')) db.exec('ALTER TABLE token_keys ADD COLUMN mac BLOB');
  if (!has('item_versions', 'scheme')) {
    db.exec('ALTER TABLE item_versions ADD COLUMN scheme INTEGER NOT NULL DEFAULT 1');
  }

  const version = getMetaText(db, 'schema');
  if (version !== null && Number(version) < SCHEMA_VERSION) {
    setMeta(db, 'schema', SCHEMA_VERSION);
  }
}

export function setMeta(db: Database, key: string, value: string | number | Uint8Array): void {
  const blob =
    typeof value === 'string' ? utf8(value) : typeof value === 'number' ? utf8(String(value)) : value;
  db.query(
    'INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value',
  ).run(key, blob);
}

export function getMeta(db: Database, key: string): Uint8Array | null {
  const row = db.query('SELECT value FROM meta WHERE key = ?').get(key) as
    | { value: Uint8Array }
    | null;
  return row ? new Uint8Array(row.value) : null;
}

export function getMetaText(db: Database, key: string): string | null {
  const value = getMeta(db, key);
  return value ? fromUtf8(value) : null;
}

export function readMeta(db: Database): VaultMeta {
  const schema = getMetaText(db, 'schema');
  if (!schema) {
    throw new HushError(t('ce fichier n\'est pas un coffre Hush'));
  }

  const need = (key: string): Uint8Array => {
    const value = getMeta(db, key);
    if (!value) throw new HushError(t('coffre incomplet : « {key} » manquant', { key }));
    return value;
  };
  const needText = (key: string): string => fromUtf8(need(key));

  return {
    schema: Number(schema),
    vaultId: needText('vault.id'),
    createdAt: Number(needText('vault.created_at')),
    kdf: checkKdf({
      memoryKiB: Number(needText('kdf.memory_kib')),
      iterations: Number(needText('kdf.iterations')),
      parallelism: Number(needText('kdf.parallelism')),
    }),
    kdfSalt: need('kdf.salt'),
    wrapMaster: need('wrap.master'),
    wrapRecovery: need('wrap.recovery'),
    wrapVersion: Number(getMetaText(db, 'wrap.master.v') ?? '1'),
  };
}

export function countItems(db: Database): number {
  const row = db.query('SELECT COUNT(*) AS n FROM items WHERE deleted_at IS NULL').get() as {
    n: number;
  };
  return row.n;
}

export function listStoredItems(db: Database, includeDeleted = false): StoredItem[] {
  const sql = includeDeleted
    ? 'SELECT id, created_at, updated_at, deleted_at, payload, key_wrap FROM items ORDER BY updated_at DESC'
    : 'SELECT id, created_at, updated_at, deleted_at, payload, key_wrap FROM items WHERE deleted_at IS NULL ORDER BY updated_at DESC';

  const rows = db.query(sql).all() as Array<{
    id: string;
    created_at: number;
    updated_at: number;
    deleted_at: number | null;
    payload: Uint8Array;
    key_wrap: Uint8Array | null;
  }>;

  return rows.map(toStoredItem);
}

const toStoredItem = (row: {
  id: string;
  created_at: number;
  updated_at: number;
  deleted_at: number | null;
  payload: Uint8Array;
  key_wrap: Uint8Array | null;
}): StoredItem => ({
  id: row.id,
  createdAt: row.created_at,
  updatedAt: row.updated_at,
  deletedAt: row.deleted_at,
  payload: new Uint8Array(row.payload),
  keyWrap: row.key_wrap ? new Uint8Array(row.key_wrap) : null,
});

export function insertItem(db: Database, item: StoredItem): void {
  db.query(
    'INSERT INTO items (id, created_at, updated_at, deleted_at, payload, key_wrap) VALUES (?, ?, ?, ?, ?, ?)',
  ).run(item.id, item.createdAt, item.updatedAt, item.deletedAt, item.payload, item.keyWrap);
}

export function getStoredItem(db: Database, id: string): StoredItem | null {
  const row = db
    .query('SELECT id, created_at, updated_at, deleted_at, payload, key_wrap FROM items WHERE id = ?')
    .get(id) as Parameters<typeof toStoredItem>[0] | null;

  return row ? toStoredItem(row) : null;
}

/** Nouvelle clé de contenu : le chiffré change, pas la date de modification. */
export function setItemKey(db: Database, id: string, payload: Uint8Array, keyWrap: Uint8Array): void {
  db.query('UPDATE items SET payload = ?, key_wrap = ? WHERE id = ?').run(payload, keyWrap, id);
}

/** Items dont la clé doit changer : un jeton qui la détenait a perdu l'accès. */
export function markRotation(db: Database, itemId: string): void {
  db.query('INSERT OR IGNORE INTO pending_rotations (item_id) VALUES (?)').run(itemId);
}

export function markRotationForToken(db: Database, tokenId: string): void {
  db.query('INSERT OR IGNORE INTO pending_rotations (item_id) SELECT item_id FROM token_keys WHERE token_id = ?').run(
    tokenId,
  );
}

/** Items à renouveler : rotations en attente, et items hérités sans clé propre. */
export function itemsNeedingRotation(db: Database): string[] {
  const rows = db
    .query(
      `SELECT item_id AS id FROM pending_rotations
        UNION SELECT id FROM items WHERE key_wrap IS NULL`,
    )
    .all() as Array<{ id: string }>;
  return rows.map((row) => row.id);
}

export function clearRotation(db: Database, itemId: string): void {
  db.query('DELETE FROM pending_rotations WHERE item_id = ?').run(itemId);
}

export function updateItem(db: Database, id: string, payload: Uint8Array): number {
  const now = Date.now();
  db.query('UPDATE items SET payload = ?, updated_at = ? WHERE id = ?').run(payload, now, id);
  return now;
}

export function setDeleted(db: Database, id: string, deletedAt: number | null): void {
  db.query('UPDATE items SET deleted_at = ? WHERE id = ?').run(deletedAt, id);
}

export function deleteItem(db: Database, id: string): void {
  atomic(db, () => {
    db.query('DELETE FROM token_keys WHERE item_id = ?').run(id);
    db.query('DELETE FROM pending_rotations WHERE item_id = ?').run(id);
    db.query('DELETE FROM item_versions WHERE item_id = ?').run(id);
    db.query('DELETE FROM items WHERE id = ?').run(id);
  });
}

// ---------------------------------------------------------------- versions

export function nextVersion(db: Database, itemId: string): number {
  const row = db.query('SELECT COALESCE(MAX(version), 0) AS v FROM item_versions WHERE item_id = ?').get(
    itemId,
  ) as { v: number };
  return row.v + 1;
}

export function insertVersion(
  db: Database,
  itemId: string,
  version: number,
  createdAt: number,
  payload: Uint8Array,
  scheme: VersionScheme = 2,
): void {
  db.query(
    'INSERT INTO item_versions (item_id, version, created_at, payload, scheme) VALUES (?, ?, ?, ?, ?)',
  ).run(itemId, version, createdAt, payload, scheme);
}

export function setVersionPayload(
  db: Database,
  itemId: string,
  version: number,
  payload: Uint8Array,
  scheme: VersionScheme,
): void {
  db.query('UPDATE item_versions SET payload = ?, scheme = ? WHERE item_id = ? AND version = ?').run(
    payload,
    scheme,
    itemId,
    version,
  );
}

export function listStoredVersions(db: Database, itemId: string): StoredVersion[] {
  const rows = db.query(
    'SELECT item_id, version, created_at, payload, scheme FROM item_versions WHERE item_id = ? ORDER BY version ASC',
  ).all(itemId) as Array<{
    item_id: string;
    version: number;
    created_at: number;
    payload: Uint8Array;
    scheme: number;
  }>;

  return rows.map((row) => ({
    itemId: row.item_id,
    version: row.version,
    createdAt: row.created_at,
    payload: new Uint8Array(row.payload),
    scheme: (row.scheme === 1 ? 1 : 2) as VersionScheme,
  }));
}

export function getStoredVersion(
  db: Database,
  itemId: string,
  version: number,
): StoredVersion | null {
  const row = db
    .query(
      'SELECT item_id, version, created_at, payload, scheme FROM item_versions WHERE item_id = ? AND version = ?',
    )
    .get(itemId, version) as
    | { item_id: string; version: number; created_at: number; payload: Uint8Array; scheme: number }
    | null;

  if (!row) return null;
  return {
    itemId: row.item_id,
    version: row.version,
    createdAt: row.created_at,
    payload: new Uint8Array(row.payload),
    scheme: (row.scheme === 1 ? 1 : 2) as VersionScheme,
  };
}

// ---------------------------------------------------------------- appairage

export interface ClientRow {
  id: string;
  label: string;
  fingerprint: string | null;
  pairedAt: number;
  lastSeenAt: number | null;
}

export function insertClient(db: Database, client: ClientRow): void {
  db.query(
    'INSERT INTO clients (id, label, fingerprint, paired_at, last_seen_at) VALUES (?, ?, ?, ?, ?)',
  ).run(client.id, client.label, client.fingerprint, client.pairedAt, client.lastSeenAt);
}

export function getClient(db: Database, id: string): ClientRow | null {
  const row = db
    .query('SELECT id, label, fingerprint, paired_at, last_seen_at FROM clients WHERE id = ?')
    .get(id) as
    | { id: string; label: string; fingerprint: string | null; paired_at: number; last_seen_at: number | null }
    | null;

  if (!row) return null;
  return {
    id: row.id,
    label: row.label,
    fingerprint: row.fingerprint,
    pairedAt: row.paired_at,
    lastSeenAt: row.last_seen_at,
  };
}

export function listClients(db: Database): ClientRow[] {
  const rows = db
    .query('SELECT id, label, fingerprint, paired_at, last_seen_at FROM clients ORDER BY paired_at ASC')
    .all() as Array<{
    id: string;
    label: string;
    fingerprint: string | null;
    paired_at: number;
    last_seen_at: number | null;
  }>;

  return rows.map((row) => ({
    id: row.id,
    label: row.label,
    fingerprint: row.fingerprint,
    pairedAt: row.paired_at,
    lastSeenAt: row.last_seen_at,
  }));
}

export function touchClient(db: Database, id: string): void {
  db.query('UPDATE clients SET last_seen_at = ? WHERE id = ?').run(Date.now(), id);
}

export function deleteClient(db: Database, id: string): boolean {
  const result = db.query('DELETE FROM clients WHERE id = ?').run(id);
  return result.changes > 0;
}

export function insertPairingCode(db: Database, hash: string, expiresAt: number): void {
  db.query('INSERT INTO pairing_codes (hash, created_at, expires_at) VALUES (?, ?, ?)').run(
    hash,
    Date.now(),
    expiresAt,
  );
}

/** Consomme un code : usage unique, même s'il est encore valide. */
export function consumePairingCode(db: Database, hash: string): boolean {
  // DELETE … RETURNING : lire et consommer en une seule instruction. Avant, deux
  // appairages simultanés pouvaient tous deux lire le code avant sa suppression.
  const row = db.query('DELETE FROM pairing_codes WHERE hash = ? RETURNING expires_at').get(hash) as
    | { expires_at: number }
    | null;

  db.query('DELETE FROM pairing_codes WHERE expires_at < ?').run(Date.now());

  return row !== null && row.expires_at > Date.now();
}

// ---------------------------------------------------------------- jetons

export interface TokenRow {
  id: string;
  name: string;
  hash: string;
  salt: Uint8Array;
  tags: string[];
  types: string[];
  items: string[];
  /** Lu dans le périmètre chiffré (voir `TokenScope.sensitiveOk`). */
  sensitiveOk?: boolean;
  /** Quota accordé à la création, lu dans le périmètre chiffré ; absent : jeton antérieur à ce champ. */
  quota?: number | null;
  skVmk: Uint8Array;
  skToken: Uint8Array;
  createdAt: number;
  expiresAt: number;
  usesLeft: number | null;
  lastUsedAt: number | null;
  revokedAt: number | null;
  /**
   * HMAC sous la VMK des champs fixés à la création (schéma 8). null : jeton
   * antérieur, pas encore étiqueté. Une étiquette « morte » marque un jeton
   * révoqué, expiré ou épuisé : il ne reçoit plus jamais de clé.
   */
  authTag: Uint8Array | null;
  /** Périmètre chiffré sous la clé de portée : seul le porteur du jeton et le coffre le lisent. */
  scopeView?: Uint8Array | null;
  /**
   * Nom, tags, types et items, chiffrés sous la VMK. Quand il est présent, les
   * champs en clair ci-dessus sont vides : il faut passer par withScope().
   */
  scopeEnc: Uint8Array | null;
}

interface RawTokenRow {
  id: string;
  name: string;
  hash: string;
  salt: Uint8Array;
  tags: string;
  types: string;
  items: string;
  sk_vmk: Uint8Array;
  sk_token: Uint8Array;
  created_at: number;
  expires_at: number;
  uses_left: number | null;
  last_used_at: number | null;
  revoked_at: number | null;
  scope_enc: Uint8Array | null;
  auth_tag: Uint8Array | null;
  scope_view: Uint8Array | null;
}

const parseList = (value: string): string[] => {
  try {
    const parsed = JSON.parse(value);
    return Array.isArray(parsed) ? parsed.map(String) : [];
  } catch {
    return [];
  }
};

const toTokenRow = (row: RawTokenRow): TokenRow => ({
  id: row.id,
  name: row.name,
  hash: row.hash,
  salt: new Uint8Array(row.salt),
  tags: parseList(row.tags),
  types: parseList(row.types),
  items: parseList(row.items),
  skVmk: new Uint8Array(row.sk_vmk),
  skToken: new Uint8Array(row.sk_token),
  createdAt: row.created_at,
  expiresAt: row.expires_at,
  usesLeft: row.uses_left,
  lastUsedAt: row.last_used_at,
  revokedAt: row.revoked_at,
  scopeEnc: row.scope_enc ? new Uint8Array(row.scope_enc) : null,
  authTag: row.auth_tag ? new Uint8Array(row.auth_tag) : null,
  scopeView: row.scope_view ? new Uint8Array(row.scope_view) : null,
});

export function insertToken(db: Database, token: TokenRow): void {
  db.query(
    `INSERT INTO tokens
      (id, name, hash, salt, tags, types, items, sk_vmk, sk_token,
       created_at, expires_at, uses_left, last_used_at, revoked_at, scope_enc, auth_tag, scope_view)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    token.id,
    token.name,
    token.hash,
    token.salt,
    JSON.stringify(token.tags),
    JSON.stringify(token.types),
    JSON.stringify(token.items),
    token.skVmk,
    token.skToken,
    token.createdAt,
    token.expiresAt,
    token.usesLeft,
    token.lastUsedAt,
    token.revokedAt,
    token.scopeEnc,
    token.authTag,
    token.scopeView ?? null,
  );
}

export function setTokenView(db: Database, id: string, view: Uint8Array): void {
  db.query('UPDATE tokens SET scope_view = ? WHERE id = ?').run(view, id);
}

/** Étiquette d'authenticité d'un jeton (calculée sous la VMK, voir tokens.ts). */
export function setTokenAuth(db: Database, id: string, tag: Uint8Array): void {
  db.query('UPDATE tokens SET auth_tag = ? WHERE id = ?').run(tag, id);
}

/** Chiffre le périmètre et efface sa copie en clair. */
export function setTokenScope(db: Database, id: string, scopeEnc: Uint8Array): void {
  db.query(
    "UPDATE tokens SET scope_enc = ?, name = '', tags = '[]', types = '[]', items = '[]' WHERE id = ?",
  ).run(scopeEnc, id);
}

export function listTokens(db: Database): TokenRow[] {
  const rows = db.query('SELECT * FROM tokens ORDER BY created_at DESC').all() as RawTokenRow[];
  return rows.map(toTokenRow);
}

export function getToken(db: Database, id: string): TokenRow | null {
  const row = db.query('SELECT * FROM tokens WHERE id = ?').get(id) as RawTokenRow | null;
  return row ? toTokenRow(row) : null;
}

export function revokeToken(db: Database, id: string): boolean {
  return atomic(db, () => {
    const result = db
      .query('UPDATE tokens SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL')
      .run(Date.now(), id);
    // Révocation = destruction des clés : le jeton ne peut plus rien déballer.
    // Et les clés de contenu qu'il a pu voir devront changer.
    markRotationForToken(db, id);
    db.query('DELETE FROM token_keys WHERE token_id = ?').run(id);
    db.query("UPDATE tokens SET sk_vmk = X'00', sk_token = X'00' WHERE id = ?").run(id);
    return result.changes > 0;
  });
}

/**
 * Décompte un usage, seulement s'il en reste. Renvoie false si le quota est
 * déjà épuisé : la lecture doit alors être refusée.
 */
export function consumeUse(db: Database, id: string): boolean {
  const result = db
    .query(
      `UPDATE tokens
          SET uses_left = CASE WHEN uses_left IS NULL THEN NULL ELSE uses_left - 1 END,
              last_used_at = ?
        WHERE id = ? AND revoked_at IS NULL AND (uses_left IS NULL OR uses_left > 0)`,
    )
    .run(Date.now(), id);
  return result.changes > 0;
}

/** `mac` : authenticité de la ligne sous la VMK. Sans lui, la ligne est rejetée à la maintenance. */
export function insertTokenKey(
  db: Database,
  tokenId: string,
  itemId: string,
  blob: Uint8Array,
  mac: Uint8Array | null = null,
): void {
  db.query(
    'INSERT INTO token_keys (token_id, item_id, blob, mac) VALUES (?, ?, ?, ?) ON CONFLICT(token_id, item_id) DO UPDATE SET blob = excluded.blob, mac = excluded.mac',
  ).run(tokenId, itemId, blob, mac);
}

export interface TokenKeyRow {
  tokenId: string;
  itemId: string;
  blob: Uint8Array;
  mac: Uint8Array | null;
}

export function listAllTokenKeys(db: Database): TokenKeyRow[] {
  const rows = db.query('SELECT token_id, item_id, blob, mac FROM token_keys').all() as Array<{
    token_id: string;
    item_id: string;
    blob: Uint8Array;
    mac: Uint8Array | null;
  }>;
  return rows.map((row) => ({
    tokenId: row.token_id,
    itemId: row.item_id,
    blob: new Uint8Array(row.blob),
    mac: row.mac ? new Uint8Array(row.mac) : null,
  }));
}

export function setTokenKeyMac(db: Database, tokenId: string, itemId: string, mac: Uint8Array): void {
  db.query('UPDATE token_keys SET mac = ? WHERE token_id = ? AND item_id = ?').run(mac, tokenId, itemId);
}

export function getTokenKey(db: Database, tokenId: string, itemId: string): Uint8Array | null {
  const row = db.query('SELECT blob FROM token_keys WHERE token_id = ? AND item_id = ?').get(
    tokenId,
    itemId,
  ) as { blob: Uint8Array } | null;
  return row ? new Uint8Array(row.blob) : null;
}

export function listTokenKeys(
  db: Database,
  tokenId: string,
): Array<{ itemId: string; blob: Uint8Array }> {
  const rows = db.query('SELECT item_id, blob FROM token_keys WHERE token_id = ?').all(tokenId) as Array<{
    item_id: string;
    blob: Uint8Array;
  }>;
  return rows.map((row) => ({ itemId: row.item_id, blob: new Uint8Array(row.blob) }));
}

export function deleteTokenKey(db: Database, tokenId: string, itemId: string): void {
  db.query('DELETE FROM token_keys WHERE token_id = ? AND item_id = ?').run(tokenId, itemId);
  markRotation(db, itemId);
}

export function listTokenIdsForItem(db: Database, itemId: string): string[] {
  const rows = db.query('SELECT token_id FROM token_keys WHERE item_id = ?').all(itemId) as Array<{
    token_id: string;
  }>;
  return rows.map((row) => row.token_id);
}

export function deleteTokenKeysForItem(db: Database, itemId: string): void {
  db.query('DELETE FROM token_keys WHERE item_id = ?').run(itemId);
}
