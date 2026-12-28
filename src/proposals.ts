// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * Secrets proposés par un agent.
 *
 * Même principe que les demandes d'accès (requests.ts) : l'agent n'a aucun droit,
 * il dépose. Tout est scellé vers la clé publique d'audit, donc lisible seulement
 * coffre ouvert, et n'entre dans le coffre qu'une fois accepté. Une proposition
 * crée, elle ne modifie jamais un secret existant.
 *
 * Une table à part : une version de Hush qui ne connaît pas les propositions ne
 * peut pas les prendre pour des demandes d'accès.
 *
 * L'agent n'apprend jamais qu'un nom est déjà pris : seul l'humain le voit.
 */
import type { Database } from 'bun:sqlite';
import { createHash, randomBytes } from 'node:crypto';
import { appendAudit, auditPrivateKey, auditPublicKey } from './audit.ts';
import { fromUtf8, utf8 } from './crypto.ts';
import { atomic } from './db.ts';
import { AuthError, HushError } from './errors.ts';
import { t } from './i18n.ts';
import { checkLength, cleanItemName, cleanTags, LIMITS, mixesConfusableScripts } from './limits.ts';
import { COMMAND_MAX, formatCommand, REASON_MAX, statusLabel, type RequestStatus } from './requests.ts';
import { openFrom, sealTo } from './sealed.ts';
import { safeLines, safeText } from './text.ts';
import { wrap, wrapHard } from './tui/canvas.ts';
import { verifyIntegrity } from './integrity.ts';
import { maintainKeys, syncTokenKeys } from './tokens.ts';
import { addItem, assertNotProvisional, findAnyItem, isItemType, ITEM_TYPES, type ItemType, type VaultContext } from './vault.ts';

/** Plus long qu'une demande d'accès : une valeur captée ne s'obtient parfois qu'une fois. */
export const PROPOSAL_TTL_MS = 24 * 60 * 60 * 1000;
/** En attente au plus, pour tout le coffre : relancer l'agent n'y change rien. */
export const MAX_PROPOSALS = 10;
export const PROPOSAL_VALUE_MAX = 64 * 1024;
const NOTES_MAX = 2000;

/** Ce que dépose un agent. Tout ce qui s'affiche est nettoyé au dépôt. */
export interface ProposalInput {
  name: string;
  type?: string;
  tags?: string[];
  username?: string;
  url?: string;
  notes?: string;
  reason?: string;
  requester: string;
  /** La commande dont la sortie est devenue la valeur, sinon l'agent a donné la valeur. */
  command?: string[];
}

interface ProposalBody {
  name: string;
  type: ItemType;
  tags: string[];
  username?: string;
  url?: string;
  notes?: string;
  reason: string;
  requester: string;
  command?: string;
}

export interface Proposal extends ProposalBody {
  id: string;
  kind: 'add';
  created_at: number;
  expires_at: number;
  status: RequestStatus;
  decided_at: number | null;
  /** Taille de la valeur, en caractères ; null une fois la proposition close. */
  value_length: number | null;
  /** Un secret porte déjà ce nom (corbeille comprise) : accepter est impossible. */
  exists: boolean;
  /** Empreinte de ce qui a été lu, valeur comprise : « accepter » l'exige. */
  digest: string;
}

interface ProposalRow {
  id: string;
  created_at: number;
  expires_at: number;
  status: RequestStatus;
  pubkey: Uint8Array;
  body: Uint8Array;
  value: Uint8Array | null;
  decided_at: number | null;
}

const bodyInfo = (id: string) => `hush/proposal/v1:${id}`;
const valueInfo = (id: string) => `hush/proposal-value/v1:${id}`;

/** Les propositions restées sans réponse perdent leur valeur. */
export function sweepProposals(db: Database, now = Date.now()): void {
  db.query("UPDATE proposals SET status = 'expired', value = NULL WHERE status = 'pending' AND expires_at <= ?").run(now);
}

