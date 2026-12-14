// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * Peindre des cellules dans un tampon OpenTUI. Tout l'écran est repeint à chaque
 * image ; OpenTUI n'envoie au terminal que les cellules qui ont changé.
 */
import { RGBA, TextAttributes, type OptimizedBuffer } from '@opentui/core';
import { truncate, width } from '../tui/canvas.ts';
import { THEME } from './palette.ts';

export type Color = keyof typeof THEME;

const cache = new Map<Color, RGBA>();
const color = (name: Color): RGBA => {
  let value = cache.get(name);
  if (!value) cache.set(name, (value = RGBA.fromHex(THEME[name])));
  return value;
};

export interface TextStyle {
  bg?: Color;
  bold?: boolean;
  /** Largeur maximale ; le texte est coupé avec « … ». */
  max?: number;
}

export class Painter {
  constructor(private readonly buffer: OptimizedBuffer) {}

  get cols(): number {
    return this.buffer.width;
  }

  get rows(): number {
    return this.buffer.height;
  }

  clear(): void {
    this.buffer.clear(color('bg'));
  }

  /** Écrit `text` et renvoie la colonne qui suit. Rien ne sort de l'écran. */
  put(x: number, y: number, text: string, fg: Color = 'text', style: TextStyle = {}): number {
    if (y < 0 || y >= this.rows || x >= this.cols || x < 0) return x;
    const room = Math.min(style.max ?? Infinity, this.cols - x);
    if (room <= 0 || !text) return x;
    const shown = width(text) > room ? truncate(text, room) : text;
    this.buffer.drawText(shown, x, y, color(fg), color(style.bg ?? 'bg'), style.bold ? TextAttributes.BOLD : TextAttributes.NONE);
    return x + width(shown);
  }

  fill(x: number, y: number, w: number, h: number, bg: Color): void {
    const right = Math.min(this.cols, x + w);
    const bottom = Math.min(this.rows, y + h);
    if (right > x && bottom > y) this.buffer.fillRect(x, y, right - x, bottom - y, color(bg));
  }

  /** Cadre fin, fond rempli. */
  box(x: number, y: number, w: number, h: number, edge: Color = 'border', bg: Color = 'panel'): void {
    if (w < 2 || h < 2) return;
    this.fill(x, y, w, h, bg);
    this.put(x, y, `┌${'─'.repeat(w - 2)}┐`, edge, { bg });
    for (let row = y + 1; row < y + h - 1; row += 1) {
      this.put(x, row, '│', edge, { bg });
      this.put(x + w - 1, row, '│', edge, { bg });
    }
    this.put(x, y + h - 1, `└${'─'.repeat(w - 2)}┘`, edge, { bg });
  }
}
