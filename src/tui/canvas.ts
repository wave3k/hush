// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * Petit moteur d'écran : une grille de cellules, rendue en une seule écriture
 * ANSI. Pas de dépendance, pas de curseur, pas de clignotement.
 */

import type { Hit } from './state.ts';
import { safeLines, safeText } from '../text.ts';
import { SIGNAL, LOGO_BEVEL, LOGO_RAMP, colorSeq, colorValue } from '../palette.ts';

export interface Style {
  fg?: number;
  bg?: number;
  bold?: boolean;
}

interface Cell {
  ch: string;
  fg: number;
  bg: number;
  bold: boolean;
  /** 1 ou 2 colonnes pour une tête, 0 pour la seconde moitié d'un caractère large. */
  w: number;
  /** Seconde moitié d'un caractère large : rien n'est écrit au terminal. */
  cont: boolean;
}

/**
 * Une rampe neutre, un seul accent, trois couleurs d'état.
 * L'accent marque le focus et la sélection. Le reste reste gris.
 */
export const C = {
  border: colorValue(SIGNAL.border),
  dim: colorValue(SIGNAL.dim),
  text: colorValue(SIGNAL.text),
  bright: colorValue(SIGNAL.bright),
  title: colorValue(SIGNAL.bright),
  accent: colorValue(SIGNAL.accent),
  green: colorValue(SIGNAL.green),
  red: colorValue(SIGNAL.red),
  amber: colorValue(SIGNAL.amber),
  bgSel: colorValue(SIGNAL.bgSel),
  bgModal: colorValue(SIGNAL.bgModal),
  bgBar: colorValue(SIGNAL.bgBar),
  black: colorValue(SIGNAL.black),
} as const;

/** Rampe « signal » : du jaune pâle à l’or sombre, du haut vers le bas des lettres. */
const EMBER = LOGO_RAMP.map((swatch) => colorValue(swatch));
export const emberAt = (t: number): number =>
  EMBER[Math.max(0, Math.min(EMBER.length - 1, Math.round(t * (EMBER.length - 1))))];

/** Tons du relief (signal) : socle, ombre, reflet, contour. */
const BEVEL = {
  base: colorValue(LOGO_BEVEL.base),
  baseEdge: colorValue(LOGO_BEVEL.baseEdge),
  shadow: colorValue(LOGO_BEVEL.shadow),
  highlight: colorValue(LOGO_BEVEL.highlight),
  shade: colorValue(LOGO_BEVEL.shade),
  edge: colorValue(LOGO_BEVEL.edge),
} as const;
/**
 * Police du mot : 5 lignes, trait de 2 cellules. Chaque lettre est aussi large
 * que haute, ce qui donne des blocs bien denses une fois empilés.
 */
const GLYPHS: Record<string, string[]> = {
  C: ['█████', '██   ', '██   ', '██   ', '█████'],
  O: ['█████', '██ ██', '██ ██', '██ ██', '█████'],
  L: ['██   ', '██   ', '██   ', '██   ', '█████'],
  D: ['████ ', '██ ██', '██ ██', '██ ██', '████ '],
  V: ['██ ██', '██ ██', '██ ██', ' ███ ', '  █  '],
  A: ['█████', '██ ██', '█████', '██ ██', '██ ██'],
  U: ['██ ██', '██ ██', '██ ██', '██ ██', '█████'],
  T: ['█████', '  █  ', '  █  ', '  █  ', '  █  '],
  H: ['██ ██', '██ ██', '█████', '██ ██', '██ ██'],
  S: ['█████', '██   ', '█████', '   ██', '█████'],
};


const WORD = 'HUSH';
const LETTER_ROWS = 5;

/** Chaque caractère est soit plein, soit vide : on travaille sur des booléens. */
type Mask = boolean[][];

function wordMask(): Mask {
  const rows: Mask = Array.from({ length: LETTER_ROWS }, () => []);
  [...WORD].forEach((ch) => {
    const glyph = GLYPHS[ch]!;
    for (let y = 0; y < LETTER_ROWS; y += 1) {
      // Deux colonnes entre les lettres : le bloc respire et reste lisible.
      if (rows[y]!.length > 0) rows[y]!.push(false, false);
      const line = glyph[y]!.padEnd(5, ' ').slice(0, 5);
      for (const cell of line) rows[y]!.push(cell === '█');
    }
  });
  return rows;
}

