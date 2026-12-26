// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * Une ligne de commande mal écrite ne doit rien accorder ni rien enregistrer
 * d'autre que ce qui est demandé : option inconnue ou contradictoire, type
 * inconnu, fin de ligne CRLF sur l'entrée.
 */
import { afterEach, describe, expect, test } from 'bun:test';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { checkArguments } from '../src/cliOptions.ts';
import { removeDir } from './support/rm.ts';

const ROOT = join(import.meta.dir, '..');
const PASSWORD = 'correct horse battery staple';
const homes: string[] = [];

afterEach(() => {
  for (const home of homes.splice(0)) removeDir(home);
});

async function cli(home: string, args: string[], input = '', env: Record<string, string> = {}) {
  const proc = Bun.spawn(['bun', 'run', 'src/main.ts', ...args, '--home', home], {
    cwd: ROOT,
    env: { ...process.env, HUSH_PASSWORD: PASSWORD, HUSH_SESSION: '', HUSH_TOKEN: '', HUSH_LANG: 'fr', ...env },
    stdin: new TextEncoder().encode(input),
    stdout: 'pipe',
    stderr: 'pipe',
  });
  const [out, err] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text()]);
  return { code: await proc.exited, out, err };
}

async function vault(): Promise<string> {
  const home = mkdtempSync(join(tmpdir(), 'hush-cli-'));
  homes.push(home);
  expect((await cli(home, ['init', '--json'])).code).toBe(0);
  expect((await cli(home, ['add', 'openai', '--value', 'sk-1', '--tag', 'dev'])).code).toBe(0);
  return home;
}

const tokens = async (home: string): Promise<string> => (await cli(home, ['token', 'list', '--json'])).out.trim();

describe('options', () => {
  test('propose le nom le plus proche et ne juge pas les commandes inconnues', () => {
    expect(() => checkArguments('token', ['create'], { tll: '5m' })).toThrow(/--ttl\s\?/);
    expect(() => checkArguments('list', [], { contexte: 'vps' })).toThrow(/--context\s\?/);
    expect(() => checkArguments(null, [], { contxt: 'vps' })).toThrow(/--context\s\?/);
    expect(() => checkArguments('nimporte', [], { quoi: true })).not.toThrow();
    expect(() => checkArguments('constructor', [], { quoi: true })).not.toThrow();
    expect(() => checkArguments('backup', ['auto'], { keep: '3' })).not.toThrow();
    expect(() => checkArguments('backup', [], { keep: '3' })).toThrow(/--keep/);
    expect(() => checkArguments('backup', ['verify', 'b.db'], { keep: '3' })).toThrow(/--keep/);
  });

  test('une faute de frappe ne crée pas un jeton plus large', async () => {
    const home = await vault();
    for (const args of [
      ['--use', '1'],
      ['--tll', '5m'],
      ['-ttl', '5m'],
      ['--ttl', '5m', '--ttl', '2h'],
      ['--allow-sensitive=true'],
      ['--type', ''],
      ['--type', 'licorne'],
    ]) {
      const result = await cli(home, ['token', 'create', '--for', 'bot', '--tag', 'dev', ...args]);
      expect({ args, code: result.code }).toEqual({ args, code: 1 });
    }
    expect(await tokens(home)).toBe('');
  });

  test('token list montre tout le périmètre', async () => {
    const home = await vault();
    await cli(home, ['token', 'create', '--for', 'a', '--tag', 'dev', '--type', 'password']);
    await cli(home, ['token', 'create', '--for', 'b', '--tag', 'dev']);
    const list = (await cli(home, ['token', 'list'])).out;
    expect(list).toContain('tag:dev · types:password');
    expect(list).toContain('hors secrets sensibles par tag');
  });

  test('des options contradictoires sont refusées sans rien écrire', async () => {
    const home = await vault();
    expect((await cli(home, ['edit', 'openai', '--tag', 'solo', '--clear-tags'])).code).toBe(1);
    expect((await cli(home, ['add', 'autre', '--value', 'a', '--value-stdin'], 'b\n')).code).toBe(1);
    const list = (await cli(home, ['list', '--json'])).out.trim().split('\n').map((line) => JSON.parse(line));
    expect(list).toHaveLength(1);
    expect(list[0].tags).toEqual(['dev']);
  });
});

describe('entrée CRLF', () => {
  test('le retour chariot ne fait partie ni du mot de passe ni de la valeur', async () => {
    const home = mkdtempSync(join(tmpdir(), 'hush-crlf-'));
    homes.push(home);
    const piped = { HUSH_PASSWORD: '' };
    expect((await cli(home, ['init', '--json'], `${PASSWORD}\r\n`, piped)).code).toBe(0);
    expect((await cli(home, ['list'])).code).toBe(0);
    expect((await cli(home, ['add', 'cle'], 'valeur\r\n')).code).toBe(0);
    expect((await cli(home, ['get', 'cle'])).out).toBe('valeur\n');
  });
});
