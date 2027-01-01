// SPDX-License-Identifier: AGPL-3.0-or-later
import { t } from './i18n.ts';
import type { Database } from 'bun:sqlite';
import {
  createHash,
  createHmac,
  createPrivateKey,
  createPublicKey,
  diffieHellman,
  generateKeyPairSync,
  timingSafeEqual,
  type KeyObject,
} from 'node:crypto';
import { fromUtf8, hkdf, open, seal, utf8 } from './crypto.ts';
import { atomic, getClient, getMeta, getMetaText, setMeta } from './db.ts';
import { AuthError, HushError } from './errors.ts';
import { checkIntegrity, sealIntegrity } from './integrity.ts';

/*
 * Journal d'audit
 *
 * Qui a fait quoi, sur quel secret, quand, et si c'est passé. Les écrivains n'ont
 * pas tous la VMK : un agent lit avec son jeton, une tentative ratée n'a rien
 * déverrouillé. Chaque entrée est donc chiffrée vers une clé publique d'audit
 * (X25519, boîte scellée) ; la clé privée, elle, est emballée sous la VMK.
 * Écrire ne demande que la clé publique ; lire demande le coffre ouvert.
 *
 *   entrée n : seq, ts (en clair), clé éphémère, chiffré, hash
 *   hash n   = SHA-256(seq ‖ ts ‖ hash n-1 ‖ clé éphémère ‖ chiffré)
 *   ancre    = HMAC_VMK(seq ‖ hash ‖ clé publique), posée par chaque
 *              opération qui détient la VMK, après contrôle de l'ancre précédente
 *
 * Ce que la chaîne et l'ancre détectent : une entrée ancrée modifiée, supprimée,
 * insérée ou permutée, le journal tronqué sous l'ancre, la clé publique
 * remplacée. Ce qu'elles ne peuvent pas détecter : les entrées postérieures à la
 * dernière ancre (écrites par un agent ou une tentative ratée) supprimées ou
 * ajoutées par quelqu'un qui peut écrire le fichier — n'importe qui peut chiffrer
 * vers la clé publique. Elles sont ancrées à la prochaine opération humaine.
 *
 * Volontairement hors journal : `list` par un humain (la TUI liste à chaque
 * rafraîchissement), les lectures de statut, et les actions `reveal`/`copy` de
 * la TUI : la valeur a déjà été lue et consignée par `get` à l'ouverture du
 * détail. Les valeurs des secrets n'y entrent jamais : seulement des noms et
 * des identifiants.
 */

export type AuditActor =
  /** Mot de passe saisi sur la machine du coffre (commande ponctuelle, TUI). */
  | { kind: 'local' }
  /** Session du démon : empreinte courte du jeton de session. */
  | { kind: 'session'; id: string }
  /** Appareil appairé, par SSH, mot de passe à chaque requête. */
  | { kind: 'remote'; client: string | null; label?: string | null }
  /** Jeton d'agent ; id null si le jeton présenté n'a pas été reconnu. */
  | { kind: 'token'; id: string | null; client?: string | null }
  /** Agent sans jeton (serveur MCP) : il demande, l'humain décide. */
  | { kind: 'agent'; label: string };

export type AuditOutcome = 'ok' | 'denied' | 'error';

export interface AuditEvent {
  actor: AuditActor;
  action: string;
  item?: { id?: string; name?: string } | null;
  outcome: AuditOutcome;
  detail?: string | null;
}

export interface AuditEntry extends AuditEvent {
  seq: number;
  ts: number;
  /** Rempli à la lecture : nom du jeton, libellé de l'appareil. */
  actor_label?: string;
}

export type AuditState = 'ok' | 'altéré' | 'absent';

export interface AuditReport {
  state: AuditState;
  total: number;
  /** Nombre d'entrées couvertes par l'ancre. */
  anchored: number;
  /** Numéro de la dernière. Absent d'un serveur plus ancien, où `anchored` le donnait. */
  anchor_seq?: number;
  /** Entrées écrites depuis, sans authentification. */
  unanchored: number;
  problems: string[];
  entries: AuditEntry[];
}

