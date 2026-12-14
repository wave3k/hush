// SPDX-License-Identifier: AGPL-3.0-or-later
import { sha256, utf8 } from './crypto.ts';
import { consumePairingCode, insertPairingCode } from './db.ts';
import type { Database } from 'bun:sqlite';
import { decodeMnemonic, formatMnemonic, inviteWords, normalizeMnemonic } from './mnemonic.ts';
import { randomBytesN } from './crypto.ts';

export const INVITE_TTL_MS = 10 * 60 * 1000;

export function hashInvite(code: string): string {
  const normalized = normalizeMnemonic(code).join(' ');
  return Buffer.from(sha256(utf8(normalized))).toString('hex');
}

/** Code à 12 mots, usage unique, valable 10 minutes. */
export function createInvite(db: Database): { words: string[]; expires_at: number } {
  const words = inviteWords(randomBytesN(16));
  const expires_at = Date.now() + INVITE_TTL_MS;
  insertPairingCode(db, hashInvite(formatMnemonic(words)), expires_at);
  return { words, expires_at };
}

/** 12 mots BIP-39 à la somme de contrôle valide, entrée bornée. */
export function validInviteCode(code: unknown): code is string {
  if (typeof code !== 'string' || code.length > 2048) return false;
  const words = normalizeMnemonic(code);
  if (words.length !== 12) return false;
  try {
    decodeMnemonic(words);
    return true;
  } catch {
    return false;
  }
}

/** Un code mal formé est refusé sans rien consommer. */
export function consumeInvite(db: Database, code: string): boolean {
  if (!validInviteCode(code)) return false;
  return consumePairingCode(db, hashInvite(code));
}

const COLORS = [
  'bleu', 'vert', 'rouge', 'ambre', 'gris', 'rose', 'violet', 'cyan',
  'or', 'argent', 'brun', 'jade', 'corail', 'indigo', 'olive', 'turquoise',
];

const ANIMALS = [
  'chat', 'loup', 'renard', 'ours', 'aigle', 'hibou', 'lynx', 'orque',
  'panda', 'corbeau', 'heron', 'loutre', 'bison', 'faucon', 'phoque', 'tigre',
];

/**
 * Empreinte courte, lisible à voix haute, pour comparer deux écrans.
 * Ce n'est pas un secret : elle sert à repérer un coffre qui n'est pas le bon.
 */
export function fingerprint(vaultId: string): string {
  const hash = sha256(utf8(vaultId));
  const color = COLORS[hash[0] % COLORS.length];
  const animal = ANIMALS[hash[1] % ANIMALS.length];
  const number = String(((hash[2] << 8) | hash[3]) % 100).padStart(2, '0');
  return `${color}-${animal}-${number}`;
}
