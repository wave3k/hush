// SPDX-License-Identifier: AGPL-3.0-or-later
import { t } from './i18n.ts';
import type { Database } from 'bun:sqlite';
import type { KeyObject } from 'node:crypto';
import { createHash, randomBytes } from 'node:crypto';
import { appendAudit, auditPrivateKey, auditPublicKey } from './audit.ts';
import { fromUtf8, utf8 } from './crypto.ts';
import { atomic } from './db.ts';
import { AuthError, HushError } from './errors.ts';
import { openFrom, sealTo } from './sealed.ts';
import { cleanName, mixesConfusableScripts } from './limits.ts';
import { createToken, describeToken, getTokenFull, matchesScope, SENSITIVE_TYPES, type TokenSummary } from './tokens.ts';
import { safeText } from './text.ts';
import { resealing, revivedRequests } from './integrity.ts';
import { listItems, type VaultContext } from './vault.ts';

/*
 * Demandes d'accès (flux d'autorisation)
 *
 * Un agent sans jeton (le serveur MCP) ne détient ni VMK ni droit : il demande.
 * Il tire une paire de clés éphémère, gardée en mémoire, et dépose une demande :
 * ce qu'il veut et pourquoi, chiffré vers la clé publique d'audit — seul
 * l'humain, coffre ouvert, peut la lire.
 *
 * Approuver, c'est créer un jeton d'agent ordinaire, limité à ce qui est
 * demandé (un secret, ou un tag), pour une durée et un nombre d'usages choisis,
 * puis le chiffrer vers la clé éphémère du demandeur. Seul ce processus peut
 * l'ouvrir. Tout le reste vient des jetons : périmètre, quota, expiration,
 * destruction des clés, révocation (« hush token revoke »), journal.
 */

/** Une demande sans réponse expire au bout de dix minutes. */
export const REQUEST_TTL_MS = 10 * 60 * 1000;
/** Par défaut : 10 minutes ; un usage pour un secret, illimité pour un tag (la TUI choisit 1). */
export const DEFAULT_GRANT_TTL_SECONDS = 10 * 60;
/** Une raison au-delà ne serait pas lue en entier avant de décider. */
export const REASON_MAX = 300;

/** Une commande au-delà est coupée, et la coupe est signalée. */
export const COMMAND_MAX = 1000;

export type RequestKind = 'item' | 'tag';
export type RequestTool = 'hush_exec' | 'hush_get_secret';
export type RequestStatus = 'pending' | 'approved' | 'denied' | 'expired';

export interface RequestBody {
  kind: RequestKind;
  /** Nom du secret, ou tag. */
  target: string;
  reason: string;
  /** Qui demande : client MCP et processus. */
  requester: string;
  /*
   * Ce que l'agent annonce vouloir faire. Déclaratif : l'accès accordé est un
   * jeton sur le secret, il ne se limite ni à cet outil ni à cette commande.
   */
  tool?: RequestTool;
  /** La commande de « hush_exec », en une ligne. */
  command?: string;
  /** Caractères de la commande laissés de côté (au-delà de COMMAND_MAX). */
  command_cut?: number;
}

/** Ce que dépose un demandeur : la commande y est encore une liste d'arguments. */
export interface RequestInput extends Omit<RequestBody, 'command' | 'command_cut'> {
  command?: string[];
}

/** Une ligne sans ambiguïté : un argument vide, avec espaces ou spécial est entre guillemets. */
export const formatCommand = (argv: string[]): string =>
  argv.map((part) => (/^[\w\-./:=@%+,]+$/.test(part) ? part : JSON.stringify(part))).join(' ');

