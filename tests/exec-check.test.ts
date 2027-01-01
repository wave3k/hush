// SPDX-License-Identifier: AGPL-3.0-or-later
/** « hush exec » ne montre pas le secret ; « hush check » ne l'envoie qu'à GitHub. */
import { afterEach, describe, expect, test } from 'bun:test';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openDb } from '../src/db.ts';
import { childEnv, checkEnvName, defaultEnvName } from '../src/exec.ts';
import { checkGithubToken, grants } from '../src/githubCheck.ts';
import { createToken } from '../src/tokens.ts';
import { addItem, initVault, unlockVault } from '../src/vault.ts';
import { removeDir } from './support/rm.ts';
import { WINDOWS } from './support/platform.ts';

const ROOT = join(import.meta.dir, '..');
const PASSWORD = 'correct horse battery staple';
// Faux jeton assemblé à l'exécution : écrit d'un bloc, le scan de secrets le prend pour un vrai.
const SECRET = ['ghp', '0123456789abcdefABCDEF0123456789abcd'].join('_');
const dirs: string[] = [];

afterEach(() => {
  for (const dir of dirs.splice(0)) removeDir(dir);
});

/** Coffre jetable et jeton d'agent couvrant le seul « gh-github ». */
async function setup(): Promise<{ home: string; token: string }> {
  const home = mkdtempSync(join(tmpdir(), 'hush-exec-'));
  dirs.push(home);
  const path = join(home, 'vault.db');
  const db = openDb(path, { create: true });
  await initVault(db, path, PASSWORD);
  const ctx = await unlockVault(db, path, PASSWORD);
  addItem(ctx, { name: 'gh-github', type: 'api_token', value: SECRET, tags: [] });
  const { token } = createToken(ctx, {
    name: 'bot', tags: [], types: [], items: ['gh-github'], ttlSeconds: 600, uses: null,
  });
  db.close();
  return { home, token };
}

function hush(home: string, token: string, args: string[], env: Record<string, string> = {}) {
  const proc = Bun.spawnSync(['bun', 'run', 'src/main.ts', '--home', home, ...args], {
    cwd: ROOT,
    env: { ...process.env, HUSH_TOKEN: token, HUSH_PASSWORD: '', HUSH_SESSION: '', ...env },
    stdin: 'ignore',
    stdout: 'pipe',
    stderr: 'pipe',
  });
  return { code: proc.exitCode ?? -1, out: proc.stdout.toString(), err: proc.stderr.toString() };
}

