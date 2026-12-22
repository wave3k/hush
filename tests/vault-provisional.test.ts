// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * Installation par un agent : `hush init --provisional` crée un coffre protégé
 * par un mot de passe simple, que son propriétaire remplace à sa première
 * connexion. D'ici là, aucune écriture ; la clé de secours est renouvelée à ce moment.
 */
import { afterEach, describe, expect, setDefaultTimeout, test } from 'bun:test';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { removeDir } from './support/rm.ts';

const ROOT = join(import.meta.dir, '..');
setDefaultTimeout(60_000);

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) removeDir(dir);
});

function run(args: string[], env: Record<string, string> = {}) {
  const proc = Bun.spawnSync(['bun', 'run', 'src/main.ts', ...args], {
    cwd: ROOT,
    env: { ...process.env, HUSH_PASSWORD: '', HUSH_NEW_PASSWORD: '', HUSH_LANG: 'fr', ...env },
    stdout: 'pipe',
    stderr: 'pipe',
  });
  return { code: proc.exitCode ?? -1, out: proc.stdout.toString(), err: proc.stderr.toString() };
}

const newHome = (): string => {
  const home = mkdtempSync(join(tmpdir(), 'hush-prov-'));
  dirs.push(home);
  return home;
};

describe('coffre provisoire', () => {
  test('init --provisional avec un mot de passe simple : pas de clé de secours montrée', () => {
    const home = newHome();
    const res = run(['init', '--provisional', '--json', '--home', home], { HUSH_PASSWORD: 'simple' });
    expect(res.code).toBe(0);
    const json = JSON.parse(res.out) as Record<string, unknown>;
    expect(json.provisional).toBe(true);
    expect(json.recovery_words).toBeUndefined();
    expect(json.password).toBeUndefined();
  });

  test('sans HUSH_PASSWORD, trois mots sont tirés et rendus à l’agent', () => {
    const home = newHome();
    const res = run(['init', '--provisional', '--json', '--home', home]);
    expect(res.code).toBe(0);
    const json = JSON.parse(res.out) as { password: string };
    expect(json.password).toMatch(/^[a-z]+-[a-z]+-[a-z]+$/);
    expect(run(['list', '--home', home], { HUSH_PASSWORD: json.password }).code).toBe(0);
  });

  test('tant que le propriétaire n’a pas choisi, le coffre refuse d’écrire mais se lit', () => {
    const home = newHome();
    run(['init', '--provisional', '--home', home], { HUSH_PASSWORD: 'simple' });
    const add = run(['add', 'a', '--type', 'note', '--value', 'x', '--home', home], { HUSH_PASSWORD: 'simple' });
    expect(add.code).not.toBe(0);
    expect(add.err).toContain('coffre provisoire');
    expect(run(['list', '--home', home], { HUSH_PASSWORD: 'simple' }).code).toBe(0);
    expect(run(['status', '--home', home], { HUSH_PASSWORD: 'simple' }).out).not.toContain('Traceback');
  });

  test('hush passwd : nouvelle clé de secours (24 mots), puis le coffre accepte les écritures', () => {
    const home = newHome();
    run(['init', '--provisional', '--home', home], { HUSH_PASSWORD: 'simple' });

    const changed = run(['passwd', '--json', '--home', home], {
      HUSH_PASSWORD: 'simple',
      HUSH_NEW_PASSWORD: 'un vrai mot de passe de proprietaire',
    });
    expect(changed.code).toBe(0);
    const words = (JSON.parse(changed.out) as { recovery_words?: string[] }).recovery_words;
    expect(words).toHaveLength(24);

    const owner = { HUSH_PASSWORD: 'un vrai mot de passe de proprietaire' };
    expect(run(['add', 'a', '--type', 'note', '--value', 'x', '--home', home], owner).code).toBe(0);

    // Un second changement ne renouvelle plus la clé de secours.
    const again = run(['passwd', '--json', '--home', home], { ...owner, HUSH_NEW_PASSWORD: 'encore un autre mot de passe' });
    expect(again.code).toBe(0);
    expect((JSON.parse(again.out) as { recovery_words?: string[] }).recovery_words).toBeUndefined();
  });

  test('un coffre ordinaire n’est pas concerné', () => {
    const home = newHome();
    run(['init', '--home', home], { HUSH_PASSWORD: 'correct horse battery staple' });
    const add = run(['add', 'a', '--type', 'note', '--value', 'x', '--home', home], { HUSH_PASSWORD: 'correct horse battery staple' });
    expect(add.code).toBe(0);
  });
});

describe('aide et langue de hush init', () => {
  test('--help sur une commande affiche l’aide sans l’exécuter', () => {
    const home = newHome();
    const res = run(['init', '--help', '--home', home], { HUSH_PASSWORD: 'simple' });
    expect(res.code).toBe(0);
    expect(res.out).toContain('hush init');
    // Aucun coffre n'a été créé.
    expect(run(['status', '--json', '--home', home]).out).not.toContain('"initialized":true');
    // passwd ne demande pas de mot de passe : il rend l'aide.
    const passwd = run(['passwd', '--help', '--home', home]);
    expect(passwd.code).toBe(0);
    expect(passwd.out).toContain('hush passwd');
  });

  test('HUSH_LANG=en : « fingerprint », jamais « empreinte »', () => {
    for (const extra of [['--provisional'], []]) {
      const home = newHome();
      const res = run(['init', ...extra, '--home', home], { HUSH_PASSWORD: 'simple', HUSH_LANG: 'en' });
      expect(res.code).toBe(0);
      expect(res.out).toContain('fingerprint');
      expect(res.out).not.toContain('empreinte');
    }
  });
});
