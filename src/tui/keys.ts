// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * Découpe un flux clavier brut en touches nommées. Les séquences ANSI sont
 * reconnues telles quelles ; le reste est rendu par point de code, ce qui
 * laisse passer les accents.
 */

import { StringDecoder } from 'node:string_decoder';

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

/**
 * La séquence d’échappement en tête de `text`, entière : sa longueur et la touche
 * qu’elle désigne. `key` null : touche inconnue (Ctrl+flèche, F1…), à ignorer
 * plutôt que de la lire comme Échap suivie de caractères tapés. Null : ce n’est
 * pas une séquence, l’ESC est à lire seul.
 */
function escapeSequence(text: string): { length: number; key: string | null } | null {
  // Console Linux : F1 à F5 en « ESC [ [ A ».
  const linux = /^\x1b\[\[[A-E]/.exec(text);
  if (linux) return { length: linux[0].length, key: null };

  const csi = /^\x1b\[([0-9:;<=>?]*)[ -/]*([@-~])/.exec(text);
  if (csi) {
    const [whole, params, final] = csi;
    const key = final === '~' ? TILDE[`${params}~`] : params === '' ? CSI[final!] : undefined;
    return { length: whole.length, key: key ?? null };
  }

  const ss3 = /^\x1bO([ -~])/.exec(text);
  if (ss3) return { length: ss3[0].length, key: CSI[ss3[1]!] ?? null };

  return null;
}

export function parseKeys(input: Buffer | string): string[] {
  const text = typeof input === 'string' ? input : input.toString('utf8');
  const chars = [...text];
  const keys: string[] = [];
  let index = 0;

  while (index < chars.length) {
    const ch = chars[index]!;

    if (ch === '\x1b') {
      // Une séquence est toute en ASCII : sa longueur vaut aussi en points de code.
      const sequence = escapeSequence(chars.slice(index, index + 32).join(''));
      if (sequence) {
        if (sequence.key !== null) keys.push(sequence.key);
        index += sequence.length;
        continue;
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

    if (first === '\x1b') length = escapeSequence(rest)?.length ?? 1;

    const keys = parseKeys(rest.slice(0, length));
    index += length;
    if (keys.length > 0) out.push({ kind: 'key', value: keys[0]! });
  }

  return out;
}

/** Collage encadré : le terminal balise le texte collé, qui n'est alors pas une suite de touches. */
export const PASTE_ON = '\x1b[?2004h';
export const PASTE_OFF = '\x1b[?2004l';
const PASTE_START = '\x1b[200~';
const PASTE_END = '\x1b[201~';
/** Au-delà, le collage est jeté : on attend sa balise de fin sans rien garder. */
const PASTE_LIMIT = 4 * 1024 * 1024;

export type InputChunk = { kind: 'keys' | 'paste'; text: string };

/** Sépare frappe et collage dans un flux découpé n'importe où par le terminal. */
export function pasteSplitter(): (chunk: Buffer | string) => InputChunk[] {
  const decoder = new StringDecoder('utf8');
  let pasted: string | null = null;
  let oversized = false;
  let held = '';
  // Après un ESC parti comme « Échap » : ce qui est déjà arrivé du reste de la
  // balise de début, ou null si rien n'est à surveiller.
  let afterEsc: string | null = null;

  return (chunk) => {
    const out: InputChunk[] = [];
    const piece = typeof chunk === 'string' ? chunk : decoder.write(chunk);
    // Ctrl-C seul rend toujours la main, même si la balise de fin n'est jamais venue.
    if (piece === '\x03') {
      pasted = null;
      oversized = false;
      held = '';
      afterEsc = null;
      return [{ kind: 'keys', text: piece }];
    }

    let text = held + piece;
    held = '';
    // Coupure juste après l'ESC de la balise : la suite reste un collage, même
    // si elle arrive en plusieurs paquets.
    if (afterEsc !== null) {
      const rest = PASTE_START.slice(1);
      text = afterEsc + text;
      if (text.startsWith(rest)) text = `\x1b${text}`;
      else if (rest.startsWith(text)) {
        afterEsc = text;
        return out;
      }
      afterEsc = null;
    }

    while (text) {
      if (pasted === null) {
        const start = text.indexOf(PASTE_START);
        if (start === -1) {
          // Balise coupée en fin de paquet : on attend la suite. Un ESC seul
          // n'est pas retenu, sinon la touche Échap ne répondrait plus.
          let cut = PASTE_START.length - 1;
          while (cut > 1 && !text.endsWith(PASTE_START.slice(0, cut))) cut -= 1;
          if (cut > 1) held = text.slice(-cut);
          const keys = text.slice(0, text.length - held.length);
          if (keys) out.push({ kind: 'keys', text: keys });
          if (keys.endsWith('\x1b') && !held) afterEsc = '';
          break;
        }
        if (start > 0) out.push({ kind: 'keys', text: text.slice(0, start) });
        pasted = '';
        text = text.slice(start + PASTE_START.length);
      } else {
        // La balise de fin peut être à cheval sur deux paquets.
        const all: string = pasted + text;
        const end = all.indexOf(PASTE_END, Math.max(0, pasted.length - PASTE_END.length));
        if (end === -1) {
          oversized ||= all.length > PASTE_LIMIT;
          // Trop long : seul le bout qui peut entamer la balise de fin reste.
          pasted = oversized ? all.slice(1 - PASTE_END.length) : all;
          break;
        }
        if (!oversized) out.push({ kind: 'paste', text: all.slice(0, end) });
        pasted = null;
        oversized = false;
        text = all.slice(end + PASTE_END.length);
      }
    }
    return out;
  };
}