const emptyLike = (mask: Mask): Mask =>
  mask.map((row) => row.map(() => false));

const get = (mask: Mask, x: number, y: number): boolean =>
  y >= 0 && y < mask.length && x >= 0 && x < mask[y]!.length && mask[y]![x] === true;

/** Décalage d'un masque de `dx` colonnes et `dy` lignes vers le bas-droite. */
function shift(mask: Mask, dx: number, dy: number): Mask {
  const width = mask[0]!.length + dx;
  const out = emptyLike([...mask, ...Array.from({ length: dy }, () => mask[0]!.map(() => false))]);
  for (let y = 0; y < mask.length; y += 1) {
    for (let x = 0; x < mask[y]!.length; x += 1) {
      if (mask[y]![x]) out[y + dy]![x + dx] = true;
    }
  }
  void width;
  return out;
}

/**
 * Logo en relief à la Hermes-Agent, dans les tons braise de Hush.
 *
 * Méthode volontairement simple : trois masques booléens dérivés du même mot
 * — l'ombre (décalée), le socle (décalé d'un cran) et la face — puis une
 * composition cellule par cellule, de la couche la plus basse à la plus haute.
 * Aucune passe n'écrase une cellule déjà occupée par une couche supérieure.
 */
export function wordmark(): LogoLine[] {
  const face = wordMask();
  const height = face.length;
  const width = face[0]!.length;

  const depth = 1;
  const outWidth = width + depth + 1;
  const outHeight = height + depth + 1;

  type Cell = { ch: string; color: number };
  const canvas: Array<Array<Cell | null>> = Array.from({ length: outHeight }, () =>
    Array.from({ length: outWidth }, () => null),
  );

  const free = (x: number, y: number): boolean =>
    y >= 0 && y < outHeight && x >= 0 && x < outWidth && canvas[y]![x] === null;

  const paint = (x: number, y: number, cell: Cell): void => {
    if (free(x, y)) canvas[y]![x] = cell;
  };

  // 2. Socle : une semelle sous chaque lettre, avec son ombre à droite.
  //    Trait par trait (et non ligne entière) : chaque lettre garde son piédestal.
  const bottom = height - 1;
  for (let x = 0; x < width; x += 1) {
    if (!get(face, x, bottom)) continue;
    if (get(face, x - 1, bottom)) continue;

    let end = x;
    while (get(face, end, bottom)) end += 1;

    for (let i = x; i < end; i += 1) paint(i, bottom + 1, { ch: '▄', color: BEVEL.baseEdge });
    if (end < width) paint(end, bottom + 1, { ch: '▐', color: BEVEL.shadow });
  }

  // 3. Face : pleine, dégradé givré, rangée haute éclairée.
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      if (!get(face, x, y)) continue;
      // Dégradé purement vertical : le haut du bloc est givré, le bas bleu profond.
      // Un éclat supplémentaire n'est ajouté qu'au sommet réel de chaque lettre.
      const t = height === 1 ? 0 : y / (height - 1);
      const isTop = !get(face, x, y - 1) && !get(face, x - 1, y) && !get(face, x + 1, y);
      const color = isTop ? BEVEL.highlight : emberAt(0.15 + t * 0.85);
      canvas[y]![x] = { ch: '█', color };
    }
  }

  // Toutes les lignes sont alignées sur la même largeur visuelle : sans ça, la
  // dernière lettre déborderait d'une colonne et le mot paraîtrait de travers.
  const lines: LogoLine[] = [];
  for (const row of canvas) {
    const chars = row.map((cell) => cell?.ch ?? ' ');
    const colors = row.map((cell) => cell?.color ?? 0);

    let to = chars.length;
    while (to > 0 && chars[to - 1] === ' ') to -= 1;

    const text = chars.slice(0, to).join('');
    const lineColors = colors.slice(0, to);
    lines.push({ text, color: lineColors[0] ?? 0, segments: runs(text, lineColors), layer: 'face' });
  }

  // On coupe les lignes trop longues pour que le bloc reste rectangulaire.
  const textWidth = (text: string): number => [...text].length;
  const longest = Math.max(...lines.map((line) => textWidth(line.text)));
  for (const line of lines) {
    if (textWidth(line.text) <= longest) continue;
    line.text = [...line.text].slice(0, longest).join('');
  }

  // Pas de rangée vide en tête ou en queue : le logo se centre au pixel près.
  while (lines.length > 0 && lines[lines.length - 1]!.text.trim() === '') lines.pop();
  while (lines.length > 0 && lines[0]!.text.trim() === '') lines.shift();

  return lines;
}

