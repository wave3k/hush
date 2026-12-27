// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * « hush review » : les demandes en attente, l'une après l'autre, avec une réponse
 * à chacune (accorder, refuser, plus tard). C'est aussi le contenu de la fenêtre
 * d'approbation.
 */
import { HushError } from './errors.ts';
import { t } from './i18n.ts';
import type { AdminDataOp } from './ops.ts';
import * as ui from './output.ts';
import { describeClaim, describeTarget, type AccessRequest } from './requests.ts';
import { proposalRows, type Proposal } from './proposals.ts';
import { safeLines, safeText } from './text.ts';
import { parseTtl } from './tokens.ts';

const PASSWORD_TRIES = 3;

export interface ReviewIo {
  say(line: string): void;
  ask(label: string): Promise<string>;
  askHidden(label: string): Promise<string>;
}

export interface ReviewVault {
  /** Où sont les demandes : un chemin ou « nom (ssh://hôte) ». */
  label: string;
  /** Mot de passe à présenter aux appels suivants ; null l'oublie. */
  usePassword(password: string | null): void;
  call<T>(op: AdminDataOp): Promise<T>;
}

export interface ReviewResult {
  approved: number;
  denied: number;
  later: number;
}

/** Ce que l'humain lit avant de répondre. Tout vient de l'agent ou du coffre : nettoyé. */
export function requestLines(request: AccessRequest): string[] {
  const claim = describeClaim(request);
  return [
    t('{requester} demande {target}', {
      requester: ui.bright(safeText(request.requester)),
      target: ui.bright(safeText(describeTarget(request))),
    }),
    ui.dim(t('  raison déclarée : {reason}', { reason: safeText(request.reason || '—') })),
    ...(claim
      ? [
          t('  annonce de l’agent : {claim}', { claim: safeText(claim) }),
          ui.dim(t('  (non vérifiée : l’accès accordé ne se limite pas à cet usage)')),
        ]
      : []),
    ui.dim(t('  secrets ouverts : {n}', { n: request.matches ?? 0 })),
  ];
}

export const sensitiveLine = (request: AccessRequest): string =>
  ui.warn(t('  inclut des secrets sensibles — {names}', { names: safeText(request.sensitive.join(', ')) }));

const isYes = (answer: string): boolean => answer.trim().toLowerCase() === t('oui');

type Call = ReviewVault['call'];

/**
 * Les secrets proposés. Un coffre distant plus ancien ne connaît pas l'opération :
 * il n'a alors aucune proposition.
 */
export async function fetchProposals(call: Call, options: { pendingOnly: boolean }): Promise<Proposal[]> {
  try {
    return await call<Proposal[]>({ op: 'proposals', ...options });
  } catch (error) {
    if (error instanceof HushError) return [];
    throw error;
  }
}

/** Ajouter le secret proposé, le refuser, ou y revenir. La valeur ne s'affiche que sur demande. */
export async function decideProposal(vault: { call: Call }, io: ReviewIo, proposal: Proposal): Promise<keyof ReviewResult> {
  io.say('');
  for (const { label, text, tone } of proposalRows(proposal)) {
    const line = `  ${label.padEnd(12)}${text}`;
    io.say(tone === 'amber' ? ui.warn(line) : tone === 'dim' ? ui.dim(line) : line);
  }
  io.say('');
  for (;;) {
    const answer = (await io.ask(t('[a] ajouter · [v] voir la valeur · [r] refuser · [Entrée] plus tard : '))).trim().toLowerCase();
    if (answer === '') return 'later';
    if (answer === 'v') {
      const { value } = await vault.call<{ value: string }>({ op: 'proposal.reveal', id: proposal.id });
      io.say(safeLines(value));
    } else if (answer === 'r' || answer === 'd') {
      await vault.call({ op: 'proposal.reject', id: proposal.id });
      io.say(`${ui.ok('✓')} ${t('Demande {id} refusée', { id: proposal.id })}`);
      return 'denied';
    } else if (answer === 'a') {
      if (proposal.exists) {
        io.say(ui.warn(t('ce nom est déjà pris (corbeille comprise) : impossible à ajouter')));
        continue;
      }
      await vault.call({ op: 'proposal.accept', id: proposal.id, digest: proposal.digest });
      io.say(`${ui.ok('✓')} ${t('« {name} » ajouté au coffre', { name: safeText(proposal.name) })}`);
      return 'approved';
    }
  }
}

/** Les demandes d'accès, puis les secrets proposés : les premières expirent bien plus tôt. */
type Pending = AccessRequest | Proposal;

async function fetchPending(vault: ReviewVault): Promise<Pending[]> {
  const requests = await vault.call<AccessRequest[]>({ op: 'requests', pendingOnly: true });
  return [...(await fetchProposals(vault.call, { pendingOnly: true })), ...requests];
}