export const countProposals = (db: Database, now = Date.now()): number =>
  (db.query("SELECT COUNT(*) AS n FROM proposals WHERE status = 'pending' AND expires_at > ?").get(now) as { n: number }).n;

// ---------------------------------------------------------------- côté agent

function cleanBody(input: ProposalInput): ProposalBody {
  const type = input.type || 'api_token';
  if (!isItemType(type)) throw new HushError(t('type inconnu « {type} ». Valeurs : {v}', { type: safeText(type), v: ITEM_TYPES.join(', ') }));
  const requester = safeText(input.requester).normalize('NFKC').trim().slice(0, 60) || 'agent';
  if (mixesConfusableScripts(requester)) throw new HushError(t('nom d’agent ambigu : mélange d’écritures'));

  const body: ProposalBody = {
    name: cleanItemName(input.name),
    type,
    tags: cleanTags(input.tags ?? []),
    reason: safeText(input.reason ?? '').trim().slice(0, REASON_MAX),
    requester,
  };
  const username = safeText(input.username ?? '').trim();
  const url = safeText(input.url ?? '').trim();
  const notes = safeLines(input.notes ?? '').trim();
  checkLength(username, LIMITS.username, t("l'identifiant"));
  checkLength(url, LIMITS.url, t("l'URL"));
  checkLength(notes, NOTES_MAX, t('les notes'));
  if (username) body.username = username;
  if (url) body.url = url;
  if (notes) body.notes = notes;
  if (input.command) {
    const line = safeText(formatCommand(input.command));
    body.command = line.length > COMMAND_MAX ? `${line.slice(0, COMMAND_MAX)}…` : line;
  }
  return body;
}

/** Ce qui ferait refuser un dépôt. À vérifier avant de lancer une commande qui crée une clé. */
export function checkProposal(db: Database, input: ProposalInput): void {
  cleanBody(input);
  assertNotProvisional(db);
  if (!auditPublicKey(db)) {
    throw new HushError(
      t('le coffre n\'a pas encore de clé d\'audit : déverrouille-le une fois (hush unlock) pour activer les demandes'),
    );
  }
  if (countProposals(db) >= MAX_PROPOSALS) {
    throw new HushError(t('{n} secrets proposés attendent déjà une réponse : l’humain doit en traiter avant', { n: MAX_PROPOSALS }));
  }
}

export function createProposal(db: Database, input: ProposalInput, value: string, publicRaw: Uint8Array): string {
  if (typeof value !== 'string' || !value) throw new HushError(t('la valeur est vide'));
  checkLength(value, PROPOSAL_VALUE_MAX, t('la valeur'));
  const body = cleanBody(input);
  const id = randomBytes(8).toString('hex');
  const now = Date.now();
  atomic(db, () => {
    sweepProposals(db, now);
    checkProposal(db, input);
    const owner = auditPublicKey(db)!;
    db.query(
      "INSERT INTO proposals (id, created_at, expires_at, status, pubkey, body, value) VALUES (?, ?, ?, 'pending', ?, ?, ?)",
    ).run(
      id,
      now,
      now + PROPOSAL_TTL_MS,
      publicRaw,
      sealTo(owner, utf8(JSON.stringify(body)), bodyInfo(id)),
      sealTo(owner, utf8(value), valueInfo(id)),
    );
    appendAudit(db, {
      actor: { kind: 'agent', label: body.requester },
      action: 'propose',
      item: { name: body.name },
      outcome: 'ok',
      detail: t('proposition {id}{v}', { id, v: body.reason ? ` · ${t('déclaré : {text}', { text: body.reason })}` : '' }),
    });
  });
  return id;
}

