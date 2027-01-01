// SPDX-License-Identifier: AGPL-3.0-or-later
import { t } from './i18n.ts';
import type {
  AddOptions,
  EditPatch,
  DecryptedItem,
  VersionInfo,
  VaultContext,
} from './vault.ts';
import {
  addItem,
  assertNotProvisional,
  editItem,
  findItem,
  itemHistory,
  listItems,
  purgeItem,
  removeItem,
  restoreItem,
  rollbackItem,
} from './vault.ts';
import { HushError } from './errors.ts';
import {
  createToken, purgeTokens,
  describeToken,
  dropItemKeys,
  getTokenFull,
  listTokensFull,
  maintainKeys,
  revokeAndRotate,
  rotateToken,
  sweepTokens,
  syncTokenKeys,
  type CreateTokenOptions,
} from './tokens.ts';
import { atomic, deleteClient, listClients, listTokenIdsForItem, markRotation } from './db.ts';
import { createInvite } from './pairing.ts';
import { createBackup } from './backup.ts';
import {
  approveRequest,
  denyRequest,
  describeTarget,
  getRequest,
  listRequests,
  type AccessRequest,
} from './requests.ts';
import { acceptProposal, getProposal, listProposals, rejectProposal, revealProposal, type Proposal } from './proposals.ts';

const grantDetail = (request: AccessRequest): string => {
  const token = request.token;
  if (!token) return t('pour {requester}', { requester: request.requester });
  const uses = token.uses_left === null
    ? t('usages illimités')
    : `${token.uses_left} ${token.uses_left === 1 ? t('usage') : t('usages')}`;
  return t('pour {requester} · jeton {v} · {uses}', { requester: request.requester, v: token.id.slice(0, 8), uses });
};
import {
  appendAudit,
  applyRetention,
  auditQuietly,
  decryptRows,
  labelActors,
  messageOf,
  outcomeOf,
  planRetention,
  readAudit,
  readAuditBase,
  type AuditActor,
  type AuditExport,
  type AuditFilter,
} from './audit.ts';
import { existsSync, readFileSync, rmSync, writeFileSync, chmodSync } from 'node:fs';
import { isDeepStrictEqual } from 'node:util';
import { checkIntegrity, verifyIntegrity } from './integrity.ts';

export interface ItemSummary {
  id: string;
  name: string;
  type: string;
  tags: string[];
  updated_at: number;
  deleted_at: number | null;
}

export interface ItemFull extends ItemSummary {
  username: string | null;
  url: string | null;
  value: string;
  notes: string | null;
  created_at: number;
}

export const toSummary = (item: DecryptedItem): ItemSummary => ({
  id: item.id,
  name: item.payload.name,
  type: item.payload.type,
  tags: item.payload.tags,
  updated_at: item.updatedAt,
  deleted_at: item.deletedAt,
});

export const toFull = (item: DecryptedItem): ItemFull => ({
  ...toSummary(item),
  username: item.payload.username ?? null,
  url: item.payload.url ?? null,
  value: item.payload.value,
  notes: item.payload.notes ?? null,
  created_at: item.createdAt,
});

/** Toutes les opérations qui touchent aux secrets. Partagé par le démon et le RPC. */
export type DataOp =
  | { op: 'add'; options: AddOptions }
  | { op: 'get'; name: string }
  | { op: 'list'; tag?: string | null; trash?: boolean }
  | { op: 'edit'; name: string; patch: EditPatch }
  | { op: 'rm'; name: string }
  | { op: 'restore'; name: string }
  | { op: 'purge'; name: string }
  | { op: 'history'; name: string }
  | { op: 'rollback'; name: string; version: number };

export const isDataOp = (op: { op: string }): op is DataOp =>
  ['add', 'get', 'list', 'edit', 'rm', 'restore', 'purge', 'history', 'rollback'].includes(op.op);

const opItem = (op: DataOp): { name: string } | null =>
  op.op === 'add' ? { name: op.options.name } : op.op === 'list' ? null : { name: op.name };

function resultItem(result: unknown): { id: string; name: string } | null {
  const summary = (result as { item?: ItemSummary })?.item ?? (result as ItemSummary);
  return summary && typeof summary.id === 'string' ? { id: summary.id, name: summary.name } : null;
}