/** Regroupe les caractères consécutifs de même couleur en segments. */
function runs(text: string, colors: number[]): LogoSegment[] {
  const out: LogoSegment[] = [];
  [...text].forEach((ch, x) => {
    const color = colors[x] ?? 0;
    const last = out[out.length - 1];
    if (last && last.color === color) last.text += ch;
    else out.push({ text: ch, color, bold: color !== 0 });
  });
  return out;
}

export type LogoLayer = 'shadow' | 'base' | 'face';

/**
 * Même logo que `wordmark`, mais à 3 rangées au lieu de 6 : la version qui tient
 * dans la barre de titre. Même police, même dégradé glace, même socle bleu —
 * simplement plus compact en hauteur.
 */
export const HEADER_LOGO_ROWS = 3;

/**
 * Logo compact pour la barre de titre : deux rangées de blocs plus un socle.
 * Même dégradé glace, même socle bleu que la grande version, mais moitié moins
 * haut pour ne pas manger l'écran.
 */
export function miniWordmark(): LogoLine[] {
  // Deux rangées suffisent : barre haute pleine, barre basse avec le pied.
  const glyphs: Record<string, [string, string]> = {
    C: ['█▀▀', '█▄▄'],
    O: ['█▀█', '█▄█'],
    L: ['█  ', '█▄▄'],
    D: ['█▀▄', '█▄▀'],
    V: ['█ █', ' █ '],
    A: ['█▀█', '█▀█'],
    U: ['█ █', '█▄█'],
    T: ['▀█▀', ' █ '],
    H: ['█▄█', '█ █'],
    S: ['█▀▀', '▄▄█'],
  };

  const top = [...'HUSH'].map((ch) => glyphs[ch]![0]).join(' ').trimEnd();
  const bottom = [...'HUSH'].map((ch) => glyphs[ch]![1]).join(' ').trimEnd();

  const lines: LogoLine[] = [top, bottom].map((text, y) => {
    const color = emberAt(0.2 + y * 0.7);
    return { text, color, segments: runs(text, [...text].map(() => color)), layer: 'face' };
  });

  const base = '▄'.repeat([...top].length);
  lines.push({
    text: base,
    color: BEVEL.baseEdge,
    segments: runs(base, [...base].map(() => BEVEL.baseEdge)),
    layer: 'base',
  });

  return lines;
}

export interface LogoSegment {
  text: string;
  color: number;
  bold: boolean;
}

export interface LogoLine {
  /** Texte brut, pour mesurer la largeur. */
  text: string;
  /** Couleur dominante de la ligne. */
  color: number;
  segments: LogoSegment[];
  layer: LogoLayer;
}

/**
 * Largeur d'affichage en cellules de terminal, pas en points de code : un
 * idéogramme ou un emoji occupe deux colonnes, une marque combinante zéro.
 * C'est aussi une garantie de mise en page — `truncate` et `padEnd` mesurent
 * exactement ce que le terminal dessinera.
 */
const segmenter = new Intl.Segmenter('en', { granularity: 'grapheme' });
const ASCII = /^[\x20-\x7e]*$/;
/** Au-delà de l'ASCII simple, ces séquences doivent être découpées en grappes. */
const COMPLEX = /[\p{M}\p{Emoji_Modifier}\u200d]|[\u{1f1e6}-\u{1f1ff}]/u;
const MARK = /^\p{M}$/u;
const FORMAT = /^\p{Cf}$/u;
const EMOJI_PRESENTATION = /^\p{Emoji_Presentation}$/u;

const graphemes = (text: string): string[] => {
  if (ASCII.test(text) || !COMPLEX.test(text)) return [...text];
  return Array.from(segmenter.segment(text), (part) => part.segment);
};