export interface AuditFilter {
  limit?: number;
  action?: string | null;
  item?: string | null;
  actor?: AuditActor['kind'] | null;
  outcome?: AuditOutcome | null;
}

interface AuditKeyCtx {
  db: Database;
  vmk: Uint8Array;
  meta: { vaultId: string };
}

const GENESIS = '0'.repeat(64);
const KEY_AAD = utf8('hush/audit-key/v1');

const privKek = (ctx: AuditKeyCtx): Uint8Array => hkdf(ctx.vmk, `hush/audit-key/v1:${ctx.meta.vaultId}`);
const anchorKey = (ctx: AuditKeyCtx): Uint8Array => hkdf(ctx.vmk, `hush/audit-anchor/v1:${ctx.meta.vaultId}`);
const entryAad = (vaultId: string, seq: number, ts: number): Uint8Array =>
  utf8(`hush/audit/v1:${vaultId}:${seq}:${ts}`);
const entryKey = (shared: Uint8Array, vaultId: string, eph: Uint8Array, pub: Uint8Array): Uint8Array =>
  hkdf(shared, `hush/audit/v1:${vaultId}`, Buffer.concat([eph, pub]));

const rawPublic = (key: KeyObject): Buffer =>
  Buffer.from((key.export({ format: 'jwk' }) as { x: string }).x, 'base64url');

const publicKeyObject = (raw: Uint8Array): KeyObject =>
  createPublicKey({ key: { kty: 'OKP', crv: 'X25519', x: Buffer.from(raw).toString('base64url') }, format: 'jwk' });

export function chainHash(prev: string, seq: number, ts: number, eph: Uint8Array, payload: Uint8Array): string {
  return createHash('sha256')
    .update(`hush/audit/v1\0${seq}\0${ts}\0${prev}\0`)
    .update(eph)
    .update(payload)
    .digest('hex');
}

interface Row {
  seq: number;
  ts: number;
  eph: Uint8Array;
  payload: Uint8Array;
  hash: string;
}

function head(db: Database): { seq: number; hash: string } {
  const row = db.query('SELECT seq, hash FROM audit ORDER BY seq DESC LIMIT 1').get() as
    | { seq: number; hash: string }
    | null;
  return row ?? { seq: 0, hash: GENESIS };
}

function hashAt(db: Database, seq: number): string | null {
  if (seq === 0) return GENESIS;
  const row = db.query('SELECT hash FROM audit WHERE seq = ?').get(seq) as { hash: string } | null;
  return row?.hash ?? null;
}

// ---------------------------------------------------------------- clé

/**
 * Crée la paire de clés d'audit si le coffre n'en a pas (coffre neuf, ou
 * antérieur au journal). Appelée à chaque déverrouillage : coût nul ensuite.
 */
export function ensureAuditKey(ctx: AuditKeyCtx): boolean {
  if (getMeta(ctx.db, 'audit.pub')) return false;
  return atomic(ctx.db, () => {
    if (getMeta(ctx.db, 'audit.pub')) return false;
    const pair = generateKeyPairSync('x25519');
    const jwk = pair.privateKey.export({ format: 'jwk' }) as { x: string; d: string };
    setMeta(ctx.db, 'audit.pub', Buffer.from(jwk.x, 'base64url'));
    setMeta(ctx.db, 'audit.key', seal(privKek(ctx), utf8(JSON.stringify({ x: jwk.x, d: jwk.d })), KEY_AAD));
    writeAnchor(ctx, head(ctx.db).seq);
    return true;
  });
}

/**
 * Remet la clé publique qui va avec la clé privée, seule des deux à être
 * authentifiée. À appeler avant de sceller un état où elle n'était pas couverte
 * (mise à niveau, « doctor --reseal ») : une clé remplacée deviendrait légitime.
 * Renvoie true si elle avait été remplacée.
 */
