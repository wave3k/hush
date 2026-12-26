// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * Verrouiller est une action de sécurité : un démon qui ne répond pas n'est pas
 * « aucune session ». Seul l'absence de démon est un succès.
 */
import { afterEach, describe, expect, test } from 'bun:test';
import { mkdtempSync } from 'node:fs';
import { createServer, type Server, type Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { callIfRunning, DaemonSilentError, socketPath } from '../src/broker/client.ts';
import { removeDir } from './support/rm.ts';

const ROOT = join(import.meta.dir, '..');
const dirs: string[] = [];
const servers: Server[] = [];
const sockets: Socket[] = [];

afterEach(async () => {
  for (const s of sockets.splice(0)) s.destroy();
  for (const server of servers.splice(0)) await new Promise<void>((done) => server.close(() => done()));
  for (const dir of dirs.splice(0)) removeDir(dir);
});

const tempHome = (): string => {
  const dir = mkdtempSync(join(tmpdir(), 'hush-lock-'));
  dirs.push(dir);
  return dir;
};

/** Un socket qui accepte la connexion et ne répond jamais : un démon bloqué. */
async function muteDaemon(home: string): Promise<void> {
  const server = createServer((c) => sockets.push(c));
  servers.push(server);
  await new Promise<void>((done) => server.listen(socketPath(home), done));
}

function cli(home: string, args: string[]) {
  const proc = Bun.spawnSync(['bun', 'run', 'src/main.ts', ...args, '--home', home], {
    cwd: ROOT,
    env: { ...process.env, HUSH_SESSION: '', HUSH_TOKEN: '' },
    stdin: 'ignore',
    stdout: 'pipe',
    stderr: 'pipe',
  });
  return { code: proc.exitCode ?? -1, out: proc.stdout.toString(), err: proc.stderr.toString() };
}

describe('démon silencieux', () => {
  test('callIfRunning : socket absent → null, démon muet → erreur', async () => {
    const home = tempHome();
    expect(await callIfRunning(home, { op: 'lock' })).toBeNull();

    await muteDaemon(home);
    await expect(callIfRunning(home, { op: 'lock' })).rejects.toBeInstanceOf(DaemonSilentError);
  });

  test('hush lock sort en 1 sans dire « aucune session » quand le démon ne répond pas', async () => {
    const home = tempHome();
    await muteDaemon(home);

    const result = cli(home, ['lock']);
    expect(result.code).toBe(1);
    expect(result.out).not.toContain('aucune session');
    expect(result.err).toContain('statu');
  });

  test('hush lock reste un succès idempotent sans démon', () => {
    const home = tempHome();
    const result = cli(home, ['lock']);
    expect(result.code).toBe(0);
    // Sortie redirigée, comme sous « eval » : la phrase va sur stderr, pas au shell.
    expect(result.out.trim()).toBe('unset HUSH_SESSION;');
    expect(result.err).toContain('aucune session');
  });

  test('hush daemon stop échoue aussi sur un démon muet', async () => {
    const home = tempHome();
    await muteDaemon(home);
    expect(cli(home, ['daemon', 'stop']).code).toBe(1);
  });
});