function codePointWidth(cp: number): number {
  if (cp === 0x200d) return 0;
  if (cp >= 0xfe00 && cp <= 0xfe0f) return 0; // sélecteurs de variante
  if (cp >= 0xe0100 && cp <= 0xe01ef) return 0;
  if (cp >= 0xe0020 && cp <= 0xe007f) return 0; // étiquettes emoji
  if (cp >= 0x1f3fb && cp <= 0x1f3ff) return 0; // modificateurs de teinte
  const ch = String.fromCodePoint(cp);
  if (MARK.test(ch) || FORMAT.test(ch)) return 0;
  if (EMOJI_PRESENTATION.test(ch)) return 2;
  if (
    (cp >= 0x1100 && cp <= 0x115f) ||
    cp === 0x2329 ||
    cp === 0x232a ||
    (cp >= 0x2e80 && cp <= 0xa4cf && cp !== 0x303f) ||
    (cp >= 0xac00 && cp <= 0xd7a3) ||
    (cp >= 0xf900 && cp <= 0xfaff) ||
    (cp >= 0xfe10 && cp <= 0xfe19) ||
    (cp >= 0xfe30 && cp <= 0xfe6f) ||
    (cp >= 0xff00 && cp <= 0xff60) ||
    (cp >= 0xffe0 && cp <= 0xffe6) ||
    (cp >= 0x20000 && cp <= 0x3fffd)
  ) {
    return 2;
  }
  return 1;
}

/** Largeur d'une grappe : ZWJ, VS16 et keycap valent une seule colonne de plus. */
function graphemeWidth(cluster: string): number {
  const cps = [...cluster].map((ch) => ch.codePointAt(0)!);
  if (cps.length === 1) return codePointWidth(cps[0]!);
  if (cps.includes(0x200d) || cps.includes(0xfe0f) || cps.includes(0x20e3)) return 2;
  if (cps.length >= 2 && cps.every((cp) => cp >= 0x1f1e6 && cp <= 0x1f1ff)) return 2;
  let widthOfCluster = 0;
  for (const cp of cps) widthOfCluster = Math.max(widthOfCluster, codePointWidth(cp));
  return widthOfCluster;
}

export const width = (text: string): number => {
  const clean = safeText(text);
  if (ASCII.test(clean)) return clean.length;
  let total = 0;
  for (const cluster of graphemes(clean)) total += graphemeWidth(cluster);
  return total;
};

export const truncate = (text: string, max: number, splitAt?: string): string => {
  if (max <= 0) return '';
  const clean = safeText(text);
  if (width(clean) <= max) return clean;
  if (max === 1) return '…';
  let out = '';
  let used = 0;
  for (const cluster of graphemes(clean)) {
    const w = graphemeWidth(cluster);
    if (used + w > max - 1) break;
    out += cluster;
    used += w;
  }
  // Quand un séparateur est donné, couper sur lui plutôt qu'en plein token.
  const sep = splitAt ? out.lastIndexOf(splitAt) : -1;
  if (sep > 0) out = out.slice(0, sep);
  return `${out}…`;
};

/**
 * La fin d'un texte trop long, précédée de « … » : c'est là qu'on tape. Un champ
 * qui n'afficherait que le début ferait croire que la saisie s'arrête.
 */
export const truncateStart = (text: string, max: number): string => {
  if (max <= 0) return '';
  const clean = safeText(text);
  if (width(clean) <= max) return clean;
  if (max === 1) return '…';
  const clusters = [...graphemes(clean)];
  let out = '';
  let used = 0;
  for (let i = clusters.length - 1; i >= 0; i -= 1) {
    const w = graphemeWidth(clusters[i]!);
    if (used + w > max - 1) break;
    out = clusters[i] + out;
    used += w;
  }
  return `…${out}`;
};

export const padEnd = (text: string, max: number): string => {
  const clean = safeText(text);
  const len = width(clean);
  return len >= max ? truncate(clean, max) : clean + ' '.repeat(max - len);
};

export const padStart = (text: string, max: number): string => {
  const clean = safeText(text);
  const len = width(clean);
  return len >= max ? truncate(clean, max) : ' '.repeat(max - len) + clean;
};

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