describe('hush exec', () => {
  test('la commande reçoit le secret, Hush ne l’écrit pas, et le jeton d’agent reste au parent', async () => {
    const { home, token } = await setup();
    const script = 'printf "%s|%s|%s" "${#GH_GITHUB}" "${HUSH_TOKEN:-absent}" "$1"';
    const run = hush(home, token, ['exec', '--item', 'gh-github', '--', 'sh', '-c', script, 'sh', '--json']);

    expect(run.code).toBe(0);
    // Les options après « -- » vont à la commande, pas à Hush.
    expect(run.out).toBe(`${SECRET.length}|absent|--json`);
    expect(run.out + run.err).not.toContain(SECRET);
  });

  test('--stdin et --env, et le code de sortie du fils est rendu', async () => {
    const { home, token } = await setup();
    const piped = hush(home, token, ['exec', '--item', 'gh-github', '--stdin', '--', 'wc', '-c']);
    expect(piped.out.trim()).toBe(String(SECRET.length));

    const named = hush(home, token, ['exec', '--item', 'gh-github', '--env', 'GH_TOKEN', '--', 'sh', '-c', 'test -n "$GH_TOKEN" && exit 7']);
    expect(named.code).toBe(7);
  });

  test('refus : variable réservée, commande absente, secret hors périmètre', async () => {
    const { home, token } = await setup();
    expect(hush(home, token, ['exec', '--item', 'gh-github', '--env', 'PATH', '--', 'true']).code).toBe(1);
    expect(hush(home, token, ['exec', '--item', 'gh-github', '--', 'commande-qui-n-existe-pas']).code).toBe(127);

    const refused = hush(home, token, ['exec', '--item', 'autre', '--', 'echo', 'lancée']);
    expect(refused.code).toBe(2);
    expect(refused.out).not.toContain('lancée');
  });

  test.skipIf(WINDOWS)('le code reflète le signal qui a tué la commande', async () => {
    const { home, token } = await setup();
    const run = hush(home, token, ['exec', '--item', 'gh-github', '--', 'sh', '-c', 'kill -KILL $$']);
    expect(run.code).toBe(137);
  });

  test('un SIGTERM envoyé à « hush » seul arrête la commande', async () => {
    const { home, token } = await setup();
    const proc = Bun.spawn(
      ['bun', 'src/main.ts', '--home', home, 'exec', '--item', 'gh-github', '--', 'sh', '-c', 'echo prete; exec sleep 30'],
      { cwd: ROOT, env: { ...process.env, HUSH_TOKEN: token, HUSH_PASSWORD: '', HUSH_SESSION: '' }, stdin: 'ignore', stdout: 'pipe' },
    );
    const reader = proc.stdout.getReader();
    expect(new TextDecoder().decode((await reader.read()).value)).toContain('prete');

    proc.kill('SIGTERM');
    expect(await proc.exited).toBe(143);
  }, 20_000);

  // root lit tout : rien à vérifier sous ce compte.
  test.skipIf(process.platform !== 'linux' || process.getuid?.() === 0)('la commande ne lit pas l’environnement de hush, même en remontant ses parents', async () => {
    const { home, token } = await setup();
    const walk = [
      'pid=$$; found=CLEAN',
      'while [ "$pid" -gt 1 ]; do',
      '  if tr "\\0" "\\n" < /proc/$pid/environ 2>/dev/null | grep -q should-not-leak; then found=LEAK; fi',
      '  pid=$(sed -n "s/^PPid:[[:space:]]*//p" /proc/$pid/status)',
      'done',
      'echo $found',
    ].join('\n');
    const run = hush(home, token, ['exec', '--item', 'gh-github', '--', 'sh', '-c', walk], { HUSH_PASSWORD: 'should-not-leak' });
    expect(run.code).toBe(0);
    expect(run.out.trim()).toBe('CLEAN');
  });

  test.skipIf(process.platform !== 'linux')('la commande reste dans la session du terminal', async () => {
    const { home, token } = await setup();
    // Dans sa propre session, Ctrl+C et les questions posées au terminal ne l'atteindraient plus.
    const session = (stat: string): string => stat.slice(stat.lastIndexOf(')') + 2).split(' ')[3]!;
    const run = hush(home, token, ['exec', '--item', 'gh-github', '--', 'cat', '/proc/self/stat']);
    expect(session(run.out)).toBe(session(await Bun.file('/proc/self/stat').text()));
  });

  test('noms de variables et environnement du fils', () => {
    expect(defaultEnvName('gh-github')).toBe('GH_GITHUB');
    expect(defaultEnvName('2fa code')).toBe('_2FA_CODE');
    expect(() => checkEnvName('LD_PRELOAD')).toThrow();
    expect(() => checkEnvName('a-b')).toThrow();
    expect(childEnv({ HUSH_TOKEN: 't', HUSH_PASSWORD: 'p', COLDVAULT_SESSION: 's', KEEP: '1' })).toEqual({ KEEP: '1' });
  });
});

describe('hush check', () => {
  const reply = (status: number, headers: Record<string, string> = {}) => {
    const calls: Array<{ url: string; init: RequestInit }> = [];
    const request = (async (url: string, init: RequestInit) => {
      calls.push({ url, init });
      return new Response('{}', { status, headers });
    }) as unknown as typeof fetch;
    return { calls, request };
  };

  test('un jeton sans le droit d’écriture est détecté avant usage', async () => {
    const { calls, request } = reply(200, { 'x-oauth-scopes': 'public_repo, read:org' });
    const report = await checkGithubToken(SECRET, ['repo', 'read:org'], request);
    expect(report).toMatchObject({ valid: true, kind: 'classic', missing: ['repo'] });
    expect(calls[0]!.url).toBe('https://api.github.com/rate_limit');
    expect(calls[0]!.init.redirect).toBe('error');
  });

  test('refusé par GitHub, ou droits non exposés', async () => {
    expect(await checkGithubToken(SECRET, [], reply(401).request)).toMatchObject({ valid: false });
    const fine = await checkGithubToken(`github_pat_${'a'.repeat(40)}`, ['repo'], reply(200).request);
    expect(fine).toMatchObject({ valid: true, kind: 'fine-grained', scopes: null, missing: null });
  });

  test('une valeur qui n’est pas un jeton GitHub n’est jamais envoyée', async () => {
    const { calls, request } = reply(200);
    await expect(checkGithubToken('mon mot de passe', [], request)).rejects.toThrow();
    expect(calls).toHaveLength(0);
  });

  test('hiérarchie des droits', () => {
    expect(grants('repo', 'public_repo')).toBe(true);
    expect(grants('admin:org', 'read:org')).toBe(true);
    expect(grants('read:org', 'write:org')).toBe(false);
    expect(grants('public_repo', 'repo')).toBe(false);
  });
});
