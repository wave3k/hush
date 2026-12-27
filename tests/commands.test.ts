// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * Des commandes qui échouaient ou mentaient : mot de passe lu une seule fois sur
 * stdin, verrouillage selon le shell, corbeille, sorties JSON, démon lent.
 */
import { afterEach, describe, expect, test } from 'bun:test';
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { createServer, type Server, type Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { call, socketPath, timeoutFor } from '../src/broker/client.ts';
import { isCompiled } from '../src/broker/spawn.ts';
import { insertClient, openDb } from '../src/db.ts';
import { dropPartialSecret, runCaptured } from '../src/exec.ts';
import { removeDir } from './support/rm.ts';
import { WINDOWS } from './support/platform.ts';

const ROOT = join(import.meta.dir, '..');
const PASSWORD = 'correct horse battery staple';
const dirs: string[] = [];
const servers: Server[] = [];
const sockets: Socket[] = [];

afterEach(async () => {
  for (const socket of sockets.splice(0)) socket.destroy();
  for (const server of servers.splice(0)) await new Promise<void>((done) => server.close(() => done()));
  for (const dir of dirs.splice(0)) removeDir(dir);
});

const tempHome = (): string => {
  const dir = mkdtempSync(join(tmpdir(), 'hush-cmd-'));
  dirs.push(dir);
  return dir;
};

/** `password` passe par stdin, comme dans un script ; sans lui, par l'environnement. */
async function cli(home: string, args: string[], stdin?: string) {
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (value !== undefined && !key.startsWith('HUSH_')) env[key] = value;
  }
  Object.assign(env, { HUSH_LANG: 'fr' }, stdin === undefined ? { HUSH_PASSWORD: PASSWORD } : {});
  const proc = Bun.spawn([process.execPath, 'run', 'src/main.ts', ...args, '--home', home], {
    cwd: ROOT,
    env,
    stdin: new TextEncoder().encode(stdin ?? ''),
    stdout: 'pipe',
    stderr: 'pipe',
  });
  const [out, err] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text()]);
  return { code: await proc.exited, out, err };
}

async function vault(): Promise<string> {
  const home = tempHome();
  expect((await cli(home, ['init', '--json'])).code).toBe(0);
  expect((await cli(home, ['add', 'openai', '--value', 'sk-1', '--tag', 'dev'])).code).toBe(0);
  return home;
}

describe('mot de passe sur stdin', () => {
  test('les commandes en plusieurs étapes ne le lisent qu’une fois', async () => {
    const home = await vault();
    const piped = `${PASSWORD}\n`;
    expect((await cli(home, ['token', 'create', '--for', 'bot', '--tag', 'dev', '--json'])).code).toBe(0);
    const [token] = (await cli(home, ['token', 'list', '--json'])).out.trim().split('\n').map((line) => JSON.parse(line));

    const rotated = await cli(home, ['token', 'rotate', token.id, '--json'], piped);
    expect({ code: rotated.code, err: rotated.err }).toEqual({ code: 0, err: '' });

    const revoked = await cli(home, ['token', 'revoke', '--for', 'bot', '--json'], piped);
    expect({ code: revoked.code, err: revoked.err }).toEqual({ code: 0, err: '' });

    const db = openDb(join(home, 'vault.db'));
    insertClient(db, { id: 'vieux-portable', label: 'vieux', fingerprint: null, pairedAt: Date.now(), lastSeenAt: null });
    db.close();
    const unpaired = await cli(home, ['unpair', 'vieux-po', '--json'], piped);
    expect({ code: unpaired.code, err: unpaired.err }).toEqual({ code: 0, err: '' });
  }, 60_000);

  test('un mauvais mot de passe reste refusé', async () => {
    const home = await vault();
    expect((await cli(home, ['token', 'revoke', '--for', 'bot'], 'mauvais mot de passe\n')).code).toBe(2);
  }, 60_000);
});

