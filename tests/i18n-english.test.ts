// SPDX-License-Identifier: AGPL-3.0-or-later
// « HUSH_LANG=en » ne doit plus laisser passer de français : les messages de la
// CLI et les écrans de la TUI sont relus à la recherche d'accents.
import { afterAll, describe, expect, test } from 'bun:test';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { getLocale, setLocale } from '../src/i18n.ts';
import { renderView } from '../src/tui/screens.ts';
import { initialViewState } from '../src/tui/state.ts';
import { removeDir } from './support/rm.ts';

const ROOT = join(import.meta.dir, '..');
const home = mkdtempSync(join(tmpdir(), 'hush-english-'));
afterAll(() => removeDir(home));

/** Lettres que l'anglais de Hush n'emploie pas. « Français » est le nom d'une langue. */
const french = (text: string): string[] =>
  text.split('\n').filter((line) => /[éèêàùçîïôœ«»]/i.test(line.replaceAll('Français', '')));

function hush(...args: string[]): string {
  const proc = Bun.spawnSync(['bun', 'run', 'src/main.ts', ...args, '--home', home], {
    cwd: ROOT,
    env: { ...process.env, HUSH_LANG: 'en', HUSH_PASSWORD: 'demo-only-password', HUSH_SESSION: '', HUSH_TOKEN: '' },
    stdin: 'ignore',
    stdout: 'pipe',
    stderr: 'pipe',
  });
  return proc.stdout.toString() + proc.stderr.toString();
}

describe('anglais', () => {
  test('aide et messages courants de la CLI', () => {
    const output = [
      hush('help'),
      hush('get', 'x'),
      hush('init').split('Recovery key')[0]!,
      hush('add', 'github', '--value', 'demo', '--tag', 'dev'),
      hush('get', 'absent'),
      hush('frob'),
      hush('history', 'github'),
      hush('token', 'create', '--for', 'bot', '--tag', 'dev'),
      hush('token', 'list'),
      hush('doctor'),
      hush('audit'),
      hush('clients'),
    ].join('\n');
    expect(output).toContain('Vault created');
    expect(french(output)).toEqual([]);
  }, 60_000);

  test('le JSON garde les mêmes valeurs, l’affichage les traduit', () => {
    hush('edit', 'github', '--value', 'demo-2');
    const json = JSON.parse(hush('history', 'github', '--json')) as { versions?: Array<{ changes: string[] }> } | Array<{ changes: string[] }>;
    const versions = Array.isArray(json) ? json : json.versions!;
    expect(versions.flatMap((version) => version.changes).sort()).toEqual(['création', 'valeur']);
    const shown = hush('history', 'github');
    expect(shown).toContain('value');
    expect(french(shown)).toEqual([]);
  }, 60_000);

  test('premier lancement : toutes les étapes, y compris la bienvenue', () => {
    const previous = getLocale();
    setLocale('en');
    try {
      for (const step of ['welcome', 'intro', 'safety', 'create', 'prefs', 'agent'] as const) {
        const state = initialViewState();
        state.screen = 'onboarding';
        state.setup.step = step;
        const text = renderView(state, 100, 30).replace(/\x1b\[[0-9;?]*[A-Za-z]/g, '\n');
        expect(french(text)).toEqual([]);
      }
      expect(initialViewState().setup.lang).toBe('en');
    } finally {
      setLocale(previous);
    }
  });

  test('écrans de la TUI', () => {
    const previous = getLocale();
    setLocale('en');
    try {
      const screens = ['onboarding', 'main', 'tokens', 'contexts', 'clients', 'audit', 'help', 'settings'] as const;
      for (const screen of screens) {
        const state = { ...initialViewState(), screen, unlocked: true, context: 'local' };
        const text = renderView(state, 120, 36).replace(/\x1b\[[0-9;?]*[A-Za-z]/g, '\n');
        expect(french(text)).toEqual([]);
      }
    } finally {
      setLocale(previous);
    }
  });
});