export interface AccessRequest extends RequestBody {
  id: string;
  created_at: number;
  expires_at: number;
  status: RequestStatus;
  decided_at: number | null;
  token: TokenSummary | null;
  /** Ce que l'approbation ouvrirait aujourd'hui (demandes en attente seulement). */
  matches: number | null;
  /** Secrets sensibles (clé SSH, seed, codes de secours) dans ce périmètre. */
  sensitive: string[];
  /**
   * Empreinte de ce qui a été lu : contenu de la demande, clé du demandeur et
   * secrets que l'accord ouvrirait. « approve » l'exige. La table est hors du
   * sceau et le contenu est chiffré vers une clé publique : entre la lecture et
   * l'accord, les deux sont remplaçables par qui écrit le fichier, et un secret
   * peut rejoindre le tag demandé.
   */
  digest: string;
}

interface RequestRow {
  id: string;
  created_at: number;
  expires_at: number;
  status: RequestStatus;
  pubkey: Uint8Array;
  body: Uint8Array;
  decided_at: number | null;
  token_id: string | null;
  grant_enc: Uint8Array | null;
}

function requestDigest(id: string, body: RequestBody, pubkey: Uint8Array, covered: string[]): string {
  const parts = [
    id,
    body.kind,
    body.target,
    body.reason,
    body.requester,
    body.tool ?? '',
    body.command ?? '',
    body.command_cut ?? 0,
    Buffer.from(pubkey).toString('base64'),
    ...covered,
  ];
  return createHash('sha256').update(JSON.stringify(parts)).digest('hex');
}

const bodyInfo = (id: string) => `hush/request/v1:${id}`;
const grantInfo = (id: string) => `hush/grant/v1:${id}`;

/** L'usage annoncé par l'agent, ou '' s'il n'a rien annoncé. */
export function describeClaim(body: Pick<RequestBody, 'tool' | 'command' | 'command_cut'>): string {
  if (body.tool === 'hush_get_secret') return t('lire la valeur elle-même');
  if (body.tool !== 'hush_exec' || !body.command) return '';
  const cut = body.command_cut ? ` ${t('… (+{n} caractères non affichés)', { n: body.command_cut })}` : '';
  return `${t('lancer')} ${body.command}${cut}`;
}

export const describeTarget = (body: Pick<RequestBody, 'kind' | 'target'>): string =>
  body.kind === 'tag' ? `#${body.target}` : body.target;

/** Les demandes restées sans réponse passent à « expired », et le sceau le retient. */
export function sweepRequests(ctx: VaultContext, now = Date.now()): void {
  const due = "status = 'pending' AND expires_at <= ?";
  if (!ctx.db.query(`SELECT 1 FROM requests WHERE ${due} LIMIT 1`).get(now)) return;
  atomic(ctx.db, () =>
    resealing(ctx, () => {
      ctx.db.query(`UPDATE requests SET status = 'expired', decided_at = COALESCE(decided_at, ?) WHERE ${due}`).run(now, now);
    }),
  );
}

export function countPending(db: Database, now = Date.now()): number {
  return (
    db.query("SELECT COUNT(*) AS n FROM requests WHERE status = 'pending' AND expires_at > ?").get(now) as { n: number }
  ).n;
}

// ---------------------------------------------------------------- côté agent