describe('corbeille et sorties', () => {
  test('list --trash ne montre que la corbeille', async () => {
    const home = await vault();
    expect((await cli(home, ['list', '--trash', '--json'])).out.trim()).toBe('');
    expect((await cli(home, ['add', 'jetable', '--value', 'x'])).code).toBe(0);
    expect((await cli(home, ['rm', 'jetable', '--yes'])).code).toBe(0);
    const names = (await cli(home, ['list', '--trash', '--json'])).out.trim().split('\n').map((line) => JSON.parse(line).name);
    expect(names).toEqual(['jetable']);
    expect((await cli(home, ['list', '--json'])).out).not.toContain('jetable');
  }, 60_000);

  test('daemon et disconnect répondent en JSON ; une action inconnue échoue', async () => {
    const home = tempHome();
    expect(JSON.parse((await cli(home, ['daemon', 'stop', '--json'])).out)).toEqual({ running: false, stopped: false });
    expect((await cli(home, ['daemon', 'stpo'])).code).toBe(1);
    expect((await cli(home, ['disconnect', 'absent', '--json'])).code).toBe(1);
  }, 60_000);

  test('lock retire le jeton avec la syntaxe du shell demandé', async () => {
    const home = tempHome();
    // stdout redirigé, comme sous « eval » : seule la ligne du shell y va.
    const line = async (args: string[]) => (await cli(home, ['lock', ...args])).out.trim();
    expect(await line([])).toBe('unset HUSH_SESSION;');
    expect(await line(['--shell', 'fish'])).toBe('set -e HUSH_SESSION;');
    expect(await line(['--shell', 'pwsh'])).toBe('Remove-Item Env:HUSH_SESSION -ErrorAction SilentlyContinue;');
    const unknown = await cli(home, ['lock', '--shell', 'tcsh']);
    expect({ code: unknown.code, out: unknown.out }).toEqual({ code: 1, out: '' });
    expect((await cli(home, ['unlock', '--shell', 'constructor'])).code).toBe(1);
  }, 60_000);
});

describe('démon lent', () => {
  /** Un démon qui répond après `delayMs`, ou jamais. */
  async function slowDaemon(home: string, delayMs: number | null): Promise<void> {
    const server = createServer((socket) => {
      sockets.push(socket);
      socket.on('data', () => {
        if (delayMs !== null) setTimeout(() => socket.write('{"ok":true,"data":"fini"}\n'), delayMs);
      });
    });
    servers.push(server);
    await new Promise<void>((done) => server.listen(socketPath(home), done));
  }

  test('journal et sauvegarde attendent la réponse', async () => {
    const home = tempHome();
    await slowDaemon(home, 2000);
    expect(await call<string>(home, { op: 'audit' })).toBe('fini');
    expect(timeoutFor({ op: 'backup', dest: 'x' })).toBeGreaterThan(60_000);
    expect(timeoutFor({ op: 'status' })).toBeLessThan(5000);
  }, 20_000);

  test('une écriture sans réponse ne se donne pas pour échouée', async () => {
    const home = tempHome();
    await slowDaemon(home, null);
    await expect(call(home, { op: 'rm', name: 'x' })).rejects.toThrow('peut-être eu lieu');
    await expect(call(home, { op: 'list' })).rejects.toThrow('ne répond pas');
  }, 20_000);
});

describe.skipIf(WINDOWS)('hush_exec', () => {
  const run = (script: string) =>
    runCaptured({ command: ['sh', '-c', script], value: 'valeur-secrete', envName: 'CLE', timeoutMs: 1000 });
  const alive = (pid: number): boolean => {
    try {
      process.kill(pid, 0);
      return true;
    } catch {
      return false;
    }
  };

  test('le délai arrête aussi les sous-processus', async () => {
    const started = Date.now();
    const result = await run('sleep 30 & echo $!; wait');
    expect(result.timedOut).toBe(true);
    expect(Date.now() - started).toBeLessThan(5000);
    const pid = Number(result.stdout.trim());
    expect(pid).toBeGreaterThan(1);
    await Bun.sleep(200);
    expect(alive(pid)).toBe(false);
  }, 20_000);

  test('un sous-processus qui garde la sortie après la fin ne bloque pas l’appel', async () => {
    const result = await run('sleep 30 & echo fini');
    expect({ timedOut: result.timedOut, out: result.stdout }).toEqual({ timedOut: true, out: 'fini\n' });
  }, 20_000);

  test('arrêter le serveur arrête aussi la commande', async () => {
    const home = tempHome();
    const script = join(home, 'serveur.ts');
    const pidFile = join(home, 'pid');
    writeFileSync(
      script,
      `import { runCaptured } from ${JSON.stringify(join(ROOT, 'src/exec.ts'))};\n` +
        `await runCaptured({ command: ['sh', '-c', 'echo $$ > ${pidFile}; exec sleep 30'], value: 'v-secrete', envName: 'CLE', timeoutMs: 60000 });\n`,
    );
    const server = Bun.spawn([process.execPath, 'run', script], { cwd: ROOT, stdout: 'ignore', stderr: 'ignore' });
    let pid = 0;
    for (let i = 0; i < 100 && !pid; i += 1) {
      await Bun.sleep(100);
      if (existsSync(pidFile)) pid = Number(readFileSync(pidFile, 'utf8').trim());
    }
    expect(pid).toBeGreaterThan(1);
    server.kill('SIGTERM');
    await server.exited;
    expect(server.signalCode).toBe('SIGTERM');
    await Bun.sleep(200);
    expect(alive(pid)).toBe(false);
  }, 20_000);

  // « setsid » n'existe pas partout (macOS) : le cas n'est joué que là où il se trouve.
  test.skipIf(!Bun.which('setsid'))('même sorti du groupe, il ne retient pas la réponse', async () => {
    const started = Date.now();
    const result = await run('setsid sleep 6 & echo fini');
    expect(result.timedOut).toBe(true);
    expect(Date.now() - started).toBeLessThan(5000);
  }, 20_000);
});