/** Demande le mot de passe et lit les demandes. Null : l'humain a laissé vide. */
async function open(vault: ReviewVault, io: ReviewIo): Promise<Pending[] | null> {
  for (let left = PASSWORD_TRIES; ; left -= 1) {
    const password = await io.askHidden(t('Mot de passe maître (vide : plus tard) : '));
    if (!password) return null;
    vault.usePassword(password);
    try {
      return await fetchPending(vault);
    } catch (error) {
      vault.usePassword(null);
      // Code 2 : refus. Un coffre distant ne rend pas une AuthError, seulement son code.
      if (!(error instanceof HushError) || error.code !== 2 || left <= 1) throw error;
      io.say(ui.bad(error.message));
    }
  }
}

async function askUntil<T>(io: ReviewIo, label: string, read: (answer: string) => T): Promise<T> {
  for (;;) {
    try {
      return read((await io.ask(label)).trim());
    } catch (error) {
      if (!(error instanceof HushError)) throw error;
      io.say(ui.bad(error.message));
    }
  }
}

const readTtl = (answer: string): number | null => (answer ? parseTtl(answer) : parseTtl('10m'));

function readUses(answer: string): number | null {
  if (!answer) return 1;
  if (answer === 'unlimited' || answer === t('illimité')) return null;
  const uses = Number(answer);
  if (!Number.isInteger(uses) || uses < 1) throw new HushError(t('un nombre entier positif, ou « unlimited »'));
  return uses;
}

async function decide(vault: ReviewVault, io: ReviewIo, request: AccessRequest): Promise<keyof ReviewResult | 'again'> {
  io.say('');
  for (const line of requestLines(request)) io.say(line);
  if (request.matches === 0) io.say(ui.warn(t('  aucun secret ne correspond')));
  if (request.sensitive.length > 0) io.say(sensitiveLine(request));
  io.say('');

  let choice = '';
  while (!choice) {
    const answer = (await io.ask(t('[a] accorder · [r] refuser · [Entrée] plus tard : '))).trim().toLowerCase();
    // « d » (deny) et « r » (refuser) valent dans les deux langues.
    choice = { '': 'later', a: 'approve', r: 'deny', d: 'deny' }[answer] ?? '';
  }

  if (choice === 'later') return 'later';
  if (choice === 'deny') {
    await vault.call({ op: 'deny', id: request.id });
    io.say(`${ui.ok('✓')} ${t('Demande {id} refusée', { id: request.id })}`);
    return 'denied';
  }

  const ttlSeconds = await askUntil(io, t('Durée [10m] : '), readTtl);
  const uses = await askUntil(io, t('Nombre d’usages, ou « unlimited » [1] : '), readUses);
  if (request.sensitive.length > 0) {
    io.say(sensitiveLine(request));
    if (!isYes(await io.ask(t('Accorder quand même ? Tape « oui » pour confirmer : ')))) return 'again';
  }
  // L'accord porte sur ce qui vient d'être affiché : son empreinte part avec lui.
  await vault.call({
    op: 'approve',
    id: request.id,
    digest: request.digest,
    ttlSeconds,
    uses,
    allowSensitive: request.sensitive.length > 0,
  });
  io.say(
    `${ui.ok('✓')} ${t('Accès accordé à {requester} pour {target}', {
      requester: ui.bright(safeText(request.requester)),
      target: ui.bright(safeText(describeTarget(request))),
    })}`,
  );
  return 'approved';
}

/** Traite les demandes jusqu'à ce qu'il n'en reste plus de nouvelle, celles arrivées entre-temps comprises. */
export async function review(vault: ReviewVault, io: ReviewIo): Promise<ReviewResult> {
  const result: ReviewResult = { approved: 0, denied: 0, later: 0 };
  const skipped = new Set<string>();

  io.say(ui.bright(t('Hush — demandes d’accès')));
  io.say(ui.dim(vault.label));
  io.say(ui.dim(t('Leur contenu est chiffré : il s’affiche après le mot de passe.')));

  let pending = await open(vault, io);
  if (pending === null) return { ...result, later: 1 };
  if (pending.length === 0) io.say(ui.dim(t('aucune demande en attente')));

  for (;;) {
    // La plus ancienne d'abord : elle expire la première.
    const request = pending.filter((entry) => !skipped.has(entry.id)).at(-1);
    if (!request) return result;
    try {
      const outcome = request.kind === 'add' ? await decideProposal(vault, io, request) : await decide(vault, io, request);
      if (outcome !== 'again') result[outcome] += 1;
      if (outcome === 'later') skipped.add(request.id);
    } catch (error) {
      // Expirée, traitée ailleurs ou modifiée : le dire, puis relire la liste.
      if (!(error instanceof HushError)) throw error;
      io.say(ui.bad(error.message));
    }
    pending = await fetchPending(vault);
  }
}
