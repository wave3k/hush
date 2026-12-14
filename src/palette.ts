// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * Palette « Signal » : noir, blanc et jaune, comme le site.
 * Le jaune ne sert jamais de texte sur un fond clair.
 *
 * Une seule source pour la CLI et la TUI. Chaque teinte a sa valeur exacte
 * (terminaux 24 bits, `COLORTERM=truecolor`) et son équivalent dans la palette
 * 256 couleurs, pour les autres terminaux.
 */

export interface Swatch {
  hex: string;
  /** Équivalent xterm 256 couleurs. */
  code: number;
}

export const SIGNAL = {
  text: { hex: 'edede8', code: 255 },
  bright: { hex: 'ffffff', code: 231 },
  dim: { hex: 'a8a8a0', code: 248 },
  border: { hex: '6f6f68', code: 242 },
  accent: { hex: 'f5d328', code: 220 },
  green: { hex: '83d69b', code: 114 },
  red: { hex: 'ff8f83', code: 210 },
  /** Orange, pour qu'un avertissement ne se confonde pas avec l'accent jaune. */
  amber: { hex: 'ffa94d', code: 215 },
  bgSel: { hex: '33332f', code: 236 },
  bgBar: { hex: '1d1d1b', code: 234 },
  bgModal: { hex: '1d1d1b', code: 234 },
  black: { hex: '111111', code: 233 },
} as const satisfies Record<string, Swatch>;

export type Role = keyof typeof SIGNAL;

/** Dégradé du logo, du haut (jaune pâle) vers le bas (or sombre) des lettres. */
export const LOGO_RAMP: readonly Swatch[] = [
  { hex: 'fffbe0', code: 230 },
  { hex: 'fdf0a8', code: 229 },
  { hex: 'fbe66b', code: 227 },
  { hex: 'f8dc45', code: 221 },
  { hex: 'f5d328', code: 220 },
  { hex: 'dcb818', code: 178 },
  { hex: 'b89a10', code: 136 },
];

/** Relief du logo : socle, ombre, reflet, contour. */
export const LOGO_BEVEL = {
  base: { hex: '4d4210', code: 58 },
  baseEdge: { hex: '7a6a16', code: 94 },
  shadow: { hex: '1a1a18', code: 234 },
  highlight: { hex: 'fffbe0', code: 230 },
  shade: { hex: '5f5214', code: 58 },
  edge: { hex: 'fbe66b', code: 227 },
} as const satisfies Record<string, Swatch>;

export const supportsTruecolor = (env: NodeJS.ProcessEnv = process.env): boolean =>
  /truecolor|24bit/i.test(env.COLORTERM ?? '');

/** Bit qui marque une couleur 24 bits (au-delà des 256 codes xterm). */
const RGB = 0x1000000;

/** Valeur stockée dans une cellule : un code 0–255, ou RGB | 0xRRGGBB. */
export function colorValue(swatch: Swatch, truecolor = supportsTruecolor()): number {
  return truecolor ? RGB | Number.parseInt(swatch.hex, 16) : swatch.code;
}

/** Séquence ANSI d'avant-plan ou de fond pour une valeur de couleur. */
export function colorSeq(value: number, layer: 'fg' | 'bg'): string {
  const base = layer === 'fg' ? 38 : 48;
  if (value >= RGB) {
    const rgb = value & 0xffffff;
    return `\x1b[${base};2;${(rgb >> 16) & 0xff};${(rgb >> 8) & 0xff};${rgb & 0xff}m`;
  }
  return `\x1b[${base};5;${value}m`;
}