/**
 * Une opération = une transaction : l'écriture de l'item, sa version, la mise à
 * jour des clés de jetons et l'entrée du journal réussissent ou échouent
 * ensemble — pas de lecture réussie sans trace.
 *
 * `actor` absent : rien n'est journalisé (tests unitaires). Un humain qui liste
 * n'est pas journalisé non plus : la TUI liste à chaque rafraîchissement.
 */
export async function executeOp(ctx: VaultContext, op: DataOp, actor?: AuditActor): Promise<unknown> {
  // Coffre provisoire : lecture seulement, jusqu'au choix du mot de passe.
  if (op.op !== 'list' && op.op !== 'get' && op.op !== 'history') assertNotProvisional(ctx.db);
  const logged = actor !== undefined && op.op !== 'list';
  try {
    return atomic(ctx.db, () => {
      // Avant : aucune valeur nouvelle n'est écrite sous une clé qu'un jeton
      // révoqué ou expiré a pu garder. Après : un accès retiré par l'opération
      // (tag ou type changé) renouvelle aussitôt la clé.
      verifyIntegrity(ctx);
      maintainKeys(ctx);
      const result = runOp(ctx, op);
      maintainKeys(ctx);
      if (logged) {
        const detail = op.op === 'rollback' ? `version ${op.version}` : null;
        appendAudit(ctx.db, { actor, action: op.op, item: resultItem(result) ?? opItem(op), outcome: 'ok', detail }, ctx);
      }
      return result;
    });
  } catch (error) {
    if (logged) {
      auditQuietly(ctx.db, { actor, action: op.op, item: opItem(op), outcome: outcomeOf(error), detail: messageOf(error) }, ctx);
    }
    throw error;
  }
}

/** L'archive de rétention est en clair : fichier neuf (ou --force), en 0600. */
function writeArchive(dest: string, archive: AuditExport, force: boolean): void {
  if (!force && existsSync(dest)) throw new HushError(t('{file} existe déjà — --force pour l’écraser', { file: dest }));
  writeFileSync(dest, `${JSON.stringify(archive, null, 2)}\n`, { mode: 0o600, flag: force ? 'w' : 'wx' });
  // Un fichier écrasé garde ses anciens droits : on les resserre.
  chmodSync(dest, 0o600);
}

// ---------------------------------------------------------------- administration

/** Opérations d'administration qui exigent la VMK. Partagées par le démon, le CLI et le RPC. */
export type AdminDataOp =
  | { op: 'invite' }
  | { op: 'clients' }
  | { op: 'unpair'; id: string }
  | { op: 'token.create'; options: CreateTokenOptions }
  | { op: 'token.list' }
  | { op: 'token.revoke'; id: string }
  | { op: 'token.rotate'; id: string }
  | { op: 'token.purge' }
  | { op: 'audit'; filter?: AuditFilter }
  | { op: 'backup'; dest: string }
  | { op: 'audit.retention'; keepDays: number }
  | { op: 'audit.export'; keepDays: number; dest: string; force?: boolean }
  | { op: 'audit.prune'; keepDays: number; archive: string; dryRun?: boolean }
  | { op: 'requests'; pendingOnly?: boolean }
  | { op: 'approve'; id: string; digest: string; ttlSeconds?: number | null; uses?: number | null; allowSensitive?: boolean }
  | { op: 'deny'; id: string }
  | { op: 'proposals'; pendingOnly?: boolean }
  | { op: 'proposal.reveal'; id: string }
  | { op: 'proposal.accept'; id: string; digest: string }
  | { op: 'proposal.reject'; id: string };

export const ADMIN_DATA_OPS = new Set(['invite', 'clients', 'unpair', 'token.create', 'token.list', 'token.revoke', 'token.rotate', 'token.purge', 'audit', 'backup', 'audit.retention', 'audit.export', 'audit.prune', 'requests', 'approve', 'deny', 'proposals', 'proposal.reveal', 'proposal.accept', 'proposal.reject']);

export const isAdminDataOp = (op: { op: string }): op is AdminDataOp => ADMIN_DATA_OPS.has(op.op);