export function restoreAuditPublicKey(ctx: AuditKeyCtx): boolean {
  const current = getMeta(ctx.db, 'audit.pub');
  let expected: Buffer;
  try {
    expected = Buffer.from(privateKey(ctx).x, 'base64url');
  } catch {
    // Clé privée absente ou illisible : aucune clé publique n'est digne de
    // confiance, on en crée une paire. L'ancien journal reste signalé illisible.
    ctx.db.query("DELETE FROM meta WHERE key = 'audit.pub'").run();
    ensureAuditKey(ctx);
    return current !== null;
  }
  if (current && expected.equals(Buffer.from(current))) return false;
  setMeta(ctx.db, 'audit.pub', expected);
  return true;
}

/**
 * Clé publique d'audit : sert aussi à chiffrer ce qu'un agent sans VMK doit
 * transmettre à l'humain (demandes d'accès). null tant que le coffre n'a pas
 * été déverrouillé depuis l'arrivée du journal.
 */
export const auditPublicKey = (db: Database): Uint8Array | null => getMeta(db, 'audit.pub');

/** Clé privée d'audit, pour qui détient la VMK. */
export function auditPrivateKey(ctx: AuditKeyCtx): KeyObject {
  return privateKey(ctx).key;
}

function privateKey(ctx: AuditKeyCtx): { key: KeyObject; x: string } {
  const wrapped = getMeta(ctx.db, 'audit.key');
  if (!wrapped) throw new AuthError(t('clé d\'audit absente'));
  const jwk = JSON.parse(fromUtf8(open(privKek(ctx), wrapped, KEY_AAD))) as { x: string; d: string };
  return { key: createPrivateKey({ key: { kty: 'OKP', crv: 'X25519', x: jwk.x, d: jwk.d }, format: 'jwk' }), x: jwk.x };
}

// ---------------------------------------------------------------- ancre

function anchorMac(ctx: AuditKeyCtx, seq: number, hash: string, pub: Uint8Array): Buffer {
  return createHmac('sha256', anchorKey(ctx))
    .update(`${seq}\0${hash}\0${Buffer.from(pub).toString('base64url')}`)
    .digest();
}

function writeAnchor(ctx: AuditKeyCtx, seq: number): void {
  const pub = getMeta(ctx.db, 'audit.pub');
  const hash = hashAt(ctx.db, seq);
  if (!pub || hash === null) return;
  setMeta(ctx.db, 'audit.anchor.seq', seq);
  setMeta(ctx.db, 'audit.anchor', anchorMac(ctx, seq, hash, pub).toString('hex'));
}

// ---------------------------------------------------------------- rétention

/**
 * Rétention du journal.
 *
 * Le problème : le journal est append-only et grossit indéfiniment. Mais il est
 * **chaîné** (chaque entrée hache la précédente) et **ancré** (un HMAC sous la
 * VMK sur le dernier hash). Supprimer les vieilles entrées casserait les deux :
 * la chaîne n'aurait plus de maillon de départ, et l'ancre pointerait sur une
 * entrée disparue. `doctor` verrait un journal « altéré » — à raison.
 *
 * La conception retenue : un **point de reprise** (« base ») authentifié.
 *
 *   base = { seq, hash, ts, savedAt }
 *
 * - `seq` et `hash` sont ceux de la **dernière entrée supprimée**. La nouvelle
 *   tête de chaîne doit donc être `seq + 1`, et son `hash` doit découler de
 *   `hash`. La chaîne reste vérifiable à partir de là, comme si l'entrée `seq`
 *   était toujours le maillon précédent.
 * - `base` est protégé par un HMAC sous la VMK (`retentionKey`), il ne peut donc
 *   pas être déplacé par un agent sans que `doctor` le voie.
 * - `seq` continue d'augmenter : les trous ne sont pas permis dans la partie
 *   conservée, et l'historique d'avant est prouvé par l'archive.
 *
 * L'archive est écrite **avant** la purge, et relue. Si l'écriture ou la
 * relecture échoue, rien n'est supprimé. La suppression est la conséquence de
 * l'archivage, jamais l'inverse.
 */

export interface AuditBase {
  /** Numéro de la dernière entrée archivée puis supprimée. */
  seq: number;
  /** Hash de cette entrée : le maillon auquel la tête conservée se raccroche. */
  hash: string;
  /** Date de l'entrée `seq`. */
  ts: number;
  /** Date de la purge, pour l'audit humain. */
  savedAt: number;
}

