// SPDX-License-Identifier: AGPL-3.0-or-later
import { t } from './i18n.ts';
import { WORDLIST } from './wordlist.ts';
import { sha256 } from './crypto.ts';
import { HushError } from './errors.ts';

/**
 * BIP-39 : 12 mots (128 bits) pour les codes d'appairage,
 * 24 mots (256 bits) pour la clé de secours du coffre.
 */

const WORD_INDEX = new Map<string, number>(WORDLIST.map((w, i) => [w, i]));

function bytesToBits(bytes: Uint8Array): number[] {
  const bits: number[] = [];
  for (const byte of bytes) {
    for (let b = 7; b >= 0; b -= 1) bits.push((byte >> b) & 1);
  }
  return bits;
}

function bitsToBytes(bits: number[]): Uint8Array {
  const out = new Uint8Array(Math.ceil(bits.length / 8));
  bits.forEach((bit, i) => {
    if (bit) out[i >> 3] |= 0x80 >> (i & 7);
  });
  return out;
}

function checksumBits(entropy: Uint8Array): number[] {
  const length = (entropy.length * 8) / 32;
  const hash = sha256(entropy);
  const bits: number[] = [];
  for (let i = 0; i < length; i += 1) {
    bits.push((hash[i >> 3] >> (7 - (i & 7))) & 1);
  }
  return bits;
}

export function encodeMnemonic(entropy: Uint8Array): string[] {
  const entBits = entropy.length * 8;
  if (entBits % 32 !== 0 || entropy.length < 16 || entropy.length > 32) {
    throw new HushError(t('entropie invalide pour BIP-39 (16 à 32 octets, multiple de 4)'));
  }

  const bits = [...bytesToBits(entropy), ...checksumBits(entropy)];
  const words: string[] = [];

  for (let i = 0; i < bits.length; i += 11) {
    let index = 0;
    for (let j = 0; j < 11; j += 1) index = (index << 1) | bits[i + j];
    words.push(WORDLIST[index]);
  }

  return words;
}

export function decodeMnemonic(words: string[]): Uint8Array {
  const totalBits = words.length * 11;
  const entBits = (totalBits * 32) / 33;

  if (!Number.isInteger(entBits) || entBits % 8 !== 0) {
    throw new HushError(t('nombre de mots invalide pour BIP-39 (12, 15, 18, 21 ou 24)'));
  }

  const bits: number[] = [];
  for (const raw of words) {
    const word = raw.trim().toLowerCase().normalize('NFKD');
    const index = WORD_INDEX.get(word);
    if (index === undefined) {
      throw new HushError(t('« {raw} » n’est pas un mot de la liste BIP-39', { raw }));
    }
    for (let b = 10; b >= 0; b -= 1) bits.push((index >> b) & 1);
  }

  const bytes = bitsToBytes(bits);
  const entropy = bytes.subarray(0, entBits / 8);

  const expected = checksumBits(entropy);
  const actual = bits.slice(entBits);

  if (expected.length !== actual.length || expected.some((bit, i) => bit !== actual[i])) {
    throw new HushError(t('phrase invalide (somme de contrôle)'));
  }

  return new Uint8Array(entropy);
}

/** Clé de secours : 24 mots. */
export const entropyToMnemonic = (entropy: Uint8Array): string[] => encodeMnemonic(entropy);
export const mnemonicToEntropy = (words: string[]): Uint8Array => decodeMnemonic(words);

/** Code d'appairage : 12 mots (128 bits). */
export const inviteWords = (entropy: Uint8Array): string[] => {
  if (entropy.length !== 16) throw new HushError(t('un code d\'appairage demande 16 octets d\'entropie'));
  return encodeMnemonic(entropy);
};

export const formatMnemonic = (words: string[]): string => words.join(' ');
export const normalizeMnemonic = (text: string): string[] =>
  text.trim().toLowerCase().split(/\s+/).filter(Boolean);