/** Où en est ma proposition ? Lecture seule, et rien de ce qu'elle contient. */
export function pollProposal(db: Database, id: string, publicRaw: Uint8Array): RequestStatus {
  const row = db.query('SELECT * FROM proposals WHERE id = ?').get(id) as ProposalRow | null;
  if (!row) throw new HushError(t('demande {id} introuvable', { id }));
  if (!Buffer.from(row.pubkey).equals(Buffer.from(publicRaw))) throw new AuthError(t('cette demande ne vient pas de ce processus'));
  return row.status === 'pending' && row.expires_at <= Date.now() ? 'expired' : row.status;
}

// ---------------------------------------------------------------- côté humain

function openValue(ctx: VaultContext, row: ProposalRow): string {
  if (!row.value) throw new HushError(t('demande {id} déjà {status}', { id: row.id, status: statusLabel(row.status) }));
  return fromUtf8(openFrom(auditPrivateKey(ctx), auditPublicKey(ctx.db)!, row.value, valueInfo(row.id)));
}

function readRow(ctx: VaultContext, row: ProposalRow): Proposal {
  const body = JSON.parse(
    fromUtf8(openFrom(auditPrivateKey(ctx), auditPublicKey(ctx.db)!, row.body, bodyInfo(row.id))),
  ) as ProposalBody;
  const value = row.value ? openValue(ctx, row) : null;
  const digest = createHash('sha256')
    .update(JSON.stringify([row.id, body, value]))
    .digest('hex');
  return {
    ...body,
    id: row.id,
    kind: 'add',
    created_at: row.created_at,
    expires_at: row.expires_at,
    status: row.status,
    decided_at: row.decided_at,
    value_length: value === null ? null : [...value].length,
    exists: row.status === 'pending' && findAnyItem(ctx, body.name) !== null,
    digest,
  };
}

/** Plus récentes d'abord, sans les valeurs. Les illisibles sont ignorées. */
export function listProposals(ctx: VaultContext, options: { pendingOnly?: boolean } = {}): Proposal[] {
  sweepProposals(ctx.db);
  if (!auditPublicKey(ctx.db)) return [];
  const rows = ctx.db
    .query(
      options.pendingOnly
        ? "SELECT * FROM proposals WHERE status = 'pending' ORDER BY created_at DESC"
        : 'SELECT * FROM proposals ORDER BY created_at DESC LIMIT 200',
    )
    .all() as ProposalRow[];
  const out: Proposal[] = [];
  for (const row of rows) {
    try {
      out.push(readRow(ctx, row));
    } catch {
      /* déposée avec une autre clé d'audit : illisible, ignorée */
    }
  }
  return out;
}

function findRow(db: Database, id: string): ProposalRow {
  const row = /^[0-9a-f]{16}$/.test(id) ? (db.query('SELECT * FROM proposals WHERE id = ?').get(id) as ProposalRow | null) : null;
  if (!row) throw new HushError(t('demande {id} introuvable', { id }));
  return row;
}

export function getProposal(ctx: VaultContext, id: string): Proposal {
  sweepProposals(ctx.db);
  return readRow(ctx, findRow(ctx.db, id));
}

/** La valeur, pour la lire avant de décider. */
export function revealProposal(ctx: VaultContext, id: string): { id: string; value: string } {
  sweepProposals(ctx.db);
  return { id, value: openValue(ctx, findRow(ctx.db, id)) };
}

function close(ctx: VaultContext, id: string, status: 'approved' | 'denied'): Proposal {
  ctx.db.query('UPDATE proposals SET status = ?, decided_at = ?, value = NULL WHERE id = ?').run(status, Date.now(), id);
  return getProposal(ctx, id);
}

function pending(ctx: VaultContext, id: string): Proposal {
  const proposal = getProposal(ctx, id);
  if (proposal.status !== 'pending') {
    throw new HushError(t('demande {id} déjà {status}', { id, status: statusLabel(proposal.status) }));
  }
  return proposal;
}