const BASE_SEQ = 'audit.base.seq';
const BASE_HASH = 'audit.base.hash';
const BASE_TS = 'audit.base.ts';
const BASE_SAVED = 'audit.base.saved_at';
const BASE_MAC = 'audit.base.mac';

const retentionKey = (ctx: AuditKeyCtx): Uint8Array => hkdf(ctx.vmk, `hush/audit-base/v1:${ctx.meta.vaultId}`);

function baseMac(ctx: AuditKeyCtx, base: AuditBase): Buffer {
  return createHmac('sha256', retentionKey(ctx))
    .update(`${base.seq}\0${base.hash}\0${base.ts}\0${base.savedAt}`)
    .digest();
}

/** Le point de reprise, s'il existe et s'authentifie. */
export function readAuditBase(ctx: AuditKeyCtx): { base: AuditBase | null; problem?: string } {
  const seqText = getMetaText(ctx.db, BASE_SEQ);
  if (seqText === null) return { base: null };

  const hash = getMetaText(ctx.db, BASE_HASH);
  const tsText = getMetaText(ctx.db, BASE_TS);
  const savedText = getMetaText(ctx.db, BASE_SAVED);
  const stored = getMetaText(ctx.db, BASE_MAC);
  if (hash === null || tsText === null || savedText === null || stored === null) {
    return { base: null, problem: t('le point de reprise du journal est incomplet') };
  }

  const base: AuditBase = {
    seq: Number(seqText),
    hash,
    ts: Number(tsText),
    savedAt: Number(savedText),
  };
  if (![base.seq, base.ts, base.savedAt].every(Number.isFinite)) {
    return { base: null, problem: t('le point de reprise du journal est illisible') };
  }

  const expected = Buffer.from(stored, 'hex');
  const actual = baseMac(ctx, base);
  if (expected.length !== actual.length || !timingSafeEqual(expected, actual)) {
    return { base: null, problem: t('le point de reprise du journal ne correspond pas à son empreinte') };
  }
  return { base };
}

/** Origine de la partie conservée : le point de reprise, ou la genèse. */
function chainOrigin(ctx: AuditKeyCtx): { seq: number; hash: string } | null {
  const { base, problem } = readAuditBase(ctx);
  if (problem) return null;
  return base ? { seq: base.seq, hash: base.hash } : { seq: 0, hash: GENESIS };
}

export interface RetentionPlan {
  /** Entrées à archiver puis supprimer. */
  remove: Row[];
  /** Base qui sera posée après la purge. */
  base: AuditBase | null;
  /** Entrées conservées. */
  keep: number;
  /** Raison de ne rien faire, le cas échéant. */
  skip?: string;
}

/**
 * Calcule ce qui peut partir, sans rien modifier. Sépare la décision de l'effet,
 * pour que la CLI puisse montrer le plan et demander confirmation.
 */
export function planRetention(ctx: AuditKeyCtx, keepDays: number, now = Date.now()): RetentionPlan {
  if (!Number.isInteger(keepDays) || keepDays < 1) {
    throw new HushError(t('--keep-days doit être un entier ≥ 1'));
  }
  const rows = ctx.db.query('SELECT seq, ts, eph, payload, hash FROM audit ORDER BY seq').all() as Row[];
  const total = rows.length;
  if (total === 0) return { remove: [], base: null, keep: 0, skip: t('journal vide') };

  // Purger repose l'ancre : sur un journal altéré, cela effacerait la preuve.
  if (readAudit(ctx, { limit: 1 }).state === 'altéré') {
    return { remove: [], base: null, keep: total, skip: t('journal altéré : rien n’est purgé (voir « hush doctor »)') };
  }

  const cutoff = now - keepDays * 86_400_000;
  // Le début continu du journal, jusqu'à la première entrée à garder : une date
  // ne fait pas l'ordre (horloge qui recule, entrée antidatée par un agent).
  // Et jamais la dernière : le journal doit garder une tête.
  const firstKept = rows.findIndex((row) => row.ts >= cutoff);
  const removable = rows.slice(0, firstKept === -1 ? total - 1 : firstKept);
  if (removable.length === 0) return { remove: [], base: null, keep: total, skip: t('rien à purger') };

  const lastGone = removable[removable.length - 1]!;
  const existing = readAuditBase(ctx);
  if (existing.problem) {
    // Un point de reprise illisible : on ne l'écrase pas, on le signale.
    return { remove: [], base: null, keep: total, skip: existing.problem };
  }

  return {
    remove: removable,
    base: { seq: lastGone.seq, hash: lastGone.hash, ts: lastGone.ts, savedAt: now },
    keep: total - removable.length,
  };
}

