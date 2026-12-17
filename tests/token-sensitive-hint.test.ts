// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * Un jeton par tag ne couvre pas les secrets sensibles (mot de passe, clé…).
 * L'agent doit le comprendre, au lieu de voir une liste qui semble complète.
 */
import { afterEach, describe, expect, setDefaultTimeout, test } from 'bun:test';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { removeDir } from './support/rm.ts';

const ROOT = join(import.meta.dir, '..');
const PASSWORD = 'correct horse battery staple';
// Chaque test lance plusieurs processus (init, add, token, list) : 5 s ne suffisent pas sous charge.
setDefaultTimeout(60_000);

const dirs: string[] = [];

afterEach(() => {
  for (const dir of dirs.splice(0)) removeDir(dir);
});

function run(args: string[], env: Record<string, string> = {}) {
  const proc = Bun.spawnSync(['bun', 'run', 'src/main.ts', ...args], {
    cwd: ROOT,
    env: { ...process.env, HUSH_PASSWORD: PASSWORD, HUSH_LANG: 'fr', ...env },
    stdout: 'pipe',
    stderr: 'pipe',
  });
  return { code: proc.exitCode ?? -1, out: proc.stdout.toString(), err: proc.stderr.toString() };
}

function vault(): string {
  const home = mkdtempSync(join(tmpdir(), 'hush-hint-'));
  dirs.push(home);
  run(['init', '--json', '--home', home]);
  run(['add', 'monpass', '--type', 'password', '--value', 'fausse-valeur', '--tag', 'dev', '--home', home]);
  run(['add', 'mynote', '--type', 'note', '--value', 'x', '--tag', 'dev', '--home', home]);
  return home;
}

const tokenFor = (home: string, extra: string[]): string => {
  const created = run(['token', 'create', '--for', 'agent', '--tag', 'dev', '--ttl', '1h', '--json', '--home', home, ...extra]);
  return (JSON.parse(created.out) as { token: string }).token;
};

describe('jeton par tag et secrets sensibles', () => {
  test('hush list : la liste dit que les secrets sensibles ne sont pas couverts', () => {
    const home = vault();
    const token = tokenFor(home, []);

    const res = run(['list', '--home', home], { HUSH_TOKEN: token });
    expect(res.code).toBe(0);
    expect(res.out).toContain('mynote');
    expect(res.out).not.toContain('monpass');
    expect(res.out).toContain('--allow-sensitive');
  });

  test('hush list --json reste une sortie de données, sans phrase', () => {
    const home = vault();
    const token = tokenFor(home, []);

    const res = run(['list', '--json', '--home', home], { HUSH_TOKEN: token });
    expect(res.out).not.toContain('--allow-sensitive');
    expect(res.out.trim().split('\n').every((line) => line.startsWith('{'))).toBe(true);
  });

  test('un refus explique quoi demander à l’humain', () => {
    const home = vault();
    const token = tokenFor(home, []);

    const res = run(['get', 'monpass', '--home', home], { HUSH_TOKEN: token });
    expect(res.code).not.toBe(0);
    expect(res.err).toContain('--allow-sensitive');
    expect(res.err).toContain('--item');
  });

  test('avec --allow-sensitive : l’item est couvert, aucune indication superflue', () => {
    const home = vault();
    const token = tokenFor(home, ['--allow-sensitive']);

    const list = run(['list', '--home', home], { HUSH_TOKEN: token });
    expect(list.out).toContain('monpass');
    expect(list.out).not.toContain('--allow-sensitive');
    expect(run(['get', 'monpass', '--json', '--home', home], { HUSH_TOKEN: token }).code).toBe(0);
  });

  test('plusieurs tags sur un jeton : --tag est répétable', () => {
    const home = vault();
    run(['add', 'prodnote', '--type', 'note', '--value', 'p', '--tag', 'prod', '--home', home]);
    run(['add', 'autre', '--type', 'note', '--value', 'a', '--tag', 'staging', '--home', home]);

    const created = run(['token', 'create', '--for', 'multi', '--tag', 'dev', '--tag', 'prod', '--ttl', '1h', '--json', '--home', home]);
    const token = (JSON.parse(created.out) as { token: string }).token;
    const list = run(['list', '--home', home], { HUSH_TOKEN: token });
    expect(list.out).toContain('mynote');
    expect(list.out).toContain('prodnote');
    expect(list.out).not.toContain('autre');
  });
});