/** Inventaires sans valeur d'audit. Un export d'archive, lui, est consigné. */
const UNLOGGED_ADMIN = new Set(['clients', 'token.list', 'requests', 'proposals', 'audit.retention', 'audit.prune']);

function adminItem(ctx: VaultContext, op: AdminDataOp): { id?: string; name?: string } | null {
  switch (op.op) {
    case 'unpair':
      return { id: op.id };
    case 'token.create':
      return { name: op.options.name };
    case 'token.revoke':
    case 'token.rotate':
      return { id: op.id, name: getTokenFull(ctx, op.id)?.name };
    case 'approve':
    case 'deny':
      try {
        const request = getRequest(ctx, op.id);
        return { id: op.id, name: describeTarget(request) };
      } catch {
        return { id: op.id };
      }
    case 'proposal.reveal':
    case 'proposal.accept':
    case 'proposal.reject':
      try {
        return { id: op.id, name: getProposal(ctx, op.id).name };
      } catch {
        return { id: op.id };
      }
    default:
      return null;
  }
}

function runAdmin(ctx: VaultContext, op: AdminDataOp, actor?: AuditActor): unknown {
  switch (op.op) {
    case 'invite':
      return createInvite(ctx.db);

    case 'clients':
      return listClients(ctx.db).map((client) => ({
        id: client.id,
        label: client.label,
        fingerprint: client.fingerprint,
        paired_at: client.pairedAt,
        last_seen_at: client.lastSeenAt,
      }));

    case 'unpair':
      if (!deleteClient(ctx.db, op.id)) throw new HushError(t('aucun appareil appairé avec l’identifiant {id}', { id: op.id }));
      return { removed: true, id: op.id };

    case 'token.create': {
      const created = createToken(ctx, op.options);
      return {
        ...describeToken(created.row),
        token: created.token,
        items_wrapped: created.items,
        sensitive: created.sensitive,
        sensitive_covered: created.sensitiveCovered,
      };
    }

    case 'token.list':
      sweepTokens(ctx.db);
      return listTokensFull(ctx).map(describeToken);

    case 'token.revoke':
      if (!revokeAndRotate(ctx, op.id)) throw new HushError(t('jeton introuvable ou déjà révoqué : {id}', { id: op.id }));
      return { revoked: true, id: op.id };

    case 'token.purge':
      return purgeTokens(ctx);

    case 'token.rotate': {
      const created = rotateToken(ctx, op.id);
      return {
        ...describeToken(created.row),
        token: created.token,
        items_wrapped: created.items,
        sensitive: created.sensitive,
        sensitive_covered: created.sensitiveCovered,
        replaced: op.id,
      };
    }

    case 'backup':
      throw new HushError(t('la sauvegarde ne passe pas par une transaction'));

    case 'audit.retention': {
      const plan = planRetention(ctx, op.keepDays);
      const base = readAuditBase(ctx);
      return {
        keep_days: op.keepDays,
        total: readAudit(ctx, { limit: 0 }).total,
        removable: plan.remove.length,
        keep: plan.keep,
        skip: plan.skip ?? null,
        base: base.base,
        base_problem: base.problem ?? null,
      };
    }

    case 'audit.export': {
      const plan = planRetention(ctx, op.keepDays);
      if (plan.skip || !plan.base) return { exported: 0, reason: plan.skip ?? t('rien à exporter') };
      const rows = decryptRows(ctx, plan.remove);
      const archive: AuditExport = {
        vault_id: ctx.meta.vaultId,
        exported_at: Date.now(),
        entries: rows.length,
        base: plan.base,
        rows,
      };
      writeArchive(op.dest, archive, op.force === true);
      // Relire ce qu'on vient d'écrire : une archive illisible ne vaut rien.
      const reread = JSON.parse(readFileSync(op.dest, 'utf8')) as AuditExport;
      if (reread.entries !== rows.length || reread.base?.seq !== plan.base.seq) {
        rmSync(op.dest, { force: true });
        throw new HushError(t('archive illisible après écriture — rien ne sera purgé'));
      }
      return { path: op.dest, entries: rows.length, base: plan.base };
    }

    case 'audit.prune': {
      const plan = planRetention(ctx, op.keepDays);
      if (plan.skip || !plan.base) return { purged: 0, reason: plan.skip ?? t('rien à purger') };
      if (!existsSync(op.archive)) throw new HushError(t('aucune archive {archive}', { archive: op.archive }));
      const archive = JSON.parse(readFileSync(op.archive, 'utf8')) as AuditExport;
      if (archive.vault_id !== ctx.meta.vaultId) throw new HushError(t('l’archive vient d’un autre coffre'));
      if (archive.base?.seq !== plan.base.seq || archive.base?.hash !== plan.base.hash) {
        throw new HushError(t('l’archive ne correspond pas à ce qui serait purgé — refais « hush audit export »'));
      }
      // Ligne à ligne : le nombre annoncé ne prouve pas que l'archive les contient.
      const expected = JSON.parse(JSON.stringify(decryptRows(ctx, plan.remove))) as unknown;
      if (archive.entries !== plan.remove.length || !isDeepStrictEqual(archive.rows, expected)) {
        throw new HushError(t('l’archive ne couvre pas exactement les entrées à purger — refais « hush audit export »'));
      }
      // `dryRun` valide tout sans rien supprimer : la CLI s'en sert pour
      // annoncer une purge qui sera réellement possible, et un refus laisse
      // alors sa trace dans le journal.
      if (op.dryRun === true) return { purged: 0, kept: plan.keep, base: plan.base, would_purge: plan.remove.length };
      const purged = applyRetention(ctx, plan, actor ?? { kind: 'local' });
      return { purged, kept: plan.keep, base: plan.base };
    }

    case 'requests':
      return listRequests(ctx, { pendingOnly: op.pendingOnly === true });

    case 'approve':
      return approveRequest(ctx, op.id, {
        digest: op.digest,
        ttlSeconds: op.ttlSeconds,
        uses: op.uses,
        allowSensitive: op.allowSensitive === true,
      });

    case 'deny':
      return denyRequest(ctx, op.id);

    case 'proposals':
      return listProposals(ctx, { pendingOnly: op.pendingOnly === true });

    case 'proposal.reveal':
      return revealProposal(ctx, op.id);

    case 'proposal.accept':
      return acceptProposal(ctx, op.id, op.digest);

    case 'proposal.reject':
      return rejectProposal(ctx, op.id);

    case 'audit': {
      const report = readAudit(ctx, op.filter ?? {});
      const names = new Map<string, string | null>();
      const tokenName = (id: string): string | null => {
        if (!names.has(id)) names.set(id, getTokenFull(ctx, id)?.name ?? null);
        return names.get(id) ?? null;
      };
      const entries = labelActors(ctx.db, report.entries, tokenName);
      // Journal et clé effacés ensemble, le déverrouillage en recrée une paire :
      // la chaîne est alors « ok », seul le sceau du coffre le voit.
      if (checkIntegrity(ctx) === 'ok') return { ...report, entries };
      const problem = t('le coffre a été modifié hors de Hush : le journal a pu être effacé — lance « hush doctor »');
      return { ...report, state: 'altéré', problems: [...report.problems, problem], entries };
    }
  }
}