/** Pose (ou remplace) le point de reprise. À appeler dans la même transaction que la purge. */
export function writeAuditBase(ctx: AuditKeyCtx, base: AuditBase): void {
  setMeta(ctx.db, BASE_SEQ, base.seq);
  setMeta(ctx.db, BASE_HASH, base.hash);
  setMeta(ctx.db, BASE_TS, base.ts);
  setMeta(ctx.db, BASE_SAVED, base.savedAt);
  setMeta(ctx.db, BASE_MAC, baseMac(ctx, base).toString('hex'));
}

/** Supprime les entrées du plan et pose le point de reprise, dans une transaction. */
export function applyRetention(ctx: AuditKeyCtx, plan: RetentionPlan, actor: AuditActor): number {
  if (plan.remove.length === 0 || !plan.base) return 0;
  const base = plan.base;
  return atomic(ctx.db, () => {
    for (const row of plan.remove) {
      ctx.db.query('DELETE FROM audit WHERE seq = ?').run(row.seq);
    }
    writeAuditBase(ctx, base);
    // L'ancre doit pointer sur la nouvelle tête, sinon `doctor` verrait un
    // journal tronqué sous l'ancre — ce qui est précisément le symptôme d'une
    // vraie altération. Elle est dans le sceau : on le repose s'il était intact,
    // sinon l'entrée qui suit prendrait ce changement pour une altération.
    const sealCtx = { db: ctx.db, vmk: ctx.vmk, meta: { vaultId: ctx.meta.vaultId, wrapVersion: 2 } };
    const intact = checkIntegrity(sealCtx) === 'ok';
    writeAnchor(ctx, head(ctx.db).seq);
    if (intact) sealIntegrity(sealCtx);
    appendAudit(
      ctx.db,
      {
        actor,
        action: 'audit.retention',
        outcome: 'ok',
        detail: `${plan.remove.length} ${plan.remove.length === 1
          ? t('entrée archivée puis purgée jusqu’à')
          : t('entrées archivées puis purgées jusqu’à')} ${base.seq}`,
      },
      ctx,
    );
    return plan.remove.length;
  });
}

/**
 * Exporte les entrées en clair (JSON) pour les archiver hors du coffre.
 *
 * C'est un export **déchiffré** : il contient qui a lu quoi. Il est donc écrit en
 * 0600 et la commande prévient. Un export chiffré serait plus sûr mais
 * inutilisable sans la VMK ; l'archivage a justement pour but de survivre à la
 * perte du coffre.
 */
export interface AuditExport {
  vault_id: string;
  exported_at: number;
  /** Nombre d'entrées dans l'archive. */
  entries: number;
  /** Point de reprise posé après purge, si l'export en précède une. */
  base: AuditBase | null;
  rows: Array<AuditEntry & { seq: number; ts: number }>;
}

/** Déchiffre des lignes précises (celles du plan de rétention). */
export function decryptRows(ctx: AuditKeyCtx, rows: Row[]): Array<AuditEntry & { seq: number; ts: number }> {
  const pub = getMeta(ctx.db, 'audit.pub');
  if (!pub) throw new HushError(t('la clé publique d\'audit a disparu'));
  const priv = privateKey(ctx);
  const vaultId = ctx.meta.vaultId;
  const out: Array<AuditEntry & { seq: number; ts: number }> = [];
  for (const row of rows) {
    const shared = new Uint8Array(diffieHellman({ privateKey: priv.key, publicKey: publicKeyObject(row.eph) }));
    const plain = open(entryKey(shared, vaultId, row.eph, pub), row.payload, entryAad(vaultId, row.seq, row.ts));
    shared.fill(0);
    const body = JSON.parse(fromUtf8(plain)) as AuditEvent;
    out.push({
      seq: row.seq,
      ts: row.ts,
      actor: body.actor,
      action: body.action,
      item: body.item,
      outcome: body.outcome,
      detail: body.detail,
    });
  }
  return out;
}