describe.skipIf(!WINDOWS)('hush_exec sous Windows', () => {
  test('un sous-processus resté après la commande est arrêté au délai', async () => {
    // « detached » : le sous-processus sort du job de Bun et survit à son parent.
    const script =
      "const c = Bun.spawn([process.execPath, '-e', 'await Bun.sleep(30000)'], " +
      "{ detached: true, stdin: 'ignore', stdout: 'inherit', stderr: 'inherit' }); c.unref(); console.log(c.pid);";
    const result = await runCaptured({ command: [process.execPath, '-e', script], value: 'valeur-secrete', envName: 'CLE', timeoutMs: 5000 });
    expect(result.timedOut).toBe(true);
    const pid = Number(result.stdout.trim());
    expect(pid).toBeGreaterThan(1);
    await Bun.sleep(500);
    expect(() => process.kill(pid, 0)).toThrow();
  }, 30_000);
});

test('le binaire compilé se reconnaît sur chaque plateforme', () => {
  expect(isCompiled('/$bunfs/root/hush')).toBe(true);
  expect(isCompiled('B:/~BUN/root/hush.exe')).toBe(true);
  expect(isCompiled('B:\\~BUN\\root\\hush.exe')).toBe(true);
  expect(isCompiled('/home/x/hush/src/main.ts')).toBe(false);
  expect(isCompiled('C:\\hush\\src\\main.ts')).toBe(false);
});

describe('hush_exec : capture coupée', () => {
  test('un secret coupé par la limite de capture ne sort pas en clair', async () => {
    const value = `HUSH-TEST-${'A'.repeat(180)}`;
    // Répétée telle quelle : la coupure à 1 Mio tombe au milieu d'une copie, et le
    // masquage des copies entières ramène le reste sous la limite de retour.
    const script = 'process.stdout.write(process.env.CLE.repeat(6000))';
    for (const stream of ['stdout', 'stderr'] as const) {
      const result = await runCaptured({
        command: [process.execPath, '-e', script.replace('stdout', stream)],
        value,
        envName: 'CLE',
        timeoutMs: 10_000,
      });
      expect(result.truncated).toBe(true);
      expect(result[stream]).toContain('[REDACTED]');
      expect(result[stream]).not.toContain('HUSH-TEST');
    }
  });

  test('seul un début de secret en fin de texte est retiré, sous chacune de ses formes', () => {
    const value = 'abab-abac-é-fin-du-secret';
    const forms = [value, encodeURIComponent(value), Buffer.from(value).toString('base64'), Buffer.from(value).toString('hex')];
    for (const form of forms) {
      for (let length = 1; length < form.length; length += 1) {
        expect(dropPartialSecret(`journal: ${form.slice(0, length)}`, value)).toBe('journal: ');
      }
    }
    expect(dropPartialSecret('journal: ababab', value)).toBe('journal: ab');
    expect(dropPartialSecret('abab-abac puis fini.', value)).toBe('abab-abac puis fini.');
    expect(dropPartialSecret('', value)).toBe('');
  });

  test('un grand secret répétitif ne bloque pas le serveur', () => {
    const value = `${'a'.repeat(1024 * 1024 - 1)}b`;
    const started = performance.now();
    expect(dropPartialSecret(`${'a'.repeat(500_000)}c${'a'.repeat(500_000)}`, value)).toBe(`${'a'.repeat(500_000)}c`);
    // Sortie binaire : de longues suites de caractères illisibles.
    const binary = `${'\uFFFD'.repeat(1_000_000)}x`;
    expect(dropPartialSecret(binary, value)).toBe(binary);
    expect(performance.now() - started).toBeLessThan(3000);
  });
});
