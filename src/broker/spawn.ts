// SPDX-License-Identifier: AGPL-3.0-or-later
import { t } from '../i18n.ts';
import { envVar } from '../env.ts';
import { spawn } from 'node:child_process';
import { join } from 'node:path';
import { loadConfig } from '../config.ts';
import { HushError } from '../errors.ts';
import { socketAlive, socketPath, tryCall } from './client.ts';
import type { StatusPayload } from './protocol.ts';

/** Dans un binaire compilé, le point d'entrée vit dans un FS virtuel : « B:\~BUN\ » sous Windows. */
export const isCompiled = (main: string = Bun.main): boolean =>
  main.startsWith('/$bunfs') || /^[A-Za-z]:[\\/]~BUN[\\/]/.test(main);

/** Ce programme, avec ces arguments : le binaire compilé, ou Bun sur les sources. */
export function selfCommand(args: string[]): { cmd: string; args: string[] } {
  if (isCompiled()) return { cmd: process.execPath, args };
  return { cmd: process.execPath, args: ['run', join(import.meta.dir, '..', 'main.ts'), ...args] };
}

/**
 * Environnement du démon : il reçoit le mot de passe par `unlock`, jamais par
 * l'environnement. Sinon il resterait lisible dans `/proc/<pid>/environ`.
 */
export function brokerEnv(base: NodeJS.ProcessEnv, home: string): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...base, HUSH_HOME: home };
  for (const prefix of ['HUSH', 'COLDVAULT']) {
    delete env[`${prefix}_PASSWORD`];
    delete env[`${prefix}_NEW_PASSWORD`];
  }
  return env;
}

/** Démarre le démon s'il ne tourne pas déjà, et attend qu'il écoute. */
export async function ensureBroker(home: string): Promise<void> {
  const existing = await tryCall<StatusPayload>(home, { op: 'status' });
  if (existing) return;

  // Un démon occupé (un déverrouillage en cours) répond lentement : on l'attend
  // plutôt que d'en lancer un second, qui le rendrait injoignable.
  if (await socketAlive(socketPath(home))) {
    const until = Date.now() + 15_000;
    while (Date.now() < until) {
      if (await tryCall<StatusPayload>(home, { op: 'status' })) return;
      await new Promise((resolve) => setTimeout(resolve, 250));
    }
    throw new HushError(t('le démon de session ne répond pas — réessaie dans un instant'));
  }

  const { cmd, args } = selfCommand(['__broker']);
  const env = brokerEnv(process.env, home);
  if (!envVar('AUTO_LOCK')) {
    try {
      env.HUSH_AUTO_LOCK = String(loadConfig(home).preferences.autoLockSeconds);
    } catch {
      env.HUSH_AUTO_LOCK = '900';
    }
  }
  const child = spawn(cmd, args, {
    detached: true,
    stdio: 'ignore',
    env,
  });
  child.unref();

  const deadline = Date.now() + 5000;
  while (Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 100));
    const status = await tryCall<StatusPayload>(home, { op: 'status' });
    if (status) return;
  }

  throw new HushError(
    t("le démon de session n'a pas démarré ({home}) — essaie « hush daemon stop » puis réessaie", { home: socketPath(home) }),
  );
}
