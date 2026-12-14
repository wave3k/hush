// SPDX-License-Identifier: AGPL-3.0-or-later
// Argon2id a rendu une clé fausse sous forte charge : on simule ce calcul faux.
import { describe, expect, test } from 'bun:test';
import { deriveKek, deriveKekChecked, openWithPassword, randomBytesN, seal } from '../src/crypto.ts';

const PARAMS = { memoryKiB: 1024, iterations: 1, parallelism: 1 };
const SALT = randomBytesN(16);
const AAD = Buffer.from('test');

/** Dérivation qui rend un résultat faux aux appels numérotés dans `wrong`. */
function flaky(...wrong: number[]) {
  const state = { calls: 0 };
  const derive: typeof deriveKek = async (password, salt, params) => {
    const out = await deriveKek(password, salt, params);
    if (wrong.includes(++state.calls)) out[0]! ^= 1;
    return out;
  };
  return { derive, state };
}

describe('dérivation de clé non fiable', () => {
  test('avant écriture : deux calculs identiques rendent la clé', async () => {
    const { derive, state } = flaky();
    const kek = await deriveKekChecked('mot', SALT, PARAMS, derive);
    expect(kek).toEqual(await deriveKek('mot', SALT, PARAMS));
    expect(state.calls).toBe(2);
  });

  test('avant écriture : un désaccord refuse, quel que soit le calcul faux', async () => {
    for (const bad of [1, 2]) {
      await expect(deriveKekChecked('mot', SALT, PARAMS, flaky(bad).derive)).rejects.toThrow(/deux résultats|two different/);
    }
  });

  test('à l’ouverture : un calcul faux isolé ne refuse pas le bon mot de passe', async () => {
    const blob = seal(await deriveKek('mot', SALT, PARAMS), Buffer.from('vmk'), AAD);
    const { derive, state } = flaky(1);
    const opened = await openWithPassword('mot', SALT, PARAMS, blob, AAD, derive);
    expect(Buffer.from(opened!.plaintext).toString()).toBe('vmk');
    expect(state.calls).toBe(2);
  });

  test('à l’ouverture : un mauvais mot de passe reste refusé, après deux calculs', async () => {
    const blob = seal(await deriveKek('mot', SALT, PARAMS), Buffer.from('vmk'), AAD);
    const { derive, state } = flaky();
    expect(await openWithPassword('autre', SALT, PARAMS, blob, AAD, derive)).toBeNull();
    expect(state.calls).toBe(2);
  });
});