/** Dépose une demande. Ne demande que la clé publique d'audit. */
export function createRequest(db: Database, body: RequestInput, publicRaw: Uint8Array): string {
  const rawTarget = String(body.target ?? '').normalize('NFC').trim();
  if (!rawTarget) throw new HushError(t('demande vide : précise un secret ou un tag'));
  // Nom de secret ou tag : même refus que cleanName (invisibles, compatibilité,
  // écritures mélangées), pour qu'une cible ne désigne pas un leurre.
  let target: string;
  try {
    target = cleanName(rawTarget, t('nom de secret ou de tag'), 200);
  } catch {
    throw new HushError(t('nom de secret ou de tag invalide'));
  }
  if (body.kind !== 'item' && body.kind !== 'tag') throw new HushError(t('type de demande inconnu'));
  const requester = safeText(body.requester).normalize('NFKC').trim().slice(0, 60) || 'agent';
  if (mixesConfusableScripts(requester)) throw new HushError(t('nom d’agent ambigu : mélange d’écritures'));

  const auditPub = auditPublicKey(db);
  if (!auditPub) {
    throw new HushError(
      t('le coffre n\'a pas encore de clé d\'audit : déverrouille-le une fois (hush unlock) pour activer les demandes'),
    );
  }

  const id = randomBytes(8).toString('hex');
  // Texte de l'agent, montré à l'humain : nettoyé et borné dès le dépôt.
  const clean: RequestBody = {
    kind: body.kind,
    target,
    reason: safeText(body.reason).trim().slice(0, REASON_MAX),
    requester,
  };
  if (body.tool === 'hush_exec' || body.tool === 'hush_get_secret') clean.tool = body.tool;
  if (clean.tool === 'hush_exec' && Array.isArray(body.command) && body.command.every((part) => typeof part === 'string')) {
    const line = safeText(formatCommand(body.command));
    clean.command = line.slice(0, COMMAND_MAX);
    if (line.length > COMMAND_MAX) clean.command_cut = line.length - COMMAND_MAX;
  }
  const now = Date.now();

  atomic(db, () => {
    db.query(
      "INSERT INTO requests (id, created_at, expires_at, status, pubkey, body) VALUES (?, ?, ?, 'pending', ?, ?)",
    ).run(id, now, now + REQUEST_TTL_MS, publicRaw, sealTo(auditPub, utf8(JSON.stringify(clean)), bodyInfo(id)));
    appendAudit(db, {
      actor: { kind: 'agent', label: clean.requester },
      action: 'request',
      item: { name: describeTarget(clean) },
      outcome: 'ok',
      // La raison vient de l'agent : le journal la marque comme déclarative.
      detail: t('demande {id}{v}', { id, v: clean.reason ? ` · ${t('déclaré : {text}', { text: clean.reason })}` : '' }),
    });
  });
  return id;
}

export interface RequestState {
  status: RequestStatus;
  /** Jeton accordé, ouvert avec la clé éphémère du demandeur. */
  token: string | null;
  expires_at: number;
}

/** L'état d'une demande, avec le jeton encore scellé pour la clé du demandeur. */
export interface SealedRequestState {
  status: RequestStatus;
  expires_at: number;
  /** Le jeton accordé, illisible sans la clé privée du demandeur. */
  grant_enc: Uint8Array | null;
}

/**
 * Ce que le coffre sait de ma demande, sans jamais voir ma clé privée : c'est
 * ce que renvoie un coffre distant, et le demandeur ouvre le jeton chez lui.
 */
export function pollRequestSealed(db: Database, id: string, publicRaw: Uint8Array): SealedRequestState {
  // Lecture seule : l'agent interroge souvent, il ne doit pas prendre le verrou
  // d'écriture à chaque fois. L'expiration est calculée, pas écrite.
  const row = db.query('SELECT * FROM requests WHERE id = ?').get(id) as RequestRow | null;
  if (row && row.status === 'pending' && row.expires_at <= Date.now()) row.status = 'expired';
  if (!row) throw new HushError(t('demande {id} introuvable', { id }));
  if (!Buffer.from(row.pubkey).equals(Buffer.from(publicRaw))) throw new AuthError(t('cette demande ne vient pas de ce processus'));
  return { status: row.status, expires_at: row.expires_at, grant_enc: row.status === 'approved' ? row.grant_enc : null };
}

/** Ouvre le jeton accordé avec la clé privée du demandeur. */
export function openGrant(privateKey: KeyObject, publicRaw: Uint8Array, id: string, grantEnc: Uint8Array): string {
  return fromUtf8(openFrom(privateKey, publicRaw, grantEnc, grantInfo(id)));
}