export async function executeAdminOp(ctx: VaultContext, op: AdminDataOp, actor?: AuditActor): Promise<unknown> {
  if (op.op === 'token.create' || op.op === 'token.rotate' || op.op === 'approve' || op.op === 'proposal.accept') assertNotProvisional(ctx.db);
  // VACUUM INTO refuse de tourner dans une transaction : la sauvegarde consigne elle-même.
  if (op.op === 'backup') {
    verifyIntegrity(ctx);
    try {
      return createBackup(ctx, op.dest, actor ?? { kind: 'local' });
    } catch (error) {
      auditQuietly(ctx.db, { actor: actor ?? { kind: 'local' }, action: 'backup', outcome: outcomeOf(error), detail: messageOf(error) }, ctx);
      throw error;
    }
  }
  const logged = actor !== undefined && !UNLOGGED_ADMIN.has(op.op);
  // Une purge refusée (archive périmée, archive d'un autre coffre) est un
  // événement de sécurité : elle laisse une trace, sans quoi une tentative
  // répétée serait invisible. Le succès, lui, est consigné par applyRetention.
  // Une purge refusée (archive périmée, autre coffre) est un événement de
  // sécurité, dry run compris : sans trace, une tentative répétée serait invisible.
  const refusalLogged = op.op === 'audit.prune';
  // Nom lu avant l'opération : une rotation remplace le jeton.
  const item = logged ? adminItem(ctx, op) : null;
  try {
    // Un jeton modifié hors de Hush perd ses clés avant que sa rotation soit
    // refusée : dans la transaction, le refus annulerait ce nettoyage.
    if (op.op === 'token.rotate') {
      atomic(ctx.db, () => {
        verifyIntegrity(ctx);
        maintainKeys(ctx);
      });
    }
    return atomic(ctx.db, () => {
      // Dans la transaction : rien ne change le fichier entre le contrôle et la
      // purge, et un refus passe par le journal.
      if (op.op === 'audit.export' || op.op === 'audit.prune' || op.op === 'audit.retention') verifyIntegrity(ctx);
      const result = runAdmin(ctx, op, actor);
      if (logged) {
        const created = op.op === 'token.create' || op.op === 'token.rotate' ? (result as { id: string }).id : null;
        const detail =
          created && op.op === 'token.rotate'
            ? t('nouveau jeton {created}', { created })
            : op.op === 'approve'
              ? grantDetail(result as AccessRequest)
              : op.op === 'proposal.accept' || op.op === 'proposal.reject'
                ? t('proposé par {requester}', { requester: (result as Proposal).requester })
                : null;
        const target = op.op === 'token.create' ? { ...item, id: created! } : item;
        // Consulter le journal est consigné après coup : le rapport rendu ne s'inclut pas lui-même.
        appendAudit(ctx.db, { actor, action: op.op, item: target, outcome: 'ok', detail }, ctx);
      }
      return result;
    });
  } catch (error) {
    if (logged || refusalLogged) {
      auditQuietly(ctx.db, { actor: actor ?? { kind: 'local' }, action: op.op, item, outcome: outcomeOf(error), detail: messageOf(error) }, ctx);
    }
    throw error;
  }
}

