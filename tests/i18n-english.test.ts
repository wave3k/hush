// SPDX-License-Identifier: AGPL-3.0-or-later
// « HUSH_LANG=en » ne doit plus laisser passer de français : les messages de la
// CLI et les écrans de la TUI sont relus à la recherche d'accents.
import { afterAll, describe, expect, test } from 'bun:test';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { getLocale, setLocale } from '../src/i18n.ts';
import { doctorLines, type DoctorReport } from '../src/doctor.ts';
import { decodeMnemonic } from '../src/mnemonic.ts';
import { renderView } from '../src/tui/screens.ts';
import { initialViewState, settingsLabel, tokenFields, type Modal } from '../src/tui/state.ts';
import { removeDir } from './support/rm.ts';

const ROOT = join(import.meta.dir, '..');
const home = mkdtempSync(join(tmpdir(), 'hush-english-'));
afterAll(() => removeDir(home));

/** Lettres que l'anglais de Hush n'emploie pas. « Français » est le nom d'une langue. */
const french = (text: string): string[] =>
  text.split('\n').filter((line) => /[éèêàùçîïôœ«»]/i.test(line.replaceAll('Français', '')));

/** Une commande avec sa propre config, HUSH_LANG au choix (vide = absent). */
function withConfig(config: string, args: string[], options: { lang?: string; stdin?: string; viaEnv?: boolean } = {}): string {
  const dir = mkdtempSync(join(tmpdir(), 'hush-lang-'));
  const empty = mkdtempSync(join(tmpdir(), 'hush-lang-'));
  try {
    writeFileSync(join(dir, 'config.toml'), config);
    const proc = Bun.spawnSync(['bun', 'run', 'src/main.ts', ...args, ...(options.viaEnv ? [] : ['--home', dir])], {
      cwd: ROOT,
      env: { ...process.env, HUSH_HOME: options.viaEnv ? dir : empty, HUSH_LANG: options.lang ?? '', HUSH_PASSWORD: '', HUSH_SESSION: '', HUSH_TOKEN: '' },
      stdin: options.stdin === undefined ? 'ignore' : Buffer.from(options.stdin),
      stdout: 'pipe',
      stderr: 'pipe',
    });
    return proc.stdout.toString() + proc.stderr.toString();
  } finally {
    removeDir(dir);
    removeDir(empty);
  }
}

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
    for (const name of ['HUSH_LANG=en', 'HUSH_NEW_PASSWORD', 'HUSH_BACKUP_KEEP', 'HUSH_MOTION', 'hush daemon', '--keep-days', '--require', '--reason']) {
      expect(output).toContain(name);
    }
    expect(french(output)).toEqual([]);
  }, 60_000);

  test('la langue enregistrée vaut pour les commandes, HUSH_LANG l’emporte', () => {
    const saved = 'default = "local"\n[preferences]\nlang = "en"\n';
    expect(withConfig(saved, ['status'])).toContain('no session');
    expect(withConfig(saved, ['status'], { viaEnv: true })).toContain('no session');
    expect(withConfig(saved, ['status'], { lang: 'fr' })).toContain('aucune session');
    // Une langue inconnue ne masque pas celle de la config.
    expect(withConfig(saved, ['status'], { lang: 'de' })).toContain('no session');
    expect(withConfig('', ['status'])).toContain('aucune session');
    // Même quand la ligne de commande est refusée avant d'être lue en entier.
    expect(withConfig(saved, ['add', 'x', '--value', '--tag', 'dev'])).toContain('--value expects');
    // Une config illisible n'arrête pas une commande qui n'en a pas besoin.
    expect(withConfig('broken = = 1', ['version'])).toMatch(/^\d+\.\d+\.\d+/);
  }, 60_000);

  test('erreurs et confirmations qui restaient en français', () => {
    const lang = 'en';
    const outputs = [
      withConfig('', ['use', 'local'], { lang }),
      withConfig('broken = = 1', ['use', 'local'], { lang }),
    ];
    expect(outputs[0]).toContain('current context: local');
    expect(outputs[1]).toContain('unreadable config');
    expect(french(outputs.join('\n'))).toEqual([]);
  }, 60_000);

  test('libellés traduits par une variable, et fenêtres de la TUI', () => {
    const previous = getLocale();
    setLocale('en');
    try {
      expect(settingsLabel('rotate-autolock')).toBe('Apply now');
      expect(tokenFields()).toContain('Sensitive');
      expect(() => decodeMnemonic(['zzzz', ...Array<string>(23).fill('abandon')])).toThrow('BIP-39 list');
      expect(() => decodeMnemonic(Array<string>(24).fill('abandon'))).toThrow('checksum');
      const doctor = doctorLines({
        schema: 7, wrap_version: 2, kdf: { memoryKiB: 65536, iterations: 3, parallelism: 1 }, integrity: 'ok', items: 0,
        unreadable_items: [], unreadable_versions: [], audit: { state: 'ok', total: 0, unanchored: 0, problems: [] }, unlock_limiter: 'none',
        permissions: { status: 'warn', entries: [{ path: 'vault.db', status: 'warn', mode: '644', expected: '600', note: 'lien symbolique' }] },
      } as unknown as DoctorReport).map((line) => line.text).join('\n');
      expect(doctor).toContain('attempts none');
      expect(doctor).toContain('permissions warn');
      expect(doctor).toContain('symbolic link');
      expect(doctor).not.toMatch(/tentatives|droits/);
      const text = (modal: Modal): string =>
        renderView({ ...initialViewState(), screen: 'main', unlocked: true, modal }, 100, 30).replace(/\x1b\[[0-9;?]*[A-Za-z]/g, '\n');
      const passwd = text({ kind: 'passwd', current: '', next: '', confirm: '', focus: 0, error: '' } as unknown as Modal);
      expect(passwd).toContain('Current');
      expect(passwd).not.toContain('Actuel');
      const history = text({ kind: 'history', name: 'github', versions: [], sel: 0 } as unknown as Modal);
      expect(history).toContain('CHANGES');
      expect(history).toContain('history');
      expect(french(passwd + history)).toEqual([]);
    } finally {
      setLocale(previous);
    }
  });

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
