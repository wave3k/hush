// SPDX-License-Identifier: AGPL-3.0-or-later
import { t } from './i18n.ts';
import {
  createCipheriv,
  createDecipheriv,
  createHash,
  hkdfSync,
  randomBytes,
  randomUUID,
  timingSafeEqual,
} from 'node:crypto';
import { argon2id } from 'hash-wasm';
import { HushError } from './errors.ts';

/**
 * Données associées : lient un chiffré à son usage, empêchent le rejeu.
 *
 * Les libellés « coldvault/… » sont des identifiants de protocole, pas le nom du
 * produit : ils entrent dans le chiffrement et la dérivation des clés. Les
 * changer rendrait illisibles tous les coffres existants. Ils restent tels quels.
 */
export const AAD = {
  vmk: Buffer.from('coldvault/vmk/v1'),
  /** Chiffré courant d'un item hérité (clé dérivée de la VMK). */
  item: (id: string) => Buffer.from(`coldvault/item/v1:${id}`),
  /** Chiffré courant d'un item à clé de contenu propre (schéma 5). */
  itemV2: (id: string) => Buffer.from(`coldvault/item/v2:${id}`),
  /** Clé de contenu emballée par la VMK. */
  itemKeyWrap: (id: string) => Buffer.from(`coldvault/item-key/v2:${id}`),
  /** Version d'historique : liée à son numéro, pour qu'on ne puisse pas les permuter. */
  version: (id: string, version: number) => Buffer.from(`coldvault/version/v2:${id}:${version}`),
};

export interface KdfParams {
  memoryKiB: number;
  iterations: number;
  parallelism: number;
}

/** 64 Mio, 3 passes : ≈ 0,3 s sur une machine actuelle. */
export const DEFAULT_KDF: KdfParams = { memoryKiB: 65536, iterations: 3, parallelism: 1 };

export const randomBytesN = (n: number): Uint8Array => new Uint8Array(randomBytes(n));
export const uuid = (): string => randomUUID();

/** KEK_master = Argon2id(mot de passe maître, sel). */
export async function deriveKek(
  password: string,
  salt: Uint8Array,
  params: KdfParams,
): Promise<Uint8Array> {
  const out = await argon2id({
    password,
    salt,
    parallelism: params.parallelism,
    iterations: params.iterations,
    memorySize: params.memoryKiB,
    hashLength: 32,
    outputType: 'binary',
  });
  return out;
}

type Derive = typeof deriveKek;

/**
 * Clé destinée à *écrire* une enveloppe. Un calcul Argon2id faux a été observé
 * sous forte charge ; scellé avec une telle clé, le coffre ne s'ouvrirait plus
 * jamais par le mot de passe. On dérive donc deux fois, et un désaccord n'écrit
 * rien.
 */
export async function deriveKekChecked(
  password: string,
  salt: Uint8Array,
  params: KdfParams,
  derive: Derive = deriveKek,
): Promise<Uint8Array> {
  const first = await derive(password, salt, params);
  const second = await derive(password, salt, params);
  const same = timingSafeEqual(first, second);
  second.fill(0);
  if (same) return first;
  first.fill(0);
  throw new HushError(
    t('le calcul de la clé a donné deux résultats différents : rien n’a été écrit. Réessaie ; si cela revient, cette machine ne calcule pas de façon fiable.'),
  );
}

/**
 * Ouvre une enveloppe avec la clé du mot de passe. Un refus est recalculé une
 * fois avant d'être cru, pour la même raison ; un mauvais mot de passe échoue
 * aux deux essais et rend `null`. Une dérivation qui échoue, elle, remonte :
 * ce n'est pas un mauvais mot de passe.
 */
export async function openWithPassword(
  password: string,
  salt: Uint8Array,
  params: KdfParams,
  blob: Uint8Array,
  aad: Uint8Array,
  derive: Derive = deriveKek,
): Promise<{ kek: Uint8Array; plaintext: Uint8Array } | null> {
  for (let attempt = 1; attempt <= 2; attempt++) {
    const kek = await derive(password, salt, params);
    try {
      return { kek, plaintext: open(kek, blob, aad) };
    } catch {
      kek.fill(0);
    }
  }
  return null;
}

export function hkdf(ikm: Uint8Array, info: string, salt?: Uint8Array): Uint8Array {
  const s = salt ?? new Uint8Array(0);
  const out = hkdfSync('sha256', ikm, s, Buffer.from(info, 'utf8'), 32);
  return new Uint8Array(out);
}

/** AES-256-GCM. Format : nonce(12) || tag(16) || chiffré. */
export function seal(key: Uint8Array, plaintext: Uint8Array, aad?: Uint8Array): Uint8Array {
  const nonce = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', key, nonce);
  if (aad) cipher.setAAD(aad);
  const ct = Buffer.concat([cipher.update(plaintext), cipher.final()]);
  return Buffer.concat([nonce, cipher.getAuthTag(), ct]);
}

export function open(key: Uint8Array, blob: Uint8Array, aad?: Uint8Array): Uint8Array {
  if (blob.length < 28) {
    throw new HushError(t('données chiffrées invalides'));
  }
  const buf = Buffer.from(blob);
  const nonce = buf.subarray(0, 12);
  const tag = buf.subarray(12, 28);
  const ct = buf.subarray(28);

  const decipher = createDecipheriv('aes-256-gcm', key, nonce);
  if (aad) decipher.setAAD(aad);
  decipher.setAuthTag(tag);

  try {
    return new Uint8Array(Buffer.concat([decipher.update(ct), decipher.final()]));
  } catch {
    throw new HushError(t('déchiffrement impossible : clé incorrecte ou données corrompues'));
  }
}

export const sha256 = (data: Uint8Array): Uint8Array =>
  new Uint8Array(createHash('sha256').update(data).digest());

export const b64 = (buf: Uint8Array): string => Buffer.from(buf).toString('base64');
export const fromB64 = (s: string): Uint8Array => new Uint8Array(Buffer.from(s, 'base64'));
export const utf8 = (s: string): Uint8Array => new Uint8Array(Buffer.from(s, 'utf8'));
export const fromUtf8 = (b: Uint8Array): string => Buffer.from(b).toString('utf8');
