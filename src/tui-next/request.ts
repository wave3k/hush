// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * Fenêtre de demande d'accès, prototype « guichet ».
 *
 * Ce fichier ne dessine rien : il décide quoi afficher et ce qu'une touche
 * fait. Les règles de sécurité viennent de la TUI actuelle, partagées et non
 * réécrites : délai d'armement, Entrée n'approuve jamais, pas d'accord si
 * l'avertissement ne tient pas en entier à l'écran.
 */
import { t } from '../i18n.ts';
import { describeClaim, type AccessRequest } from '../requests.ts';
import { safeText } from '../text.ts';
import { truncate, width, wrap } from '../tui/canvas.ts';
import {
  formatGrantTtl,
  formatGrantUses,
  GRANT_TTL_CHOICES,
  GRANT_USES_CHOICES,
  REQUEST_ARM_MS,
  requestModal,
} from '../tui/state.ts';

export type RequestView = ReturnType<typeof requestModal>;
export type Action = 'none' | 'redraw' | 'approve' | 'deny' | 'later';
export type Tone = 'text' | 'bright' | 'dim' | 'accent' | 'green' | 'red' | 'amber' | 'border';

/** Une ligne de la fiche : des morceaux, chacun avec sa teinte. */
export type Line = Array<{ text: string; tone: Tone; bar?: boolean; selected?: boolean }>;

export const openRequest = (request: AccessRequest, now = Date.now()): RequestView => ({
  ...requestModal(request),
  openedAt: now,
});

export interface Sheet {
  width: number;
  lines: Line[];
  /** Faux : l'avertissement est coupé, « o » doit être refusé. */
  warningFits: boolean;
}

const MAX_WIDTH = 66;
const LABEL = 8;

function warningText(request: AccessRequest): string | null {
  if (request.sensitive.length > 0) {
    const list = request.sensitive.map(safeText).join(', ');
    return `⚠ ${
      request.sensitive.length === 1
        ? t('inclut 1 secret sensible : {list}', { list })
        : t('inclut {n} secrets sensibles : {list}', { n: request.sensitive.length, list })
    }`;
  }
  const many = request.kind === 'tag' && (request.matches ?? 0) > 1;
  return many ? `⚠ ${t('ouvre {n} secrets d’un coup', { n: request.matches ?? 0 })}` : null;
}

const remaining = (expiresAt: number, now: number): string => {
  const seconds = Math.max(0, Math.ceil((expiresAt - now) / 1000));
  return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')}`;
};

