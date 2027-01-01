// SPDX-License-Identifier: AGPL-3.0-or-later
/** Nouveautés après une mise à jour, et réglages à deux positions des TUI. */
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { existsSync, mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { FrameBufferRenderable } from '@opentui/core';
import { createTestRenderer } from '@opentui/core/testing';
import { DEFAULT_PREFERENCES, loadConfig, savePreferences } from '../src/config.ts';
import { getLocale, setLocale } from '../src/i18n.ts';
import { browserCommand, compareVersions, latestNews, markVersionSeen, newsUrl, NOTES, pendingNews } from '../src/news.ts';
import { handleKey, initialState, open, SETTINGS, type State } from '../src/tui-next/model.ts';
import { Painter } from '../src/tui-next/painter.ts';
import { paint } from '../src/tui-next/screens.ts';
import { TuiApp } from '../src/tui/app.ts';
import { renderLayout } from '../src/tui/screens.ts';
import { SETTINGS_ITEMS, type SettingsItem, type ViewState } from '../src/tui/state.ts';
import { VERSION } from '../src/version.ts';
import { removeDir } from './support/rm.ts';

const dirs: string[] = [];
const tempHome = (): string => {
  const dir = mkdtempSync(join(tmpdir(), 'hush-news-'));
  dirs.push(dir);
  return dir;
};

const realWrite = process.stdout.write;
let written = '';
beforeEach(() => {
  written = '';
  process.stdout.write = ((text: string) => {
    written += text;
    return true;
  }) as typeof process.stdout.write;
});
afterEach(() => {
  process.stdout.write = realWrite;
  setLocale('fr');
  for (const dir of dirs.splice(0)) removeDir(dir);
});

describe('nouveautés', () => {
  test('la version publiée a son entrée, et la liste va de la plus récente à la plus ancienne', () => {
    expect(latestNews()?.version).toBe(VERSION);
    for (let i = 1; i < NOTES.length; i += 1) expect(compareVersions(NOTES[i - 1]!.version, NOTES[i]!.version)).toBeGreaterThan(0);
  });

  test('montrées une fois après une mise à jour, puis plus', () => {
    const home = tempHome();
    expect(pendingNews(home, '0.2.6')?.version).toBe('0.2.6');
    markVersionSeen(home, '0.2.6');
    expect(pendingNews(home, '0.2.6')).toBeNull();
    expect(pendingNews(home, '0.3.0')?.version).toBe('0.3.0');
  });

  test('un saut de version montre la dernière entrée ; une version sans entrée ou plus ancienne, rien', () => {
    const home = tempHome();
    savePreferences(home, { lastVersion: '0.2.6' });
    expect(pendingNews(home, '0.3.5')?.version).toBe('0.3.4');
    markVersionSeen(home, '0.3.5');
    expect(pendingNews(home, '0.3.6')).toBeNull();
    expect(pendingNews(home, '0.2.6')).toBeNull();
  });

  test('coupées dans les réglages, elles ne s’ouvrent plus', () => {
    const home = tempHome();
    savePreferences(home, { whatsNew: false });
    expect(pendingNews(home)).toBeNull();
  });

  test('les adresses suivent la langue, et rien ne s’ouvre par SSH ou sans écran', () => {
    expect(newsUrl('site', '0.2.6')).toBe('https://hush.teroryx.fyi/fr/docs/changelog#v0-2-6');
    setLocale('en');
    expect(newsUrl('site', '0.2.6')).toBe('https://hush.teroryx.fyi/docs/changelog#v0-2-6');
    expect(newsUrl('github', '0.2.6')).toBe('https://github.com/wave3k/hush/releases/tag/v0.2.6');

    const which = (name: string) => `/bin/${name}`;
    expect(browserCommand('u', { DISPLAY: ':0' }, 'linux', which)).toEqual(['/bin/xdg-open', 'u']);
    expect(browserCommand('u', { DISPLAY: ':0', SSH_TTY: '/dev/pts/1' }, 'linux', which)).toBeNull();
    expect(browserCommand('u', {}, 'linux', which)).toBeNull();
    expect(browserCommand('u', { DISPLAY: ':0' }, 'linux', () => null)).toBeNull();
    expect(browserCommand('u', {}, 'darwin', which)).toEqual(['/usr/bin/open', 'u']);
    expect(browserCommand('u', {}, 'win32', which)?.slice(1)).toEqual(['url.dll,FileProtocolHandler', 'u']);
  });
});

test('les réglages : seul ce qui sort du défaut est écrit, et un réglage n’efface pas les autres', () => {
  const home = tempHome();
  savePreferences(home, { clipboardClearSeconds: 15 });
  expect(readFileSync(join(home, 'config.toml'), 'utf8')).not.toContain('mouse');
  savePreferences(home, { mouse: false, requestPopup: false });
  savePreferences(home, { lang: 'en' });
  expect(loadConfig(home).preferences).toEqual({
    ...DEFAULT_PREFERENCES,
    clipboardClearSeconds: 15,
    mouse: false,
    requestPopup: false,
    lang: 'en',
  });
});

interface Internals {
  state: ViewState;
  zones: ReturnType<typeof renderLayout>['zones'];
  handleKey(key: string): void;
  handleMouse(mouse: object): void;
  offerNews(): void;
  openSettings(): void;
  followNews(modal: unknown, link: string): void;
  refreshStatus(): Promise<void>;
  showNextRequest(force?: boolean): Promise<void>;
}

describe('TUI classique', () => {
  const app = (home = tempHome()): Internals => new TuiApp(home) as unknown as Internals;
  const plain = (state: ViewState, cols = 110, rows = 32) => renderLayout(state, cols, rows).text.replace(/\x1b\[[0-9;?]*[A-Za-z]/g, '');

  test('s’ouvre une fois sur un coffre ouvert, avec deux boutons', () => {
    const home = tempHome();
    const inner = app(home);
    inner.offerNews();
    expect(inner.state.modal).toBeNull();
    inner.state.unlocked = true;
    inner.offerNews();
    expect(inner.state.modal?.kind).toBe('news');

    const opened: string[] = [];
    inner.followNews = (_, link) => void opened.push(link);
    inner.handleKey('s');
    inner.handleKey('g');
    const layout = renderLayout(inner.state, 100, 30);
    inner.zones = layout.zones;
    const zone = layout.zones.find((entry) => entry.hit.key === 'news:github')!;
    inner.handleMouse({ button: 0, x: zone.x + 1, y: zone.y, motion: false, modified: false, release: false });
    expect(opened).toEqual(['site', 'github', 'github']);

    inner.handleKey('esc');
    expect(inner.state.modal).toBeNull();
    inner.offerNews();
    expect(inner.state.modal).toBeNull();
  });

  test('tient au format minimal, et donne l’adresse entière si le navigateur ne s’ouvre pas', () => {
    const { state } = app();
    state.unlocked = true;
    for (const locale of ['fr', 'en'] as const) {
      setLocale(locale);
      for (const note of NOTES) {
        const news = { version: note.version, lines: note.lines.map((line) => line()) };
        state.modal = { kind: 'news', news, failed: null };
        expect(plain(state, 56, 15)).toContain('GitHub');
        state.modal = { kind: 'news', news, failed: 'github' };
        expect(plain(state, 56, 15).replace(/[\s│]/g, '')).toContain(newsUrl('github', note.version));
      }
    }
  });

  test('chaque interrupteur s’enregistre et s’affiche', () => {
    const home = tempHome();
    const inner = app(home);
    inner.openSettings();
    const toggle = (item: SettingsItem, key = 'enter') => {
      inner.state.settingsSel = SETTINGS_ITEMS.indexOf(item);
      inner.handleKey(key);
    };
    toggle('mouse');
    expect(written).toContain('\x1b[?1000l');
    toggle('request-popup', 'right');
    toggle('approval-window', 'left');
    toggle('whats-new');
    toggle('clipboard');
    expect(loadConfig(home).preferences).toMatchObject({
      mouse: false,
      requestPopup: false,
      approvalWindow: true,
      whatsNew: false,
      clipboardClearSeconds: 60,
    });
    const text = plain(inner.state);
    expect(text).toMatch(/Souris\s+désactivé/);
    expect(text).toMatch(/Fenêtre d’approbation\s+activé/);
    toggle('mouse');
    expect(loadConfig(home).preferences.mouse).toBe(true);

    toggle('news');
    expect(inner.state.modal?.kind).toBe('news');
  });

  test('ouverture automatique coupée : la demande est annoncée, pas ouverte', async () => {
    const home = tempHome();
    savePreferences(home, { requestPopup: false });
    const inner = app(home);
    const status = { unlocked: true, pending_requests: 2, auto_lock_seconds: 0 };
    Object.assign((inner as unknown as { client: object }).client, { status: async () => status });
    let shown = 0;
    inner.showNextRequest = async () => void (shown += 1);
    await inner.refreshStatus();
    expect(shown).toBe(0);
    expect(plain(inner.state)).toContain('● 2 en attente · v');
    inner.handleKey('v');
    expect(shown).toBe(1);
  });
});

describe('TUI next', () => {
  const unlocked = (): State => Object.assign(initialState(), { locked: false });
  const key = (name: string) => ({ name, sequence: name });

  async function render(state: State, cols: number, rows: number): Promise<{ text: string; zones: ReturnType<typeof paint> }> {
    const setup = await createTestRenderer({ width: cols, height: rows });
    try {
      const frame = new FrameBufferRenderable(setup.renderer, { id: 'test', width: cols, height: rows });
      setup.renderer.root.add(frame);
      const zones = paint(new Painter(frame.frameBuffer), state, Date.now() + 60_000);
      await setup.renderOnce();
      return { text: setup.captureCharFrame(), zones };
    } finally {
      await setup.dispose();
    }
  }

  test('la fenêtre a deux boutons cliquables, et rien d’autre ne l’est', async () => {
    const state = unlocked();
    open(state, { kind: 'news', news: latestNews()!, failed: null });
    for (const [cols, rows] of [[100, 30], [56, 15]] as const) {
      const { text, zones } = await render(state, cols, rows);
      expect(text).toContain('GitHub');
      expect(zones.map((zone) => zone.kind)).toEqual(['site', 'github']);
    }
    expect(handleKey(state, key('g'), { cols: 80, rows: 24 })).toEqual({ kind: 'news', link: 'github' });
    handleKey(state, key('return'), { cols: 80, rows: 24 });
    expect(state.modal).toBeNull();
  });

  test('au format minimal, les réglages défilent jusqu’au dernier', async () => {
    const state = unlocked();
    state.page = 'settings';
    for (let index = 0; index < SETTINGS.length; index += 1) {
      state.rows.settings = index;
      const { text, zones } = await render(state, 56, 15);
      expect(zones.some((zone) => zone.kind === 'row' && zone.index === index)).toBe(true);
      expect(text).toContain('▎');
    }
    state.rows.settings = SETTINGS.indexOf('mouse');
    expect(handleKey(state, key('right'), { cols: 80, rows: 24 })).toEqual({ kind: 'setting', id: 'mouse' });
    expect(state.settings.mouse).toBe(false);
  });
});

test('un coffre créé par « hush init » ne s’ouvre pas sur des nouveautés', () => {
  const home = tempHome();
  const run = Bun.spawnSync([process.execPath, join(import.meta.dir, '../src/main.ts'), 'init', '--provisional', '--json'], {
    env: { ...process.env, HUSH_HOME: home },
  });
  expect(run.exitCode).toBe(0);
  expect(existsSync(join(home, 'config.toml'))).toBe(true);
  expect(loadConfig(home).preferences.lastVersion).toBe(VERSION);
  expect(pendingNews(home)).toBeNull();
  expect(getLocale()).toBe('fr');
});
