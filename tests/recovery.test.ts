// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * La clé de secours sert enfin, et le mot de passe se change.
 */
import { afterEach, describe, expect, test } from 'bun:test';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { getMetaText, openDb } from '../src/db.ts';
import { removeDir } from './support/rm.ts';

const ROOT = join(import.meta.dir, '..');
const OLD = 'ancien mot de passe solide';
const NEW = 'nouveau mot de passe solide';
const dirs: string[] = [];

afterEach(() => {
  for (const dir of dirs.splice(0)) removeDir(dir);
});

function run(args: string[], env: Record<string, string> = {}, stdin = '') {
  const proc = Bun.spawnSync(['bun', 'run', 'src/main.ts', ...args], {
    cwd: ROOT,
    env: { ...process.env, HUSH_SESSION: '', HUSH_NEW_PASSWORD: '', ...env },
    stdin: Buffer.from(stdin),
    stdout: 'pipe',
    stderr: 'pipe',
  });
  return { code: proc.exitCode ?? -1, out: proc.stdout.toString(), err: proc.stderr.toString() };
}

/** Coffre avec un secret ; renvoie le dossier et les 24 mots de secours. */
function vault(): { home: string; words: string } {
  const home = mkdtempSync(join(tmpdir(), 'coldvault-recovery-'));
  dirs.push(home);
  const init = run(['init', '--json', '--home', home], { HUSH_PASSWORD: OLD });
  expect(init.code).toBe(0);
  expect(run(['add', 'github', '--value', 's3cr3t', '--home', home], { HUSH_PASSWORD: OLD }).code).toBe(0);
  return { home, words: (JSON.parse(init.out).recovery_words as string[]).join(' ') };
}

const get = (home: string, password: string) =>
  run(['get', 'github', '--home', home], { HUSH_PASSWORD: password });

describe('passwd', () => {
  test('change le mot de passe ; l’ancien ne marche plus, les secrets restent', () => {
    const { home } = vault();
    const res = run(['passwd', '--json', '--home', home], { HUSH_PASSWORD: OLD, HUSH_NEW_PASSWORD: NEW });
    expect(res.code).toBe(0);

    expect(get(home, OLD).code).toBe(2);
    expect(get(home, NEW).out.trim()).toBe('s3cr3t');
  });

  test('exige le mot de passe actuel', () => {
    const { home } = vault();
    const res = run(['passwd', '--home', home], { HUSH_PASSWORD: 'faux', HUSH_NEW_PASSWORD: NEW });
    expect(res.code).toBe(2);
    expect(get(home, OLD).out.trim()).toBe('s3cr3t');
  });

  test('renouvelle le sel Argon2id', () => {
    const { home } = vault();
    const salt = () => {
      const db = openDb(join(home, 'vault.db'));
      try {
        return Buffer.from(getMetaText(db, 'kdf.salt') ?? '').toString('hex');
      } finally {
        db.close();
      }
    };
    const before = salt();
    run(['passwd', '--home', home], { HUSH_PASSWORD: OLD, HUSH_NEW_PASSWORD: NEW });
    expect(salt()).not.toBe(before);
  });

  test('hors terminal, le nouveau mot de passe doit venir de l’environnement', () => {
    const { home } = vault();
    const res = run(['passwd', '--home', home], { HUSH_PASSWORD: OLD });
    expect(res.code).toBe(1);
    expect(res.err).toContain('HUSH_NEW_PASSWORD');
  });
});

describe('recover', () => {
  test('la clé de secours pose un nouveau mot de passe', () => {
    const { home, words } = vault();
    const res = run(['recover', '--home', home], { HUSH_NEW_PASSWORD: NEW }, `${words}\n`);
    expect(res.code).toBe(0);

    expect(get(home, OLD).code).toBe(2);
    expect(get(home, NEW).out.trim()).toBe('s3cr3t');
  });

  test('une phrase fausse ou incomplète est refusée sans rien changer', () => {
    const { home, words } = vault();
    const list = words.split(' ');

    const short = run(['recover', '--home', home], { HUSH_NEW_PASSWORD: NEW }, list.slice(0, 12).join(' '));
    expect(short.code).toBe(2);
    expect(short.err).toContain('24 mots');

    const swapped = [...list];
    [swapped[0], swapped[1]] = [swapped[1], swapped[0]];
    const bad = run(['recover', '--home', home], { HUSH_NEW_PASSWORD: NEW }, swapped.join(' '));
    expect(bad.code).toBe(2);

    expect(get(home, OLD).out.trim()).toBe('s3cr3t');
  });

  test('--new-recovery-key remplace aussi la clé de secours', () => {
    const { home, words } = vault();
    const res = run(['recover', '--new-recovery-key', '--json', '--home', home], { HUSH_NEW_PASSWORD: NEW }, words);
    expect(res.code).toBe(0);
    const fresh = (JSON.parse(res.out).recovery_words as string[]).join(' ');
    expect(fresh).not.toBe(words);

    const old = run(['recover', '--home', home], { HUSH_NEW_PASSWORD: 'encore autre chose' }, words);
    expect(old.code).toBe(2);
    expect(run(['recover', '--home', home], { HUSH_NEW_PASSWORD: 'encore autre chose' }, fresh).code).toBe(0);
  });
});

describe('recovery-key', () => {
  test('nouvelle clé : l’ancienne est invalide, la nouvelle fonctionne', () => {
    const { home, words } = vault();
    const res = run(['recovery-key', '--yes', '--json', '--home', home], { HUSH_PASSWORD: OLD });
    expect(res.code).toBe(0);
    const fresh = (JSON.parse(res.out).recovery_words as string[]).join(' ');

    expect(run(['recover', '--home', home], { HUSH_NEW_PASSWORD: NEW }, words).code).toBe(2);
    expect(run(['recover', '--home', home], { HUSH_NEW_PASSWORD: NEW }, fresh).code).toBe(0);
    expect(get(home, NEW).out.trim()).toBe('s3cr3t');
  });

  test('sans terminal, demande --yes', () => {
    const { home } = vault();
    const res = run(['recovery-key', '--home', home], { HUSH_PASSWORD: OLD });
    expect(res.code).toBe(1);
    expect(res.err).toContain('--yes');
  });
});