/** Où en est ma demande ? Le jeton n'est lisible qu'avec ma clé privée. */
export function pollRequest(db: Database, id: string, privateKey: KeyObject, publicRaw: Uint8Array): RequestState {
  const sealed = pollRequestSealed(db, id, publicRaw);
  const token = sealed.grant_enc ? openGrant(privateKey, publicRaw, id, sealed.grant_enc) : null;
  return { status: sealed.status, token, expires_at: sealed.expires_at };
}

// ---------------------------------------------------------------- côté humain

function readRow(ctx: VaultContext, row: RequestRow, key: KeyObject): AccessRequest {
  const auditPub = auditPublicKey(ctx.db)!;
  const body = JSON.parse(fromUtf8(openFrom(key, auditPub, row.body, bodyInfo(row.id)))) as RequestBody;
  const token = row.token_id ? getTokenFull(ctx, row.token_id) : null;

  // Ce que l'humain accorderait : nombre de secrets et lesquels sont sensibles.
  let matches: number | null = null;
  let sensitive: string[] = [];
  let covered: string[] = [];
  if (row.status === 'pending') {
    const scope = {
      tags: body.kind === 'tag' ? [body.target] : [],
      items: body.kind === 'item' ? [body.target] : [],
      types: [],
      // On veut voir les secrets sensibles que l'accord toucherait.
      sensitiveOk: true,
    };
    const hits = listItems(ctx).filter((item) => matchesScope(scope, item.payload));
    matches = hits.length;
    covered = hits.map((item) => item.id).sort();
    sensitive = hits
      .filter((item) => SENSITIVE_TYPES.has(item.payload.type))
      .map((item) => item.payload.name)
      .sort();
  }

  return {
    ...body,
    matches,
    sensitive,
    digest: requestDigest(row.id, body, new Uint8Array(row.pubkey), covered),
    id: row.id,
    created_at: row.created_at,
    expires_at: row.expires_at,
    status: row.status,
    decided_at: row.decided_at,
    token: token ? describeToken(token) : null,
  };
}

/** Demandes lisibles avec la VMK, plus récentes d'abord. Les illisibles sont ignorées. */
export function listRequests(ctx: VaultContext, options: { pendingOnly?: boolean } = {}): AccessRequest[] {
  sweepRequests(ctx);
  if (!auditPublicKey(ctx.db)) return [];
  const key = auditPrivateKey(ctx);
  const rows = ctx.db
    .query(
      options.pendingOnly
        ? "SELECT * FROM requests WHERE status = 'pending' ORDER BY created_at DESC"
        : 'SELECT * FROM requests ORDER BY created_at DESC LIMIT 200',
    )
    .all() as RequestRow[];

  const revived = revivedRequests(ctx.db);
  const out: AccessRequest[] = [];
  for (const row of rows) {
    if (row.status === 'pending' && revived.has(row.id)) continue;
    try {
      out.push(readRow(ctx, row, key));
    } catch {
      /* demande déposée avec une autre clé d'audit : illisible, ignorée */
    }
  }
  return out;
}

/** Accepte un préfixe d'identifiant, comme les jetons et les appareils. */
function findRow(db: Database, query: string): RequestRow {
  const needle = query.trim().toLowerCase();
  if (!/^[0-9a-f]+$/.test(needle)) throw new HushError(t('identifiant de demande invalide : {query}', { query }));
  const rows = db.query('SELECT * FROM requests WHERE id LIKE ?').all(`${needle}%`) as RequestRow[];
  const exact = rows.find((row) => row.id === needle);
  if (exact) return exact;
  if (rows.length === 0) throw new HushError(t("aucune demande avec l'identifiant {query}", { query }));
  if (rows.length > 1) throw new HushError(t('identifiant ambigu « {query} » : {v}', { query, v: rows.map((row) => row.id).join(', ') }));
  return rows[0];
}

export function getRequest(ctx: VaultContext, id: string): AccessRequest {
  sweepRequests(ctx);
  return readRow(ctx, findRow(ctx.db, id), auditPrivateKey(ctx));
}

