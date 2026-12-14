// SPDX-License-Identifier: AGPL-3.0-or-later
import { describe, expect, test } from 'bun:test';
import { entropyToMnemonic, decodeMnemonic, inviteWords, mnemonicToEntropy } from '../src/mnemonic.ts';
import { randomBytesN } from '../src/crypto.ts';
import { WORDLIST } from '../src/wordlist.ts';

/**
 * Remplace le dernier mot par un autre dont la somme de contrôle ne peut pas
 * correspondre. On cherche, plutôt que de parier sur un mot au hasard : deux
 * mots peuvent partager les mêmes 4 bits de contrôle.
 */
function hasInvalidChecksum(words: string[]): boolean {
  for (const candidate of WORDLIST) {
    if (candidate === words[words.length - 1]) continue;
    const broken = [...words];
    broken[broken.length - 1] = candidate;
    try {
      decodeMnemonic(broken);
    } catch {
      return true;
    }
  }
  return false;
}

describe('BIP-39 (24 mots)', () => {
  test('vecteur connu : entropie nulle → 23 × abandon + art', () => {
    const words = entropyToMnemonic(new Uint8Array(32));
    expect(words).toHaveLength(24);
    expect(words.slice(0, 23).every((w) => w === 'abandon')).toBe(true);
    expect(words[23]).toBe('art');
  });

  test('aller-retour sur 100 entropies aléatoires', () => {
    for (let i = 0; i < 100; i += 1) {
      const entropy = randomBytesN(32);
      const words = entropyToMnemonic(entropy);
      const back = mnemonicToEntropy(words);
      expect(Buffer.from(back).equals(Buffer.from(entropy))).toBe(true);
    }
  });

  test('rejette une somme de contrôle invalide', () => {
    const words = entropyToMnemonic(randomBytesN(32));
    expect(hasInvalidChecksum(words)).toBe(true);
  });

  test('rejette un mot inconnu et un mauvais nombre de mots', () => {
    const words = entropyToMnemonic(randomBytesN(32));
    expect(() => mnemonicToEntropy([...words.slice(0, 23), 'pasunmot'])).toThrow();
    // 11 mots : longueur invalide. (12 est une longueur BIP-39 valide : la somme
    // de contrôle passait une fois sur 16 et le test échouait au hasard.)
    expect(() => mnemonicToEntropy(words.slice(0, 11))).toThrow();
  });

  test('accepte les majuscules et les espaces autour', () => {
    const entropy = randomBytesN(32);
    const words = entropyToMnemonic(entropy);
    const shouted = words.map((w) => ` ${w.toUpperCase()} `);
    expect(Buffer.from(mnemonicToEntropy(shouted)).equals(Buffer.from(entropy))).toBe(true);
  });

  test("code d'appairage : 12 mots, aller-retour", () => {
    for (let i = 0; i < 50; i += 1) {
      const entropy = randomBytesN(16);
      const words = inviteWords(entropy);
      expect(words).toHaveLength(12);
      expect(Buffer.from(decodeMnemonic(words)).equals(Buffer.from(entropy))).toBe(true);
    }
  });

  test('un code de 12 mots avec une mauvaise somme est rejeté', () => {
    const words = inviteWords(randomBytesN(16));
    expect(hasInvalidChecksum(words)).toBe(true);
  });
});
