// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * Texte venu de l'extérieur (agents, noms de secrets, journal) avant affichage :
 * les caractères de contrôle (ESC, CR, séquences CSI/OSC…), les contrôles C1 et
 * les marques de direction (bidi) sont remplacés par « � ». Un agent ne peut ainsi
 * ni repeindre l'écran, ni masquer du texte, ni écrire dans le presse-papiers par
 * une séquence du terminal. Tabulations et sauts de ligne deviennent des espaces.
 *
 * Affichage seulement : une valeur copiée ou rendue par « get » reste intacte.
 */
const RANGES: Array<[number, number]> = [
  [0x00, 0x08], [0x0b, 0x0c], [0x0e, 0x1f], [0x7f, 0x9f], // C0 (sauf \t \n \r), DEL, C1
  [0x200b, 0x200f], // largeur nulle, marques de direction
  [0x2028, 0x202e], // séparateurs de ligne/paragraphe, plongements bidi
  [0x2060, 0x2069], // isolats bidi, joints invisibles
  [0xfeff, 0xfeff],
];
const hex = (code: number) => `\\u${code.toString(16).padStart(4, '0')}`;
// Tous les points de code invisibles par défaut (SHY, ALM, MVS, fillers
// hangûl, étiquettes emoji, sélecteurs de variante…) et les annotations
// interlinéaires. Sans eux, deux noms peuvent s'afficher identiques.
const UNSAFE = new RegExp(
  `[${RANGES.map(([a, b]) => `${hex(a)}-${hex(b)}`).join('')}\\p{Default_Ignorable_Code_Point}\\u{fff9}-\\u{fffb}]`,
  'gu',
);

export const safeText = (text: unknown): string =>
  String(text ?? '')
    .replace(/[\t\n\r]/g, ' ')
    .replace(UNSAFE, '\ufffd');

/** Variante qui garde les sauts de ligne (valeurs multilignes affichées ligne à ligne). */
export const safeLines = (text: unknown): string =>
  String(text ?? '')
    .replace(/\r\n?/g, '\n')
    .replace(/\t/g, ' ')
    .replace(UNSAFE, '\ufffd');

/**
 * Vrai si le texte contient de quoi piloter un terminal (ESC, BEL, C0/C1).
 * Tabulation et sauts de ligne (LF, CRLF) sont permis : une clé PEM reste
 * intacte. Un CR seul ramène au début de la ligne et la recouvre : il compte.
 */
const TERMINAL_CONTROLS = /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f]|\r(?!\n)/;
export const hasTerminalControls = (text: string): boolean => TERMINAL_CONTROLS.test(text);
