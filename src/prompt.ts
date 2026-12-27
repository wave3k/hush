// SPDX-License-Identifier: AGPL-3.0-or-later
import { t } from './i18n.ts';
import { envVar } from './env.ts';
import { AuthError, HushError } from './errors.ts';

/** Décodé en une fois : un caractère UTF-8 à cheval sur deux paquets reste entier. */
async function readAllStdin(): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) {
    chunks.push(typeof chunk === 'string' ? Buffer.from(chunk) : (chunk as Buffer));
  }
  return Buffer.concat(chunks).toString('utf8');
}

/**
 * Première ligne d'une entrée redirigée. Un fichier écrit sous Windows, ou un
 * tube PowerShell, finit ses lignes par CRLF : le retour chariot ne fait pas
 * partie du mot de passe.
 */
const firstLine = (text: string): string => text.split(/\r?\n/, 1)[0] ?? '';

/** Comme readAllStdin, mais s'arrête au-delà de `max` octets (null : trop grand). */
async function readAllStdinLimited(max: number): Promise<string | null> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of process.stdin) {
    const buffer = typeof chunk === 'string' ? Buffer.from(chunk) : (chunk as Buffer);
    size += buffer.length;
    if (size > max) return null;
    chunks.push(buffer);
  }
  return Buffer.concat(chunks).toString('utf8');
}

export { readAllStdin, readAllStdinLimited };

/**
 * Saisie sans écho. Si stdin n'est pas un TTY (pipe, script), on lit une ligne.
 * `HUSH_PASSWORD` est géré plus haut par la CLI.
 */
export async function promptHidden(label: string): Promise<string> {
  if (!process.stdin.isTTY) {
    const line = firstLine(await readAllStdin());
    if (!line) throw new HushError(t('aucune entrée sur stdin'));
    return line;
  }

  process.stderr.write(label);
  const stdin = process.stdin;
  stdin.setRawMode(true);
  stdin.resume();

  return new Promise<string>((resolve, reject) => {
    let value = '';

    const cleanup = () => {
      stdin.setRawMode(false);
      stdin.pause();
      stdin.off('data', onData);
    };

    const onData = (buf: Buffer) => {
      for (const ch of buf.toString('utf8')) {
        if (ch === '\r' || ch === '\n') {
          cleanup();
          process.stderr.write('\n');
          resolve(value);
          return;
        }
        if (ch === '\u0003') {
          cleanup();
          process.stderr.write('\n');
          reject(new HushError(t('annulé')));
          return;
        }
        if (ch === '\u007f' || ch === '\b') {
          value = value.slice(0, -1);
          continue;
        }
        if (ch >= ' ') value += ch;
      }
    };

    stdin.on('data', onData);
  });
}

/**
 * Jette ce qui est tapé pendant `ms` : une fenêtre qui prend le focus reçoit la
 * fin de ce qu'on écrivait ailleurs.
 */
export async function discardInput(ms: number): Promise<void> {
  const stdin = process.stdin;
  if (!stdin.isTTY) return;
  const ignore = () => {};
  stdin.setRawMode(true);
  stdin.on('data', ignore);
  stdin.resume();
  await new Promise((resolve) => setTimeout(resolve, ms));
  stdin.pause();
  stdin.off('data', ignore);
  stdin.setRawMode(false);
}

/** Ligne simple avec écho, pour les confirmations. */
export async function promptLine(label: string): Promise<string> {
  if (!process.stdin.isTTY) {
    return firstLine(await readAllStdin()).trim();
  }
  process.stderr.write(label);
  const stdin = process.stdin;
  stdin.resume();
  return new Promise<string>((resolve) => {
    let value = '';
    const cleanup = () => {
      stdin.pause();
      stdin.off('data', onData);
    };
    const onData = (buf: Buffer) => {
      for (const ch of buf.toString('utf8')) {
        if (ch === '\r' || ch === '\n') {
          cleanup();
          process.stderr.write('\n');
          resolve(value);
          return;
        }
        if (ch === '\u007f' || ch === '\b') {
          value = value.slice(0, -1);
          continue;
        }
        if (ch >= ' ') value += ch;
      }
    };
    stdin.on('data', onData);
  });
}

/** Mot de passe : variable d'environnement d'abord, sinon saisie. */
export async function resolvePassword(confirm = false): Promise<string> {
  const fromEnv = envVar('PASSWORD');
  if (fromEnv) return fromEnv;

  if (!process.stdin.isTTY) {
    const line = firstLine(await readAllStdin());
    if (!line) {
      throw new AuthError(
        t('accès refusé : ni session (HUSH_SESSION), ni jeton (HUSH_TOKEN), ni mot de passe — refus par défaut'),
      );
    }
    return line;
  }

  const first = await promptHidden(t('Mot de passe maître : '));
  if (!first) throw new HushError(t('le mot de passe ne peut pas être vide'));

  if (confirm) {
    const second = await promptHidden(t('Confirme le mot de passe : '));
    if (first !== second) throw new HushError(t('les deux saisies ne correspondent pas'));
  }
  return first;
}

/**
 * Nouveau mot de passe : `HUSH_NEW_PASSWORD`, sinon deux saisies masquées.
 * Hors terminal, la variable est obligatoire : stdin sert déjà à autre chose
 * (mot de passe actuel ou mots de secours).
 */
export async function resolveNewPassword(): Promise<string> {
  const fromEnv = envVar('NEW_PASSWORD');
  if (fromEnv) return fromEnv;

  if (!process.stdin.isTTY) {
    throw new HushError(t('nouveau mot de passe requis : définis HUSH_NEW_PASSWORD (pas de terminal)'));
  }

  const first = await promptHidden(t('Nouveau mot de passe maître : '));
  if (!first) throw new HushError(t('le mot de passe ne peut pas être vide'));
  const second = await promptHidden(t('Confirme le nouveau mot de passe : '));
  if (first !== second) throw new HushError(t('les deux saisies ne correspondent pas'));
  return first;
}
