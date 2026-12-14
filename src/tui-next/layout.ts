// SPDX-License-Identifier: AGPL-3.0-or-later
/** Ce que les écrans partagent : zones cliquables, découpes, glissement d'entrée. */
import { width } from '../tui/canvas.ts';
import type { State } from './model.ts';
import { DURATION, mix, progress } from './motion.ts';

export interface Zone {
  x: number;
  y: number;
  w: number;
  kind: 'page' | 'folder' | 'item' | 'row';
  index: number;
}

/** Décalage des contenus quand on change de page : ils arrivent par la droite. */
export const slideIn = (state: State, now: number): number => mix(6, 0, progress(state.pageAt, DURATION.page, now));

/** Rangées déjà posées : la liste se remplit de haut en bas. */
export const dealt = (state: State, rows: number, now: number): number => Math.ceil(progress(state.pageAt, DURATION.rows, now) * rows);

/** Première rangée visible pour que la sélection reste à l'écran. */
export const windowStart = (count: number, selected: number, rows: number): number =>
  Math.max(0, Math.min(selected - Math.floor(rows / 2), count - rows));

/** Début de `text` qui tient dans `max` colonnes. */
export function takeWidth(text: string, max: number): string {
  let out = '';
  for (const char of text) {
    if (width(out + char) > max) break;
    out += char;
  }
  return out;
}

/** Coupe sans chercher les espaces : une clé n'en a pas, et aucun caractère ne doit se perdre. */
export function wrapHard(text: string, max: number): string[] {
  const out: string[] = [];
  let rest = text;
  while (rest) {
    const part = takeWidth(rest, Math.max(1, max)) || [...rest][0]!;
    out.push(part);
    rest = rest.slice(part.length);
  }
  return out;
}

/** Jauge de `size` cases remplie à `ratio`. */
export const gauge = (ratio: number, size: number): [string, string] => {
  const full = Math.max(0, Math.min(size, Math.round(ratio * size)));
  return ['━'.repeat(full), '─'.repeat(size - full)];
};
