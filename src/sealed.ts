// SPDX-License-Identifier: AGPL-3.0-or-later
import { t } from './i18n.ts';
import { createPrivateKey, createPublicKey, diffieHellman, generateKeyPairSync, type KeyObject } from 'node:crypto';
import { hkdf, open, seal, utf8 } from './crypto.ts';
import { HushError } from './errors.ts';

/*
 * Boîte scellée X25519 : chiffrer vers une clé publique, sans secret partagé.
 *
 *   blob = clé éphémère (32) ‖ AES-256-GCM(HKDF(DH(éph, pub), info, éph ‖ pub))
 *
 * `info` lie le chiffré à son usage : une boîte faite pour une demande d'accès
 * ne s'ouvre pas comme une autre.
 */

export interface KeyPair {
  privateKey: KeyObject;
  publicRaw: Uint8Array;
}

export const rawPublic = (key: KeyObject): Uint8Array =>
  new Uint8Array(Buffer.from((key.export({ format: 'jwk' }) as { x: string }).x, 'base64url'));

export const publicKeyObject = (raw: Uint8Array): KeyObject =>
  createPublicKey({ key: { kty: 'OKP', crv: 'X25519', x: Buffer.from(raw).toString('base64url') }, format: 'jwk' });

export const privateKeyObject = (jwk: { x: string; d: string }): KeyObject =>
  createPrivateKey({ key: { kty: 'OKP', crv: 'X25519', x: jwk.x, d: jwk.d }, format: 'jwk' });

export function generateKeyPair(): KeyPair {
  const pair = generateKeyPairSync('x25519');
  return { privateKey: pair.privateKey, publicRaw: rawPublic(pair.publicKey) };
}

function boxKey(shared: Uint8Array, info: string, eph: Uint8Array, pub: Uint8Array): Uint8Array {
  return hkdf(shared, info, Buffer.concat([eph, pub]));
}

function checkPublic(publicRaw: Uint8Array): void {
  if (!(publicRaw instanceof Uint8Array) || publicRaw.length !== 32) {
    throw new HushError(t('clé publique invalide : 32 octets attendus'));
  }
}

export function sealTo(publicRaw: Uint8Array, plaintext: Uint8Array, info: string): Uint8Array {
  checkPublic(publicRaw);
  const eph = generateKeyPair();
  const shared = new Uint8Array(diffieHellman({ privateKey: eph.privateKey, publicKey: publicKeyObject(publicRaw) }));
  const body = seal(boxKey(shared, info, eph.publicRaw, publicRaw), plaintext, utf8(info));
  shared.fill(0);
  return new Uint8Array(Buffer.concat([eph.publicRaw, body]));
}

export function openFrom(privateKey: KeyObject, publicRaw: Uint8Array, blob: Uint8Array, info: string): Uint8Array {
  checkPublic(publicRaw);
  if (blob.length < 32 + 28) throw new HushError(t('boîte scellée invalide'));
  const eph = blob.subarray(0, 32);
  const shared = new Uint8Array(diffieHellman({ privateKey, publicKey: publicKeyObject(eph) }));
  try {
    return open(boxKey(shared, info, eph, publicRaw), blob.subarray(32), utf8(info));
  } finally {
    shared.fill(0);
  }
}
