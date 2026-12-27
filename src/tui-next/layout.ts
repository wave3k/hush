// SPDX-License-Identifier: AGPL-3.0-or-later
/** Ce que les écrans partagent : zones cliquables, découpes, glissement d'entrée. */
import { t } from '../i18n.ts';
import { formatDate, relativeTime } from '../output.ts';
import { safeLines, safeText } from '../text.ts';
import { width, wrap, wrapHard } from '../tui/canvas.ts';
import type { Detail, State } from './model.ts';
import { DURATION, mix, progress } from './motion.ts';

export interface Zone {
  x: number;
  y: number;
  w: number;
  kind: 'page' | 'folder' | 'item' | 'row' | 'site' | 'github';
  index: number;
}

/** Décalage des contenus quand on change de page : ils arrivent par la droite. */
export const slideIn = (state: State, now: number): number => mix(6, 0, progress(state.pageAt, DURATION.page, now));

/** Rangées déjà posées : la liste se remplit de haut en bas. */
export const dealt = (state: State, rows: number, now: number): number => Math.ceil(progress(state.pageAt, DURATION.rows, now) * rows);

/** Première rangée visible pour que la sélection reste à l'écran. */
export const windowStart = (count: number, selected: number, rows: number): number =>
  Math.max(0, Math.min(selected - Math.floor(rows / 2), count - rows));

export { takeWidth, wrapHard } from '../tui/canvas.ts';

/** Jauge de `size` cases remplie à `ratio`. */
export const gauge = (ratio: number, size: number): [string, string] => {
  const full = Math.max(0, Math.min(size, Math.round(ratio * size)));
  return ['━'.repeat(full), '─'.repeat(size - full)];
};

export interface DetailLine {
  label: string;
  text: string;
  /** La valeur a sa propre peinture : barre, puis découverte. */
  kind: 'text' | 'loading' | 'hidden' | 'value';
}

export interface DetailSheet {
  w: number;
  h: number;
  inner: number;
  /** Colonnes du texte, à droite des étiquettes. */
  span: number;
  lines: DetailLine[];
  view: number;
  offset: number;
  max: number;
}

/**
 * La fiche d'un secret, ligne par ligne, et la fenêtre qui s'en voit. La
 * peinture et le défilement passent par ici.
 */
export function detailSheet(entry: Detail, cols: number, rows: number): DetailSheet {
  const w = Math.min(76, cols - 4);
  const inner = w - 6;
  const span = inner - 13;
  const { summary, full } = entry;
  const lines: DetailLine[] = [];
  const push = (label: string, texts: string[], kind: DetailLine['kind'] = 'text') =>
    texts.forEach((text, index) => lines.push({ label: index === 0 ? label : '', text, kind }));

  const fields: Array<[string, string]> = [
    [t('Identifiant'), full?.username ?? ''],
    ['URL', full?.url ?? ''],
    [t('Tags'), summary.tags.map((tag) => `#${tag}`).join(' ')],
    [t('Modifié'), `${formatDate(summary.updated_at)} · ${relativeTime(summary.updated_at)}`],
  ];
  for (const [label, value] of fields) if (value) push(label, [safeText(value)]);
  push('', ['']);

  if (!full) push(t('Valeur'), [t('lecture du coffre…')], 'loading');
  else if (entry.revealedAt === null) push(t('Valeur'), [''], 'hidden');
  else {
    const value = safeLines(full.value).split('\n').flatMap((line) => (line ? wrapHard(line, span) : ['']));
    push(t('Valeur'), value, 'value');
  }
  if (full?.notes) {
    push('', ['']);
    push(t('Notes'), wrap(full.notes, span));
  }

  // Cadre, nom et filet prennent quatre rangées ; la fiche a la hauteur de son contenu.
  const h = Math.min(rows - 4, lines.length + 4);
  const view = Math.max(1, h - 4);
  const max = Math.max(0, lines.length - view);
  return { w, h, inner, span, lines, view, offset: Math.max(0, Math.min(entry.scroll ?? 0, max)), max };
}