/** Compose la fiche pour un terminal de `cols` × `rows`. */
export function sheet(view: RequestView, cols: number, rows: number, now = Date.now()): Sheet {
  const request = view.request;
  const w = Math.min(MAX_WIDTH, cols - 2);
  const inner = w - 4;
  const value = inner - LABEL;

  const field = (label: string, text: string, tone: Tone): Line => [
    { text: label.padEnd(LABEL), tone: 'dim' },
    { text: truncate(text, value), tone },
  ];

  const target =
    request.kind === 'tag'
      ? `#${safeText(request.target)} · ${t('{n} secrets', { n: request.matches ?? '?' })}`
      : safeText(request.target);

  const warning = warningText(request);
  const warningLines = warning ? wrap(warning, inner) : [];

  const duration = `${t('Durée')} ‹ ${formatGrantTtl(GRANT_TTL_CHOICES[view.ttlSel]!)} ›`;
  const uses = `${t('Usages')} ‹ ${formatGrantUses(GRANT_USES_CHOICES[view.usesSel]!)} ›`;
  const choices: Line = [
    { text: duration, tone: view.focus === 0 ? 'accent' : 'text', selected: view.focus === 0 },
    { text: '   ', tone: 'text' },
    { text: uses, tone: view.focus === 1 ? 'accent' : 'text', selected: view.focus === 1 },
  ];

  const keys: Line = [];
  for (const [key, label] of [
    ['o', t('accorder')],
    ['x', t('refuser')],
    ['←→', t('régler')],
    ['esc', t('plus tard')],
  ] as const) {
    keys.push({ text: key, tone: 'bright' }, { text: ` ${label}  `, tone: 'dim' });
  }

  const head: Line = [
    { text: t('GUICHET'), tone: 'accent' },
    {
      text: `${request.id.slice(0, 8)} · ${remaining(request.expires_at, now)}`.padStart(inner - width(t('GUICHET'))),
      tone: 'dim',
    },
  ];

  // Tout ce qui compte est réservé ; la raison de l'agent prend ce qui reste.
  const base = 2 /* cadre */ + 1 /* tête */ + 3 /* De, Veut, Valeur */ + warningLines.length + 1 /* choix */ + 1 /* touches */ + (view.error ? 1 : 0);

  // L'usage annoncé passe avant la raison : c'est lui qui dit où ira le secret.
  // Il se réduit sur un petit écran, sans jamais faire déborder l'avertissement.
  const claim = describeClaim(request);
  const claimLines: Line[] = [];
  if (claim) {
    const all = wrap(safeText(claim), value);
    const max = Math.max(1, Math.min(4, rows - base - 2 /* mise en garde, raison */));
    const cut = all.length > max;
    const kept = cut ? [...all.slice(0, max - 1), all.slice(max - 1).join(' ')] : all;
    claimLines.push(...kept.map((line, i) => field(i === 0 ? t('Annonce') : '', line, cut && i === kept.length - 1 ? 'amber' : 'bright')));
    claimLines.push(field('', t('non vérifiée : l’accès ne s’y limite pas'), 'dim'));
  }
  const fixed = base + claimLines.length;

  const reason = wrap(`« ${safeText(request.reason || t('(aucune raison donnée)'))} »`, value);
  const room = Math.max(1, Math.min(4, rows - fixed));
  const shown = reason.length > room ? reason.slice(0, Math.max(0, room - 1)) : reason;
  const said: Line[] = shown.map((line, i) => field(i === 0 ? t('Dit') : '', line, 'text'));
  if (shown.length < reason.length) {
    said.push(field(shown.length === 0 ? t('Dit') : '', t('… {n} de plus', { n: reason.length - shown.length }), 'amber'));
  }

  const air = rows - fixed - said.length;
  const blank: Line = [];
  const lines: Line[] = [
    head,
    ...(air > 0 ? [blank] : []),
    field(t('De'), safeText(request.requester), 'bright'),
    field(t('Veut'), target, 'bright'),
    ...claimLines,
    ...said,
    // La valeur n'est jamais ici : une barre pleine, de longueur fixe.
    [{ text: t('Valeur').padEnd(LABEL), tone: 'dim' }, { text: ' '.repeat(Math.min(20, value)), tone: 'border', bar: true }],
    ...(air > 1 ? [blank] : []),
    ...warningLines.map((text): Line => [{ text, tone: 'amber' }]),
    choices,
    ...(view.error ? [[{ text: truncate(view.error, inner), tone: 'red' }] as Line] : []),
    ...(air > 2 ? [blank] : []),
    keys,
  ];

  return { width: w, lines, warningFits: lines.length + 2 <= rows };
}

const clamp = (n: number, max: number): number => Math.max(0, Math.min(max, n));

/** `key` : les noms d'OpenTUI (`return`, `escape`, `left`…). Modifie `view`. */
export function press(view: RequestView, key: string, screen: Sheet, now = Date.now()): Action {
  // « Plus tard » ne donne rien : toujours permis. Tout le reste attend que la demande ait pu être lue.
  if (key === 'escape') return 'later';
  if (now - view.openedAt < REQUEST_ARM_MS) return 'none';
  view.error = undefined;

  switch (key) {
    case 'up':
    case 'down':
    case 'tab':
    case 'k':
    case 'j':
      view.focus = view.focus === 0 ? 1 : 0;
      return 'redraw';
    case 'left':
    case 'right':
    case 'h':
    case 'l': {
      const step = key === 'left' || key === 'h' ? -1 : 1;
      if (view.focus === 0) view.ttlSel = clamp(view.ttlSel + step, GRANT_TTL_CHOICES.length - 1);
      else view.usesSel = clamp(view.usesSel + step, GRANT_USES_CHOICES.length - 1);
      return 'redraw';
    }
    case 'x':
    case 'n':
      return 'deny';
    case 'return':
    case 'enter':
    case 'kpenter':
      view.error = t('o pour accorder, x pour refuser');
      return 'redraw';
    case 'o':
      if (!screen.warningFits) {
        view.error = t('l’avertissement ne tient pas à l’écran — agrandis le terminal');
        return 'redraw';
      }
      return 'approve';
    default:
      return 'redraw';
  }
}

/**
 * La plus ancienne demande non repoussée. Le coffre les liste de la plus récente
 * à la plus ancienne : sans cela, un flot de demandes laisserait expirer les
 * premières arrivées.
 */
export const nextRequest = (pending: AccessRequest[], later: ReadonlySet<string>): AccessRequest | undefined =>
  pending.findLast((request) => !later.has(request.id));

/** Le tampon posé sur la fiche une fois la décision prise. */
export const stamp = (decision: 'approve' | 'deny'): { text: string; tone: Tone } =>
  decision === 'approve' ? { text: t('ACCORDÉ'), tone: 'green' } : { text: t('REFUSÉ'), tone: 'red' };
