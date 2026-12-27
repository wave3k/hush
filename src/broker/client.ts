// SPDX-License-Identifier: AGPL-3.0-or-later
import { t } from '../i18n.ts';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { createConnection } from 'node:net';
import { StringDecoder } from 'node:string_decoder';
import { HushError } from '../errors.ts';
import type { Reply, Request } from './protocol.ts';

/** Aucun démon n'écoute (socket absent ou refusé) : un état, pas une panne. */
export class NoDaemonError extends HushError {}

/** Un démon écoute mais n'a pas répondu à temps : son état est inconnu. */
export class DaemonSilentError extends HushError {}

export const socketPath = (home: string): string => join(home, 'session.sock');

const TIMEOUT_MS = 1500;

/**
 * Le journal se déchiffre entrée par entrée et une sauvegarde le relit : sur un
 * coffre ancien, plusieurs secondes. Couper avant annoncerait un échec alors que
 * le démon termine le travail.
 */
const LONG_OPS = new Set(['audit', 'audit.retention', 'audit.export', 'audit.prune', 'backup']);
const LONG_TIMEOUT_MS = 10 * 60_000;

/** Ce que le démon peut avoir fait même si sa réponse n'est pas arrivée. */
const WRITE_OPS = new Set([
  'add', 'edit', 'rm', 'restore', 'purge', 'rollback', 'approve', 'deny', 'proposal.accept', 'proposal.reject', 'backup', 'audit.export', 'audit.prune',
  'invite', 'pair', 'unpair', 'token.create', 'token.revoke', 'token.rotate', 'token.purge',
]);

/** Le déverrouillage dérive la clé (Argon2id) : il lui faut plus qu'un aller-retour. */
export const timeoutFor = (op: Request): number => {
  if (LONG_OPS.has(op.op)) return LONG_TIMEOUT_MS;
  return op.op === 'unlock' || op.password ? 15_000 : TIMEOUT_MS;
};

const silentMessage = (op: Request): string =>
  WRITE_OPS.has(op.op)
    ? t('le démon de session n’a pas répondu à temps : l’opération a peut-être eu lieu — vérifie avant de la relancer')
    : t('le démon de session ne répond pas');

/**
 * Une requête = une connexion. C'est simple, ça évite les états partagés,
 * et sur un socket Unix le coût est négligeable.
 */
export function call<T>(home: string, op: Request): Promise<T> {
  const path = socketPath(home);

  return new Promise<T>((resolve, reject) => {
    const socket = createConnection(path);
    let buffer = '';
    let settled = false;

    const finish = (fn: () => void) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      socket.destroy();
      fn();
    };

    const timer = setTimeout(
      () => finish(() => reject(new DaemonSilentError(silentMessage(op)))),
      timeoutFor(op),
    );

    socket.on('connect', () => {
      socket.write(`${JSON.stringify(op)}\n`);
    });

    // Un caractère UTF-8 coupé entre deux paquets reste entier.
    const decoder = new StringDecoder('utf8');
    socket.on('data', (chunk) => {
      buffer += decoder.write(chunk);
      const newline = buffer.indexOf('\n');
      if (newline === -1) return;
      const line = buffer.slice(0, newline);

      finish(() => {
        let reply: Reply<T>;
        try {
          reply = JSON.parse(line) as Reply<T>;
        } catch {
          reject(new HushError(t('réponse invalide du démon')));
          return;
        }
        if (reply.ok) resolve(reply.data);
        else reject(new HushError(reply.error, reply.code));
      });
    });

    socket.on('error', (error: NodeJS.ErrnoException) => {
      finish(() =>
        reject(
          error.code === 'ENOENT' || error.code === 'ECONNREFUSED'
            ? new NoDaemonError(t('aucune session de coffre en cours'))
            : new HushError(t('socket : {v}', { v: error.message })),
        ),
      );
    });
  });
}

/**
 * Pour les actions de sécurité (verrouiller, arrêter) : `null` seulement si
 * aucun démon n'écoute. Un démon qui ne répond pas lève — `tryCall` le
 * confondrait avec « pas de session » et l'on croirait le coffre verrouillé.
 */
export async function callIfRunning<T>(home: string, op: Request): Promise<T | null> {
  if (!existsSync(socketPath(home))) return null;
  try {
    return await call<T>(home, op);
  } catch (error) {
    if (error instanceof NoDaemonError) return null;
    throw error;
  }
}

/** Renvoie null si aucun démon n'écoute (pas une erreur). */
export async function tryCall<T>(home: string, op: Request): Promise<T | null> {
  if (!existsSync(socketPath(home))) return null;
  try {
    return await call<T>(home, op);
  } catch {
    return null;
  }
}

export const isRunning = (home: string): Promise<boolean> =>
  tryCall<{ pong: true }>(home, { op: 'ping' }).then((r) => r !== null);

/** Quelqu'un écoute-t-il sur ce socket ? Le noyau accepte même si le démon est occupé. */
export function socketAlive(path: string, timeoutMs = 1000): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = createConnection(path);
    const done = (alive: boolean) => {
      clearTimeout(timer);
      socket.destroy();
      resolve(alive);
    };
    const timer = setTimeout(() => done(false), timeoutMs);
    socket.once('connect', () => done(true));
    socket.once('error', () => done(false));
  });
}

/**
 * Arrête le démon et attend la disparition de son socket. Contrairement à un
 * `tryCall` silencieux, un refus ou un dépassement de délai lève : sinon le
 * démon garderait l'ancien coffre (et sa clé) ouvert pendant qu'on remplace le
 * fichier sous lui.
 */
export async function stopDaemonOrFail(home: string): Promise<void> {
  const path = socketPath(home);
  if (!existsSync(path)) return;
  await tryCall(home, { op: 'shutdown' });
  const deadline = Date.now() + 5000;
  while (existsSync(path)) {
    if (Date.now() > deadline) {
      throw new HushError(
        t('le démon de session ne s’est pas arrêté — termine son processus (kill) puis réessaie'),
      );
    }
    await new Promise((done) => setTimeout(done, 50));
  }
}
