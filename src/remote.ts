// SPDX-License-Identifier: AGPL-3.0-or-later
import { lstatSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { t } from './i18n.ts';
import { envVar } from './env.ts';
import { HushError } from './errors.ts';
import { resolvePassword } from './prompt.ts';
import type { ContextEntry } from './config.ts';
import type { Op, Reply } from './broker/protocol.ts';

const remoteBin = (): string => envVar('REMOTE_BIN') ?? 'hush';
/** Client SSH à utiliser (chemin absolu possible). */
const sshBin = (): string => envVar('SSH_BIN') || 'ssh';

/** Secondes pendant lesquelles une connexion SSH inutilisée reste ouverte. */
const REUSE_SECONDS = 60;

/**
 * Dossier privé des sockets de connexion SSH réutilisée, ou `null` si on ne peut
 * pas en garantir la sûreté. `XDG_RUNTIME_DIR` d'abord (0700, propre à la
 * session) ; sinon un dossier du répertoire temporaire, vérifié : à nous, pas un
 * lien, inaccessible aux autres. Le chemin d'un socket Unix est limité à ~104
 * caractères : au-delà, repli sur /tmp.
 */
function reuseDir(): string | null {
  const uid = process.getuid?.();
  if (uid === undefined) return null;

  const runtime = process.env.XDG_RUNTIME_DIR;
  let dir =
    runtime && runtime.startsWith('/') ? join(runtime, 'hush') : join(tmpdir(), `hush-ssh-${uid}`);
  // « /cm-<40 car. de %C> » plus le suffixe temporaire que ssh ajoute pendant la création.
  if (dir.length + 62 > 100) dir = `/tmp/hush-ssh-${uid}`;

  try {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const info = lstatSync(dir);
    if (!info.isDirectory() || info.isSymbolicLink() || info.uid !== uid || (info.mode & 0o077) !== 0) {
      return null;
    }
  } catch {
    return null;
  }
  return dir;
}

let cachedReuseDir: string | null | undefined;

/**
 * Options SSH qui gardent une connexion ouverte entre deux appels.
 *
 * Chaque appel distant ouvrait sa propre connexion : la poignée de main SSH coûte
 * une dizaine d'allers-retours (près de 2 s à 175 ms de latence), alors que la
 * requête elle-même n'en demande qu'un. Avec une connexion partagée, un appel
 * passe de 2-3 s à ~0,4 s. Le mot de passe maître n'y reste pas : il est renvoyé
 * à chaque requête, comme avant. `HUSH_SSH_REUSE=0` désactive.
 */
export function sshReuseOptions(): string[] {
  if (envVar('SSH_REUSE') === '0' || process.platform === 'win32') return [];
  if (cachedReuseDir === undefined) cachedReuseDir = reuseDir();
  if (cachedReuseDir === null) return [];
  return [
    '-o', 'ControlMaster=auto',
    '-o', `ControlPath=${cachedReuseDir}/cm-%C`,
    '-o', `ControlPersist=${REUSE_SECONDS}`,
    // Une liaison morte se voit en ~30 s au lieu d'attendre le délai TCP.
    '-o', 'ServerAliveInterval=10',
    '-o', 'ServerAliveCountMax=3',
  ];
}

/**
 * Transport distant = SSH + le même binaire.
 * Le client envoie une requête JSON sur stdin, le distant répond sur stdout.
 * Aucun port à ouvrir, aucune authentification à inventer : SSH fait le travail.
 */
export async function rpcTo(host: string, request: unknown): Promise<Reply> {
  if (!host || host.startsWith('-') || /\s/.test(host)) {
    throw new HushError(t('hôte SSH invalide : « {host} »', { host }));
  }
  const proc = Bun.spawn(
    // « -- » : un hôte qui commence par « - » ne doit pas être lu comme une option de ssh.
    [
      sshBin(),
      '-o', 'BatchMode=yes',
      '-o', 'ConnectTimeout=10',
      ...sshReuseOptions(),
      '--', host, remoteBin(), '__rpc',
    ],
    { stdin: 'pipe', stdout: 'pipe', stderr: 'pipe' },
  );

  proc.stdin.write(JSON.stringify(request));
  proc.stdin.end();

  const [out, err, code] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);

  const line = out.trim().split('\n').filter(Boolean).pop() ?? '';
  if (!line) {
    const detail = err.trim() || t('ssh a quitté avec le code {code}', { code });
    throw new HushError(t('aucune réponse du coffre distant ({host}) : {detail}', { host, detail }));
  }

  try {
    return JSON.parse(line) as Reply;
  } catch {
    throw new HushError(t('réponse illisible du coffre distant ({host})', { host }));
  }
}

function unwrap<T>(reply: Reply<T>): T {
  if (reply.ok) return reply.data;
  throw new HushError(reply.error, reply.code);
}

/**
 * Une requête brute vers un coffre distant, au nom de l'appareil appairé. Ni
 * mot de passe ni jeton n'y sont ajoutés : l'appelant met ce qu'il faut.
 */
export async function rpcRaw<T>(entry: ContextEntry, request: Record<string, unknown>): Promise<T> {
  const host = entry.target.replace(/^ssh:\/\//, '');
  return unwrap(await rpcTo(host, { ...request, client_id: entry.clientId })) as T;
}

/**
 * Mot de passe accepté, gardé en mémoire le temps de la commande : « unpair » ou
 * « token revoke » font plusieurs appels, et un mot de passe lu sur stdin ne se
 * lit qu'une fois.
 */
const accepted = new Map<string, string>();

/** Mot de passe déjà saisi (« hush review »), ou null pour l'oublier. */
export function presentPassword(entry: ContextEntry, password: string | null): void {
  if (password === null) accepted.delete(entry.target);
  else accepted.set(entry.target, password);
}

/**
 * Le serveur demande-t-il le mot de passe ? « reason » le dit sans dépendre de sa
 * langue ; les messages restent reconnus pour un serveur pas encore mis à jour.
 */
function wantsPassword(reply: Extract<Reply, { ok: false }>): boolean {
  if (reply.code !== 2) return false;
  if (reply.reason === 'password_required') return true;
  return /mot de passe requis|verrouillé|password required|vault locked/.test(reply.error);
}

/**
 * Exécute une opération sur un contexte distant.
 * Si le coffre distant est verrouillé, on demande le mot de passe une fois
 * et on rejoue la requête.
 */
export async function rpcContext<T>(entry: ContextEntry, op: Op): Promise<T> {
  const { host } = { host: entry.target.replace(/^ssh:\/\//, '') };
  const token = envVar('TOKEN');
  const known = envVar('PASSWORD') ?? accepted.get(entry.target);

  const first = await rpcTo(host, {
    ...op,
    client_id: entry.clientId,
    ...(token ? { token } : {}),
    ...(known ? { password: known } : {}),
  });

  if (first.ok) return first.data as T;

  // Un jeton verrouillé n'existe pas : seule l'absence de mot de passe se rejoue.
  if (!token && wantsPassword(first)) {
    const password = await resolvePassword(false);
    const second = await rpcTo(host, { ...op, client_id: entry.clientId, password });
    const data = unwrap(second) as T;
    accepted.set(entry.target, password);
    return data;
  }

  throw new HushError(first.error, first.code);
}