/** L'ancre posée en dernier couvre-t-elle toujours la même chaîne ? */function anchorValid(ctx: AuditKeyCtx): { ok: boolean; seq: number; problem?: string } {
  const seqText = getMetaText(ctx.db, 'audit.anchor.seq');
  const stored = getMetaText(ctx.db, 'audit.anchor');
  const pub = getMeta(ctx.db, 'audit.pub');
  if (seqText === null || stored === null || !pub) {
    return { ok: false, seq: 0, problem: t('l\'ancre du journal a disparu') };
  }
  const seq = Number(seqText);
  const hash = hashAt(ctx.db, seq);
  if (hash === null) return { ok: false, seq, problem: t('le journal a été tronqué sous l’ancre (entrée {seq} absente)', { seq }) };
  const expected = Buffer.from(stored, 'hex');
  const actual = anchorMac(ctx, seq, hash, pub);
  if (expected.length !== actual.length || !timingSafeEqual(expected, actual)) {
    return { ok: false, seq, problem: t('les entrées ancrées ou la clé publique ne correspondent plus à l’ancre') };
  }
  return { ok: true, seq };
}

/** Vérifie les liens de la chaîne après `fromSeq`. */
function verifyLinks(
  db: Database,
  fromSeq: number,
  fromHash: string,
  /** Point de reprise de la partie conservée ; `null` pour ne pas le contrôler. */
  origin: number | null = null,
): { ok: boolean; problem?: string } {
  let prevSeq = fromSeq;
  let prevHash = fromHash;
  const rows = db.query('SELECT seq, ts, eph, payload, hash FROM audit WHERE seq > ? ORDER BY seq').all(fromSeq) as Row[];
  // Après une purge, la première entrée conservée doit suivre immédiatement le
  // point de reprise : un trou entre les deux est le symptôme d'une suppression
  // hors de Hush.
  if (origin !== null && rows.length > 0 && rows[0]!.seq !== origin + 1) {
    return { ok: false, problem: t('entrées {v} à {v2} manquantes', { v: origin + 1, v2: rows[0]!.seq - 1 }) };
  }
  for (const row of rows) {
    if (row.seq !== prevSeq + 1) return { ok: false, problem: t('entrées {v} à {v2} manquantes', { v: prevSeq + 1, v2: row.seq - 1 }) };
    if (chainHash(prevHash, row.seq, row.ts, row.eph, row.payload) !== row.hash) {
      return { ok: false, problem: t('entrée {seq} modifiée (chaîne rompue)', { seq: row.seq }) };
    }
    prevSeq = row.seq;
    prevHash = row.hash;
  }
  return { ok: true };
}

/**
 * Avance l'ancre jusqut('à la tête du journal. Ne le fait que si l')ancre actuelle
 * et la chaîne qui suit sont intactes : on ne cautionne pas un journal altéré,
 * on le laisse en l'état pour que « doctor » le signale.
 */
function refreshAnchor(ctx: AuditKeyCtx): boolean {
  const current = anchorValid(ctx);
  if (!current.ok) return false;
  if (!verifyLinks(ctx.db, current.seq, hashAt(ctx.db, current.seq)!).ok) return false;
  writeAnchor(ctx, head(ctx.db).seq);
  return true;
}

// ---------------------------------------------------------------- écriture

/**
 * Ajoute une entrée. `anchor` : contexte qui détient la VMK, pour ancrer la
 * chaîne dans la même transaction. Sans clé publique (coffre antérieur au
 * journal, pas encore rouvert), rien n'est écrit.
 *
 * `at` existe pour les tests de rétention et pour un futur import : la date fait
 * partie de l'AAD, donc une entrée antidatée après coup est indéchiffrable — il
 * faut la créer avec la bonne date.
 */