/** Découpe en lignes de `max` colonnes, sur les espaces quand c'est possible. */
export function wrap(text: string, max: number): string[] {
  if (max <= 0) return [];
  const lines: string[] = [];

  for (const paragraph of safeLines(text).split('\n')) {
    if (paragraph === '') {
      lines.push('');
      continue;
    }

    const words = paragraph.split(/\s+/).filter(Boolean);
    let line = '';

    for (const word of words) {
      const candidate = line ? `${line} ${word}` : word;
      if (width(candidate) <= max) {
        line = candidate;
        continue;
      }
      if (line) lines.push(line);
      if (width(word) <= max) {
        line = word;
      } else {
        let chunk = '';
        for (const cluster of graphemes(word)) {
          if (chunk && width(chunk + cluster) > max) {
            lines.push(chunk);
            chunk = cluster;
          } else {
            chunk += cluster;
          }
        }
        if (chunk) lines.push(chunk);
        line = '';
      }
    }

    if (line) lines.push(line);
  }

  return lines;
}

const sgr = (cell: Cell): string => {
  let out = '';
  if (cell.bold) out += '\x1b[1m';
  // Toujours les deux couleurs : laissées au terminal, le texte clair disparaît
  // sur un thème à fond blanc.
  out += colorSeq(cell.fg || C.text, 'fg');
  out += colorSeq(cell.bg || C.black, 'bg');
  return out;
};

export interface Zone {
  hit: Hit;
  x: number;
  y: number;
  w: number;
  h: number;
}

export class Canvas {
  readonly width: number;
  readonly height: number;
  private readonly cells: Cell[][];
  private readonly zones: Zone[] = [];

  constructor(width: number, height: number) {
    this.width = Math.max(1, width);
    this.height = Math.max(1, height);
    this.cells = Array.from({ length: this.height }, () =>
      Array.from({ length: this.width }, () => ({ ch: ' ', fg: 0, bg: 0, bold: false, w: 1, cont: false })),
    );
  }

  private blank(style: { fg?: number; bg?: number } = {}): Cell {
    return { ch: ' ', fg: style.fg ?? 0, bg: style.bg ?? 0, bold: false, w: 1, cont: false };
  }

  /**
   * Efface une cellule sans laisser la moitié d'un caractère large : écrire
   * sur la seconde colonne d'un idéogramme doit aussi effacer la première.
   */
  private clear(x: number, y: number): void {
    if (y < 0 || y >= this.height || x < 0 || x >= this.width) return;
    const row = this.cells[y]!;
    const cell = row[x]!;
    const style = { fg: cell.fg, bg: cell.bg };
    if (cell.cont) {
      if (x > 0) row[x - 1] = this.blank(style);
    } else if (cell.w === 2 && x + 1 < this.width) {
      row[x + 1] = this.blank(style);
    }
    row[x] = this.blank(style);
  }

  /**
   * Déclare une région cliquable, bornée au canevas. Sans ce bornage, une
   * boucle qui dépasse l'écran déclarait des zones invisibles : cliquer dans
   * le pied de page pouvait révoquer un appareil qui n'était pas dessiné.
   */
  zone(hit: Hit, x: number, y: number, w: number, h: number): void {
    const left = Math.max(0, x);
    const top = Math.max(0, y);
    const right = Math.min(this.width, x + w);
    const bottom = Math.min(this.height, y + h);
    if (right <= left || bottom <= top) return;

    this.zones.push({ hit, x: left, y: top, w: right - left, h: bottom - top });
  }

  /** Zone sous des coordonnées terminal (base 0). */
  hitTest(x: number, y: number): Hit | null {
    for (let i = this.zones.length - 1; i >= 0; i -= 1) {
      const zone = this.zones[i]!;
      if (x >= zone.x && x < zone.x + zone.w && y >= zone.y && y < zone.y + zone.h) {
        return zone.hit;
      }
    }
    return null;
  }

  /** Zones déclarées pour le clic et le survol. */
  get hitZones(): Zone[] {
    return this.zones;
  }

  put(x: number, y: number, text: string, style: Style = {}): void {
    if (y < 0 || y >= this.height) return;
    const row = this.cells[y]!;
    let cx = x;
    let previous = -1;

    // Rien de ce qui est écrit ici n'atteint le terminal tel quel (voir text.ts).
    for (const cluster of graphemes(safeText(text))) {
      const w = graphemeWidth(cluster);
      if (w === 0) {
        // Marque combinante isolée : on l'attache à la cellule précédente.
        if (previous >= 0 && previous < this.width) row[previous]!.ch += cluster;
        continue;
      }
      if (cx >= this.width) break;
      if (w === 2 && cx + 1 >= this.width) {
        // Un caractère large ne peut pas être coupé en deux lignes : on le
        // laisse hors écran plutôt que de pousser la bordure.
        previous = -1;
        break;
      }
      if (cx >= 0) {
        this.clear(cx, y);
        if (w === 2) this.clear(cx + 1, y);
        row[cx] = {
          ch: cluster,
          fg: style.fg ?? 0,
          bg: style.bg ?? 0,
          bold: style.bold ?? false,
          w,
          cont: false,
        };
        if (w === 2) {
          row[cx + 1] = {
            ch: '',
            fg: style.fg ?? 0,
            bg: style.bg ?? 0,
            bold: style.bold ?? false,
            w: 0,
            cont: true,
          };
        }
        previous = cx;
      } else {
        previous = -1;
      }
      cx += w;
    }
  }