/** Crée le secret proposé. À appeler dans une transaction (executeAdminOp). */
export function acceptProposal(ctx: VaultContext, id: string, digest: string): Proposal {
  // Comme toute écriture : ajouter un secret refait le sceau, qui blanchirait un
  // fichier modifié hors de Hush, et les clés à renouveler le sont d'abord.
  verifyIntegrity(ctx);
  maintainKeys(ctx);
  const proposal = pending(ctx, id);
  if (proposal.digest !== digest) throw new HushError(t('la proposition a changé depuis sa lecture — relis-la avant d’accepter'));
  // La ligne vient du fichier, que le sceau ne couvre pas.
  if (!isItemType(proposal.type)) throw new HushError(t('type inconnu « {type} ». Valeurs : {v}', { type: safeText(proposal.type), v: ITEM_TYPES.join(', ') }));
  const item = addItem(ctx, {
    name: proposal.name,
    type: proposal.type,
    value: revealProposal(ctx, id).value,
    tags: proposal.tags,
    username: proposal.username,
    url: proposal.url,
    notes: proposal.notes,
  });
  syncTokenKeys(ctx, item.id, item.payload);
  maintainKeys(ctx);
  return close(ctx, id, 'approved');
}

export function rejectProposal(ctx: VaultContext, id: string): Proposal {
  pending(ctx, id);
  return close(ctx, id, 'denied');
}

export type RowTone = 'text' | 'bright' | 'dim' | 'amber';

/** La fiche d'une proposition, du plus important au moins important. Partagée par la fenêtre et les TUI. */
export function proposalRows(proposal: Proposal): Array<{ label: string; text: string; tone: RowTone }> {
  const rows: Array<{ label: string; text: string; tone: RowTone }> = [
    { label: t('Agent'), text: safeText(proposal.requester), tone: 'bright' },
    { label: t('Ajouterait'), text: safeText(proposal.name), tone: 'bright' },
  ];
  if (proposal.exists) rows.push({ label: '', text: t('ce nom est déjà pris (corbeille comprise) : impossible à ajouter'), tone: 'amber' });
  rows.push(
    { label: t('Type'), text: `${safeText(proposal.type)}${proposal.tags.map((tag) => ` #${safeText(tag)}`).join('')}`, tone: 'text' },
    {
      label: t('Valeur'),
      text: proposal.command
        ? t('{n} caractères, sortie de : {command}', { n: proposal.value_length ?? 0, command: safeText(proposal.command) })
        : t('{n} caractères, donnés par l’agent (il les connaît)', { n: proposal.value_length ?? 0 }),
      tone: 'text',
    },
    { label: t('Raison'), text: safeText(proposal.reason) || '—', tone: 'text' },
  );
  if (proposal.username) rows.push({ label: t('Identifiant'), text: safeText(proposal.username), tone: 'dim' });
  if (proposal.url) rows.push({ label: 'URL', text: safeText(proposal.url), tone: 'dim' });
  if (proposal.notes) rows.push({ label: t('Notes'), text: safeText(proposal.notes), tone: 'dim' });
  return rows;
}

export interface ProposalLine {
  label: string;
  /** Colonne du texte. */
  indent: number;
  text: string;
  tone: RowTone;
}

/** La même fiche, mise en lignes de `width` colonnes pour les TUI. La valeur, si elle est demandée, passe en tête. */
export function proposalLines(proposal: Proposal, value: string | null, width: number): ProposalLine[] {
  const indent = 13;
  const room = Math.max(8, width - indent);
  if (value !== null) {
    const lines = safeLines(value).split('\n').flatMap((line) => (line ? wrapHard(line, width) : ['']));
    return [
      { label: '', indent: 0, text: `${safeText(proposal.name)} :`, tone: 'dim' },
      ...lines.map((text) => ({ label: '', indent: 0, text, tone: 'bright' as const })),
    ];
  }
  return proposalRows(proposal).flatMap(({ label, text, tone }) =>
    wrap(text, room).map((line, index) => ({ label: index ? '' : label, indent, text: line, tone })),
  );
}