export interface ApproveOptions {
  /** `digest` de la demande telle que l'humain l'a lue. */
  digest: string;
  ttlSeconds?: number | null;
  /** null = illimité ; absent = défaut selon le type de demande. */
  uses?: number | null;
  /**
   * Le périmètre contient des secrets sensibles (clé SSH, seed, codes de
   * secours) : il faut l'accepter explicitement.
   */
  allowSensitive?: boolean;
}

/**
 * Accorde la demande : un jeton limité à ce qui est demandé, chiffré pour le
 * seul demandeur. À appeler dans une transaction (executeAdminOp).
 */
export function approveRequest(ctx: VaultContext, id: string, options: ApproveOptions): AccessRequest {
  const request = getRequest(ctx, id);
  id = request.id;
  if (revivedRequests(ctx.db).has(id)) {
    throw new HushError(t('cette demande a déjà été close — elle ne peut plus être rouverte'));
  }
  if (request.status !== 'pending') throw new HushError(t('demande {id} déjà {status}', { id, status: statusLabel(request.status) }));
  if (options.digest !== request.digest) {
    throw new HushError(t('la demande a changé depuis sa lecture, ou le client est trop ancien — relis-la (hush pending) avant d’accorder'));
  }
  if (request.sensitive.length > 0 && options.allowSensitive !== true) {
    throw new HushError(
      `${t('secrets sensibles')} ${t('dans ce périmètre : {names} — accepte-les explicitement (--allow-sensitive)', { names: request.sensitive.join(', ') })}`,
    );
  }

  const ttlSeconds = options.ttlSeconds ?? DEFAULT_GRANT_TTL_SECONDS;
  const uses = options.uses !== undefined ? options.uses : request.kind === 'item' ? 1 : null;

  // Le nom du jeton est généré : garder un préfixe latin évite qu'un agent
  // entièrement cyrillique (autorisé) ne rende le nom mixte et soit refusé.
  const tokenLabel = /^\p{Script=Latin}/u.test(request.requester) ? request.requester : 'agent';
  const created = createToken(ctx, {
    name: `${tokenLabel} #${id}`,
    tags: request.kind === 'tag' ? [request.target] : [],
    items: request.kind === 'item' ? [request.target] : [],
    types: [],
    sensitiveOk: options.allowSensitive === true,
    ttlSeconds,
    uses,
  });
  if (created.items === 0) {
    throw new HushError(
      request.kind === 'item' ? t('aucun secret nommé « {target} »', { target: request.target }) : t('aucun secret tagué #{target}', { target: request.target }),
    );
  }

  const row = ctx.db.query('SELECT pubkey FROM requests WHERE id = ?').get(id) as { pubkey: Uint8Array };
  resealing(ctx, () => {
    ctx.db
      .query("UPDATE requests SET status = 'approved', decided_at = ?, token_id = ?, grant_enc = ? WHERE id = ?")
      .run(Date.now(), created.row.id, sealTo(new Uint8Array(row.pubkey), utf8(created.token), grantInfo(id)), id);
  });
  return getRequest(ctx, id);
}

export function denyRequest(ctx: VaultContext, id: string): AccessRequest {
  const request = getRequest(ctx, id);
  id = request.id;
  if (revivedRequests(ctx.db).has(id)) {
    throw new HushError(t('cette demande a déjà été close — elle ne peut plus être rouverte'));
  }
  if (request.status !== 'pending') throw new HushError(t('demande {id} déjà {status}', { id, status: statusLabel(request.status) }));
  resealing(ctx, () => {
    ctx.db.query("UPDATE requests SET status = 'denied', decided_at = ? WHERE id = ?").run(Date.now(), id);
  });
  return getRequest(ctx, id);
}

export function statusLabel(status: RequestStatus): string {
  return { pending: t('en attente'), approved: t('approuvée'), denied: t('refusée'), expired: t('expirée') }[status];
}