  fill(x: number, y: number, w: number, h: number, style: Style = {}, ch = ' '): void {
    for (let j = y; j < y + h; j += 1) {
      if (j < 0 || j >= this.height) continue;
      for (let i = x; i < x + w; i += 1) {
        if (i < 0 || i >= this.width) continue;
        this.clear(i, j);
        this.cells[j]![i] = {
          ch,
          fg: style.fg ?? 0,
          bg: style.bg ?? 0,
          bold: style.bold ?? false,
          w: 1,
          cont: false,
        };
      }
    }
  }

  hline(x: number, y: number, len: number, ch = '─', style: Style = {}): void {
    this.put(x, y, ch.repeat(Math.max(0, len)), style);
  }

  vline(x: number, y: number, len: number, ch = '│', style: Style = {}): void {
    for (let j = 0; j < len; j += 1) this.put(x, y + j, ch, style);
  }

  box(
    x: number,
    y: number,
    w: number,
    h: number,
    style: Style = {},
    options: { bg?: number; round?: boolean; fill?: boolean } = {},
  ): void {
    if (w < 2 || h < 2) return;
    const [tl, tr, bl, br] = options.round ? ['╭', '╮', '╰', '╯'] : ['┌', '┐', '└', '┘'];
    const inner = { fg: style.fg, bg: options.bg ?? style.bg, bold: style.bold };

    if (options.fill !== false) this.fill(x, y, w, h, inner);

    this.put(x, y, tl, inner);
    this.put(x + w - 1, y, tr, inner);
    this.put(x, y + h - 1, bl, inner);
    this.put(x + w - 1, y + h - 1, br, inner);
    this.hline(x + 1, y, w - 2, '─', inner);
    this.hline(x + 1, y + h - 1, w - 2, '─', inner);
    this.vline(x, y + 1, h - 2, '│', inner);
    this.vline(x + w - 1, y + 1, h - 2, '│', inner);
  }

  /**
   * Atténue ce qui est déjà dessiné, pour poser une modale par-dessus.
   *
   * Toutes les cellules sont noircies, pas seulement celles qui portent un
   * caractère : les barres peignent leur fond sur des espaces
   * (`fill(…, style(0, C.bgBar))`), et ces bandes survivaient derrière une
   * modale ou un écran verrouillé. Le texte est aussi effacé, sinon il reste
   * dans le tampon et ressort avec une autre palette de terminal.
   */
  dimBehind(): void {
    for (let y = 0; y < this.height; y += 1) {
      for (let x = 0; x < this.width; x += 1) {
        const cell = this.cells[y]![x]!;
        cell.fg = C.black;
        cell.bg = C.black;
        cell.bold = false;
        if (cell.ch !== ' ') cell.ch = ' ';
        cell.cont = false;
        cell.w = 1;
      }
    }
  }

  render(): string {
    let out = '';

    for (let y = 0; y < this.height; y += 1) {
      const row = this.cells[y]!;
      let currentFg = -1;
      let currentBg = -1;
      let currentBold: boolean | null = null;

      for (let x = 0; x < this.width; x += 1) {
        const cell = row[x]!;
        // La seconde moitié d'un caractère large est déjà couverte par la
        // première : l'écrire décalerait toute la ligne.
        if (cell.cont) continue;
        if (cell.fg !== currentFg || cell.bg !== currentBg || cell.bold !== currentBold) {
          out += `\x1b[0m${sgr(cell)}`;
          currentFg = cell.fg;
          currentBg = cell.bg;
          currentBold = cell.bold;
        }
        out += cell.ch;
      }

      out += '\x1b[0m';
      if (y < this.height - 1) out += '\r\n';
    }

    return out;
  }
}