export function appendAudit(db: Database, event: AuditEvent, anchor?: AuditKeyCtx, at = Date.now()): boolean {
  return atomic(db, () => {
    const pub = getMeta(db, 'audit.pub');
    const vaultId = getMetaText(db, 'vault.id');
    if (!pub || !vaultId) return false;

    const last = head(db);
    const seq = last.seq + 1;
    const ts = at;

    const eph = generateKeyPairSync('x25519');
    const ephPub = rawPublic(eph.publicKey);
    const shared = new Uint8Array(diffieHellman({ privateKey: eph.privateKey, publicKey: publicKeyObject(pub) }));
    const body = { v: 1, ...event, item: event.item ?? null, detail: event.detail ?? null };
    const payload = seal(entryKey(shared, vaultId, ephPub, pub), utf8(JSON.stringify(body)), entryAad(vaultId, seq, ts));
    shared.fill(0);

    db.query('INSERT INTO audit (seq, ts, eph, payload, hash) VALUES (?, ?, ?, ?, ?)').run(
      seq,
      ts,
      ephPub,
      payload,
      chainHash(last.hash, seq, ts, ephPub, payload),
    );

    if (anchor) {
      // v6+ : l'ancre est dans le sceau. On ne rescelle que si le coffre était
      // intact avant d'avancer l'ancre — sinon un refus (proposition, etc.)
      // blanchirait un fichier modifié hors de Hush.
      const integrityCtx = {
        db: anchor.db,
        vmk: anchor.vmk,
        meta: { vaultId: anchor.meta.vaultId, wrapVersion: 2 },
      };
      const intact = checkIntegrity(integrityCtx) === 'ok';
      refreshAnchor(anchor);
      if (intact) sealIntegrity(integrityCtx);
    }
    return true;
  });
}

/**
 * Pour les échecs : l'entrée ne doit jamais masquer l'erreur d'origine. Une
 * écriture impossible (disque plein, verrou) est ignorée.
 */
export function auditQuietly(db: Database | null | undefined, event: AuditEvent, anchor?: AuditKeyCtx): void {
  if (!db) return;
  try {
    appendAudit(db, event, anchor);
  } catch {
    /* le journal ne doit pas changer l'erreur rendue */
  }
}

export const outcomeOf = (error: unknown): AuditOutcome => (error instanceof AuthError ? 'denied' : 'error');
export const messageOf = (error: unknown): string => (error instanceof Error ? error.message : String(error));

// ---------------------------------------------------------------- lecture

/**
 * Vérifie et déchiffre le journal. Ne lève pas pour un journal altéré : l'état
 * et les problèmes sont dans le rapport, les entrées lisibles aussi.
 */