function runOp(ctx: VaultContext, op: DataOp): unknown {
  switch (op.op) {
    case 'add': {
      const item = addItem(ctx, op.options);
      syncTokenKeys(ctx, item.id, item.payload);
      return toSummary(item);
    }

    case 'get': {
      const item = findItem(ctx, op.name);
      if (!item) throw new HushError(t('aucun item nommé « {name} »', { name: op.name }));
      return toFull(item);
    }

    case 'list': {
      const all = listItems(ctx, op.trash === true);
      const filtered = op.tag ? all.filter((item) => item.payload.tags.includes(op.tag!)) : all;
      return filtered.map(toSummary);
    }

    case 'edit': {
      const item = editItem(ctx, op.name, op.patch);
      syncTokenKeys(ctx, item.id, item.payload);
      return toSummary(item);
    }

    case 'rm': {
      // La corbeille est une révocation : plus aucun jeton ne garde la
      // clé de l'item, et elle est renouvelée par maintainKeys juste après. Un
      // « restore » réattribue la clé aux jetons qui couvrent encore l'item.
      const item = removeItem(ctx, op.name);
      const holders = listTokenIdsForItem(ctx.db, item.id);
      dropItemKeys(ctx.db, item.id);
      if (holders.length) markRotation(ctx.db, item.id);
      return toSummary(item);
    }

    case 'restore': {
      const item = restoreItem(ctx, op.name);
      syncTokenKeys(ctx, item.id, item.payload);
      return toSummary(item);
    }

    case 'purge': {
      const item = purgeItem(ctx, op.name);
      dropItemKeys(ctx.db, item.id);
      return toSummary(item);
    }

    case 'history': {
      const history = itemHistory(ctx, op.name);
      return { item: toSummary(history.item), versions: history.versions as VersionInfo[] };
    }

    case 'rollback': {
      // Une ancienne version peut avoir d'autres tags ou un autre type :
      // le périmètre des jetons doit suivre, comme après une édition.
      const item = rollbackItem(ctx, op.name, op.version);
      syncTokenKeys(ctx, item.id, item.payload);
      return toSummary(item);
    }

    default:
      throw new HushError(t('opération inconnue'));
  }
}
