// SPDX-License-Identifier: AGPL-3.0-or-later
import { describe, expect, test } from 'bun:test';
import { AAD, deriveKek, DEFAULT_KDF, hkdf, open, randomBytesN, seal, utf8 } from '../src/crypto.ts';

describe('chiffrement', () => {
  test('seal/open fait un aller-retour', () => {
    const key = randomBytesN(32);
    const message = utf8('un secret très secret');
    const blob = seal(key, message);
    expect(Buffer.from(open(key, blob)).toString('utf8')).toBe('un secret très secret');
  });

  test('le nonce change à chaque chiffrement', () => {
    const key = randomBytesN(32);
    const a = seal(key, utf8('x'));
    const b = seal(key, utf8('x'));
    expect(Buffer.from(a).equals(Buffer.from(b))).toBe(false);
  });

  test('une mauvaise clé échoue', () => {
    const blob = seal(randomBytesN(32), utf8('x'));
    expect(() => open(randomBytesN(32), blob)).toThrow();
  });

  test('les données associées sont vérifiées', () => {
    const key = randomBytesN(32);
    const blob = seal(key, utf8('x'), AAD.item('a'));
    expect(() => open(key, blob, AAD.item('b'))).toThrow();
    expect(Buffer.from(open(key, blob, AAD.item('a'))).toString()).toBe('x');
  });

  test('un blob tronqué est rejeté', () => {
    expect(() => open(randomBytesN(32), new Uint8Array(8))).toThrow();
  });

  test('hkdf est déterministe et dépend du contexte', () => {
    const ikm = randomBytesN(32);
    const a = hkdf(ikm, 'ctx:a');
    const b = hkdf(ikm, 'ctx:b');
    expect(Buffer.from(a).equals(Buffer.from(hkdf(ikm, 'ctx:a')))).toBe(true);
    expect(Buffer.from(a).equals(Buffer.from(b))).toBe(false);
  });

  test('argon2id dérive 32 octets, déterministe, sensible au sel', async () => {
    const salt = randomBytesN(16);
    const params = { ...DEFAULT_KDF, memoryKiB: 1024, iterations: 1 };
    const a = await deriveKek('motdepasse', salt, params);
    const b = await deriveKek('motdepasse', salt, params);
    const c = await deriveKek('motdepasse', randomBytesN(16), params);
    expect(a).toHaveLength(32);
    expect(Buffer.from(a).equals(Buffer.from(b))).toBe(true);
    expect(Buffer.from(a).equals(Buffer.from(c))).toBe(false);
  });
});