export function readAudit(ctx: AuditKeyCtx, filter: AuditFilter = {}): AuditReport {
  const db = ctx.db;
  const pub = getMeta(db, 'audit.pub');
  const rows = db.query('SELECT seq, ts, eph, payload, hash FROM audit ORDER BY seq').all() as Row[];
  if (!pub) {
    return { state: rows.length ? 'altéré' : 'absent', total: rows.length, anchored: 0, unanchored: rows.length, problems: rows.length ? [t('la clé publique d\'audit a disparu')] : [], entries: [] };
  }

  const problems: string[] = [];
  const vaultId = ctx.meta.vaultId;

  let key: KeyObject | null = null;
  try {
    const priv = privateKey(ctx);
    key = priv.key;
    if (priv.x !== Buffer.from(pub).toString('base64url')) problems.push(t('la clé publique d\'audit a été remplacée'));
  } catch {
    problems.push(t('clé privée d\'audit illisible'));
  }

  const origin = chainOrigin(ctx);
  if (origin === null) {
    problems.push(t('le point de reprise du journal est illisible'));
  } else {
    // La chaîne repart du point de reprise : les entrées antérieures ont été
    // archivées, et leur dernier hash est le maillon auquel celle-ci se raccroche.
    // Rien ne doit précéder l'origine : ces lignes ne sont couvertes par
    // aucun maillon, mais seraient affichées comme les autres.
    if (rows.length > 0 && rows[0]!.seq <= origin.seq) {
      problems.push(t('des entrées hors de la chaîne ont été ajoutées (avant l\'entrée {seq})', { seq: origin.seq + 1 }));
    }
    const links = verifyLinks(db, origin.seq, origin.hash, origin.seq);
    if (!links.ok) problems.push(links.problem!);
  }

  const anchor = anchorValid(ctx);
  if (!anchor.ok) problems.push(anchor.problem!);

  const entries: AuditEntry[] = [];
  if (key) {
    for (const row of rows) {
      try {
        const shared = new Uint8Array(diffieHellman({ privateKey: key, publicKey: publicKeyObject(row.eph) }));
        const plain = open(entryKey(shared, vaultId, row.eph, pub), row.payload, entryAad(vaultId, row.seq, row.ts));
        shared.fill(0);
        const body = JSON.parse(fromUtf8(plain)) as AuditEvent;
        entries.push({ seq: row.seq, ts: row.ts, actor: body.actor, action: body.action, item: body.item, outcome: body.outcome, detail: body.detail });
      } catch {
        problems.push(t('entrée {seq} indéchiffrable', { seq: row.seq }));
      }
    }
  }

  const total = rows.length;
  // Des entrées, pas des numéros : après une purge, le journal ne part plus de 1.
  const anchored = rows.filter((row) => row.seq <= anchor.seq).length;

  return {
    state: problems.length ? 'altéré' : 'ok',
    total,
    anchored,
    anchor_seq: anchor.seq,
    unanchored: total - anchored,
    problems,
    entries: applyFilter(entries, filter),
  };
}

function applyFilter(entries: AuditEntry[], filter: AuditFilter): AuditEntry[] {
  const item = filter.item?.trim().toLowerCase();
  const matching = entries.filter(
    (entry) =>
      (!filter.action || entry.action === filter.action) &&
      (!filter.actor || entry.actor.kind === filter.actor) &&
      (!filter.outcome || entry.outcome === filter.outcome) &&
      (!item || entry.item?.name?.toLowerCase() === item || entry.item?.id === filter.item),
  );
  const limit = filter.limit && filter.limit > 0 ? filter.limit : matching.length;
  return matching.slice(-limit).reverse();
}

/** Noms lisibles des acteurs : nom du jeton (chiffré), libellé de l'appareil. */
export function labelActors(
  db: Database,
  entries: AuditEntry[],
  tokenName: (id: string) => string | null,
): AuditEntry[] {
  const clients = new Map<string, string | null>();
  const clientLabel = (id: string | null | undefined): string | null => {
    if (!id) return null;
    if (!clients.has(id)) clients.set(id, getClient(db, id)?.label ?? null);
    return clients.get(id) ?? null;
  };

  return entries.map((entry) => ({ ...entry, actor_label: describeActor(entry.actor, tokenName, clientLabel) }));
}

function describeActor(
  actor: AuditActor,
  tokenName: (id: string) => string | null,
  clientLabel: (id: string | null | undefined) => string | null,
): string {
  switch (actor.kind) {
    case 'local':
      return 'local';
    case 'session':
      return `session ${actor.id}`;
    case 'remote':
      return `distant ${actor.label ?? clientLabel(actor.client) ?? actor.client ?? 'inconnu'}`;
    case 'agent':
      return `agent ${actor.label}`;
    case 'token': {
      const name = actor.id ? (tokenName(actor.id) ?? actor.id) : 'inconnu';
      const via = actor.client ? ` via ${clientLabel(actor.client) ?? actor.client}` : '';
      return `jeton ${name}${via}`;
    }
  }
}

/** Libellé d'acteur à l'écran. `actor_label`, lui, reste stable : la sortie JSON le reprend. */
export function displayActor(entry: AuditEntry): string {
  const label = entry.actor_label ?? entry.actor.kind;
  const match = /^(jeton|distant) (inconnu(?= via |$))?(.*)$/s.exec(label);
  if (!match) return label;
  const [, kind, unknown, rest] = match;
  return `${kind === 'jeton' ? t('jeton') : t('distant')} ${unknown ? t('inconnu') : ''}${rest}`;
}
