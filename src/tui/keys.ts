// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * Découpe un flux clavier brut en touches nommées. Les séquences ANSI sont
 * reconnues telles quelles ; le reste est rendu par point de code, ce qui
 * laisse passer les accents.
 */

const CTRL_NAMES: Record<number, string> = {
  0: 'ctrl+space',
  1: 'ctrl+a',
  2: 'ctrl+b',
  3: 'ctrl+c',
  4: 'ctrl+d',
  5: 'ctrl+e',
  6: 'ctrl+f',
  7: 'ctrl+g',
  8: 'ctrl+h',
  11: 'ctrl+k',
  12: 'ctrl+l',
  14: 'ctrl+n',
  15: 'ctrl+o',
  16: 'ctrl+p',
  17: 'ctrl+q',
  18: 'ctrl+r',
  19: 'ctrl+s',
  20: 'ctrl+t',
  21: 'ctrl+u',
  22: 'ctrl+v',
  23: 'ctrl+w',
  24: 'ctrl+x',
  25: 'ctrl+y',
  26: 'ctrl+z',
};

const CSI: Record<string, string> = {
  A: 'up',
  B: 'down',
  C: 'right',
  D: 'left',
  H: 'home',
  F: 'end',
  Z: 'shift+tab',
};

const TILDE: Record<string, string> = {
  '1~': 'home',
  '2~': 'insert',
  '3~': 'delete',
  '4~': 'end',
  '5~': 'pgup',
  '6~': 'pgdown',
  '7~': 'home',
  '8~': 'end',
};

export function parseKeys(input: Buffer | string): string[] {
  const text = typeof input === 'string' ? input : input.toString('utf8');
  const chars = [...text];
  const keys: string[] = [];
  let index = 0;

  while (index < chars.length) {
    const ch = chars[index]!;

    if (ch === '\x1b') {
      const rest = chars.slice(index, index + 3).join('');

      if (rest.length >= 3 && rest[0] === '\x1b' && rest[1] === '[') {
        const final = rest[2]!;
        if (CSI[final]) {
          keys.push(CSI[final]!);
          index += 3;
          continue;
        }

        // Séquences `\x1b[<nombre>~` (delete, page, etc.).
        const tail = chars.slice(index, index + 6).join('');
        const match = /^\x1b\[(\d+)~/.exec(tail);
        if (match) {
          const name = TILDE[`${match[1]}~`];
          if (name) keys.push(name);
          index += match[0].length;
          continue;
        }
      }

      if (rest.length >= 3 && rest.startsWith('\x1bO')) {
        const final = rest[2]!;
        if (CSI[final]) {
          keys.push(CSI[final]!);
          index += 3;
          continue;
        }
      }

      keys.push('esc');
      index += 1;
      continue;
    }

    if (ch === '\r' || ch === '\n') {
      keys.push('enter');
      index += 1;
      continue;
    }

    if (ch === '\t') {
      keys.push('tab');
      index += 1;
      continue;
    }

    if (ch === '\x7f' || ch === '\b') {
      keys.push('backspace');
      index += 1;
      continue;
    }

    const code = ch.codePointAt(0) ?? 0;
    if (code > 0 && code < 32) {
      const name = CTRL_NAMES[code];
      if (name) keys.push(name);
      index += 1;
      continue;
    }

    keys.push(ch);
    index += 1;
  }

  return keys;
}

/** Caractère imprimable, une seule touche, sans les raccourcis. */
export const isPrintable = (key: string): boolean =>
  [...key].length === 1 && key >= ' ' && !key.startsWith('ctrl+');

export interface RawMouse {
  /** Numéro de bouton tel que fourni par le terminal. */
  button: number;
  x: number;
  y: number;
  /** Mouvement de la souris (bit 32), avec ou sans bouton. */
  motion: boolean;
  /** Au moins un modificateur (maj, alt, ctrl) est enfoncé — bits 4, 8, 16. */
  modified: boolean;
  /** Souris libérée (SGR uniquement) : à ignorer, on agit au clic. */
  release: boolean;
}

/** Bits du protocole souris : bas = bouton, 4/8/16 = modificateurs, 32 = mouvement. */
const MODIFIER_MASK = 4 | 8 | 16;
const MOTION_BIT = 32;

export type ParsedInput =
  | { kind: 'key'; value: string }
  | { kind: 'mouse'; value: RawMouse };

/**
 * Découpe un flux brut en touches et en événements souris. Le protocole SGR
 * (`\x1b[<b;x;yM` / `m`) est prioritaire ; le protocole X10 historique reste
 * reconnu en repli. Les coordonnées sont ramenées à une base 0.
 */
export function parseInput(input: Buffer | string): ParsedInput[] {
  const text = typeof input === 'string' ? input : input.toString('utf8');
  const out: ParsedInput[] = [];
  const consumed: Array<[number, number]> = [];
  const mouseAt = new Map<number, ParsedInput>();
  let index = 0;

  // SGR : \x1b[<bouton;x;yM (ou m pour un relâchement)
  const sgr = /\x1b\[<(\d+);(\d+);(\d+)([Mm])/g;
  for (let match = sgr.exec(text); match; match = sgr.exec(text)) {
    const button = Number(match[1]);
    consumed.push([match.index, match.index + match[0].length]);
    mouseAt.set(match.index, {
      kind: 'mouse',
      value: {
        button,
        x: Number(match[2]) - 1,
        y: Number(match[3]) - 1,
        motion: (button & MOTION_BIT) !== 0,
        modified: (button & MODIFIER_MASK) !== 0,
        release: match[4] === 'm',
      },
    });
  }

  // X10 : \x1b[M + (bouton+32) (x+32) (y+32)
  const x10 = /\x1b\[M([\s\S])([\s\S])([\s\S])/g;
  for (let match = x10.exec(text); match; match = x10.exec(text)) {
    if (mouseAt.has(match.index)) continue;
    consumed.push([match.index, match.index + match[0].length]);
    const button = match[1]!.charCodeAt(0) - 32;
    mouseAt.set(match.index, {
      kind: 'mouse',
      value: {
        button,
        x: match[2]!.charCodeAt(0) - 33,
        y: match[3]!.charCodeAt(0) - 33,
        motion: (button & MOTION_BIT) !== 0,
        modified: (button & MODIFIER_MASK) !== 0,
        release: false,
      },
    });
  }

  const inside = (i: number): boolean => consumed.some(([a, b]) => i >= a && i < b);

  while (index < text.length) {
    // Ordre d'arrivée préservé : un clic entre deux touches reste à sa place.
    const mouse = mouseAt.get(index);
    if (mouse) {
      out.push(mouse);
      index = consumed.find(([a]) => a === index)?.[1] ?? index + 1;
      continue;
    }

    if (inside(index)) {
      index += 1;
      continue;
    }

    const rest = text.slice(index);
    // Séquences ANSI de souris mal formées : ne pas les laisser passer en touches.
    if (rest.startsWith('\x1b[<')) {
      index += 3;
      continue;
    }

    const first = rest[0]!;
    let length = 1;

    if (first === '\x1b') {
      const tilde = /^\x1b\[\d+~/.exec(rest);
      if (tilde) length = tilde[0].length;
      else if (rest.length >= 3 && (rest[1] === '[' || rest[1] === 'O')) length = 3;
    }

    const keys = parseKeys(rest.slice(0, length));
    index += length;
    if (keys.length > 0) out.push({ kind: 'key', value: keys[0]! });
  }

  return out;
}
