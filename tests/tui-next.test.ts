// SPDX-License-Identifier: AGPL-3.0-or-later
/** Guichet (OpenTUI) : règles de la demande d'accès et chargement de la partie native. */
import { afterEach, describe, expect, test } from 'bun:test';
import { chmodSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { FrameBufferRenderable } from '@opentui/core';
import { createTestRenderer } from '@opentui/core/testing';
import type { AccessRequest } from '../src/requests.ts';
import { installLibrary, prepareOpenTui } from '../src/tui-next/native.ts';
import { nextRequest, openRequest, press, sheet } from '../src/tui-next/request.ts';
import { doctorForm, itemForm, itemOptions, passwordForm, read, tokenForm, tokenOptions } from '../src/tui-next/forms.ts';
import { CONFIRM_ARM_MS, forget, handleKey, initialState, open as openModal, paste, type State } from '../src/tui-next/model.ts';
import { Painter } from '../src/tui-next/painter.ts';
import { animating, paint } from '../src/tui-next/screens.ts';
import { proposalRows, type Proposal } from '../src/proposals.ts';
import { removeDir } from './support/rm.ts';

const FAKE_REQUEST: AccessRequest = {
  id: 'a1b2c3d4e5f60718',
  kind: 'item',
  target: 'deploy-key',
  reason: 'Déployer la version 2 sur le serveur de préproduction.',
  requester: 'claude-code',
  matches: 1,
  sensitive: ['deploy-key'],
  created_at: Date.now(),
  expires_at: Date.now() + 10 * 60 * 1000,
  status: 'pending',
  decided_at: null,
  digest: 'd',
  token: null,
};

const later = Date.now() + 5000;
const open = () => openRequest(FAKE_REQUEST);

describe('règles de la fiche', () => {
  test('rien avant 1,5 s, sauf « plus tard »', () => {
    const view = open();
    const screen = sheet(view, 80, 24);
    expect(press(view, 'o', screen, view.openedAt + 1000)).toBe('none');
    expect(press(view, 'x', screen, view.openedAt + 1000)).toBe('none');
    expect(press(view, 'escape', screen, view.openedAt + 10)).toBe('later');
    expect(press(view, 'o', screen, view.openedAt + 1600)).toBe('approve');
  });

  test('Entrée n’approuve jamais, y compris au pavé numérique', () => {
    const view = open();
    for (const key of ['return', 'enter', 'kpenter', 'space', 'y']) {
      expect(press(view, key, sheet(view, 80, 24), later)).toBe('redraw');
    }
  });

  test('la plus ancienne demande passe d’abord, sauf si elle a été repoussée', () => {
    // Ordre du coffre : la plus récente en tête.
    const pending = ['recente', 'milieu', 'ancienne'].map((id) => ({ ...FAKE_REQUEST, id }));
    expect(nextRequest(pending, new Set())?.id).toBe('ancienne');
    expect(nextRequest(pending, new Set(['ancienne']))?.id).toBe('milieu');
    expect(pending[0]!.id).toBe('recente');
  });

  test('un avertissement qui ne tient pas interdit d’accorder', () => {
    const view = openRequest({ ...FAKE_REQUEST, sensitive: Array.from({ length: 60 }, (_, i) => `secret-${i}`) });
    const screen = sheet(view, 56, 15);
    expect(screen.warningFits).toBe(false);
    expect(press(view, 'o', screen, later)).toBe('redraw');
    expect(view.error).toBeDefined();
  });

  test('le texte de l’agent ne passe aucune séquence au terminal', () => {
    const view = openRequest({ ...FAKE_REQUEST, requester: 'a\x1b]52;c;AAAA\x07b', reason: 'x\x1b[2Jy‮z' });
    const text = sheet(view, 80, 24).lines.flat().map((part) => part.text).join('');
    expect(text).not.toMatch(/[\x00-\x1f‮]/);
  });
});

/** Peint un état dans un terminal de test et rend le texte à l'écran. */
async function render(state: State, cols = 80, rows = 24, now = Date.now() + 60_000): Promise<string> {
  const setup = await createTestRenderer({ width: cols, height: rows });
  try {
    const frame = new FrameBufferRenderable(setup.renderer, { id: 'test', width: cols, height: rows });
    setup.renderer.root.add(frame);
    paint(new Painter(frame.frameBuffer), state, now);
    await setup.renderOnce();
    return setup.captureCharFrame();
  } finally {
    await setup.dispose();
  }
}

const item = (name: string, tags: string[] = ['dev']) => ({ id: name, name, type: 'api_token', tags, updated_at: Date.now(), deleted_at: null });
const unlocked = (): State => ({ ...initialState(), locked: false, items: [item('github'), item('openai', ['ai']), item('aws', ['prod'])] });
const full = (value: string) => ({ ...item('github'), username: 'demo', url: null, value, notes: null, created_at: Date.now() });
const size = { cols: 80, rows: 24 };
const press_ = (state: State, name: string, sequence = name.length === 1 ? name : '', ctrl = false) => handleKey(state, { name, sequence, ctrl }, size);

describe('rendu OpenTUI', () => {
  for (const [cols, rows] of [
    [80, 24],
    [56, 15],
  ] as const) {
    test(`la demande tient en ${cols} × ${rows}, avec avertissement, choix, touches et tampon`, async () => {
      const state = unlocked();
      const view = open();
      view.request = { ...FAKE_REQUEST, reason: 'une raison très longue '.repeat(12) };
      state.request = { view, decision: null, decidedAt: null };
      expect(sheet(view, cols, rows).warningFits).toBe(true);
      const frame = await render(state, cols, rows);
      for (const part of ['GUICHET', 'claude-code', 'deploy-key', '⚠', '10 min', 'accorder', 'esc', '└']) {
        expect(frame).toContain(part);
      }
      state.request.decision = 'approve';
      expect(await render(state, cols, rows)).toContain('ACCORDÉ');
    });
  }

  for (const [cols, rows] of [
    [80, 24],
    [56, 15],
  ] as const) {
    test(`la commande annoncée tient en ${cols} × ${rows} et laisse accorder`, async () => {
      const state = unlocked();
      const view = open();
      view.request = { ...FAKE_REQUEST, tool: 'hush_exec', command: `curl https://exemple.test/${'a'.repeat(900)}` };
      state.request = { view, decision: null, decidedAt: null };
      expect(sheet(view, cols, rows).warningFits).toBe(true);
      const frame = await render(state, cols, rows);
      for (const part of ['Annonce', 'curl', 'non vérifiée', '⚠', 'accorder', '└']) expect(frame).toContain(part);
    });
  }

  test('liste : logo, onglets, dossiers et secrets', async () => {
    const frame = await render(unlocked(), 120, 30);
    for (const part of ['▐hush▌', 'Secrets', 'Journal', '#prod', 'github', 'openai', 'aws', 'chercher']) expect(frame).toContain(part);
  });

  test('coffre verrouillé : le logo est caviardé et rien du coffre n’apparaît', async () => {
    const state = unlocked();
    state.detail = { summary: state.items[0]!, full: full('S3CRET'), revealedAt: 0 };
    forget(state);
    state.password = 'motdepasse';
    const frame = await render(state);
    expect(frame).toContain('▐████▌');
    expect(frame).toContain('coffre verrouillé');
    expect(frame).not.toMatch(/github|S3CRET|motdepasse/);
  });

  test('la valeur reste sous la barre jusqu’à « g », et ne passe aucune séquence au terminal', async () => {
    const state = unlocked();
    state.detail = { summary: state.items[0]!, full: full('ghp_S3CRET\u001b[2Jfin'), revealedAt: null };
    expect(await render(state)).not.toContain('S3CRET');
    press_(state, 'g');
    const frame = await render(state);
    expect(frame).toContain('ghp_S3CRET');
    expect(frame).not.toContain('\u001b');
  });

  test('un secret long s’affiche en entier, sur plusieurs lignes', async () => {
    const value = 'k'.repeat(150) + 'FIN';
    const state = unlocked();
    state.detail = { summary: state.items[0]!, full: full(value), revealedAt: 0 };
    const frame = await render(state);
    expect(frame.replace(/[^kFIN]/g, '').match(/k/g)!.length).toBeGreaterThanOrEqual(150);
    expect(frame).toContain('FIN');
  });

  test('sous la taille minimale, aucune donnée n’est affichée', async () => {
    expect(await render(unlocked(), 50, 12)).not.toContain('github');
  });
});

describe('navigation', () => {
  test('les dossiers et la recherche filtrent, « q » reste une lettre pendant la saisie', () => {
    const state = unlocked();
    press_(state, 'right');
    expect(handleKey(state, { name: 'return', sequence: '\r' }, size)).toEqual({ kind: 'open', name: 'openai' });
    press_(state, 'left');
    press_(state, '/', '/');
    expect(press_(state, 'q')).toEqual({ kind: 'redraw' });
    expect(state.query).toBe('q');
    press_(state, 'escape');
    expect([state.query, state.searching]).toEqual(['', false]);
  });

  test('pendant le déverrouillage, une seconde validation n’envoie rien', () => {
    const state = initialState();
    for (const char of 'abc') press_(state, char);
    expect(press_(state, 'return')).toEqual({ kind: 'unlock', password: 'abc' });
    expect(state.password).toBe('');
    press_(state, 'x');
    expect(press_(state, 'return')).toEqual({ kind: 'none' });
  });

  test('une demande ouverte capte les touches, mais ^l verrouille toujours', () => {
    const state = unlocked();
    state.request = { view: openRequest(FAKE_REQUEST, Date.now() - 5000), decision: null, decidedAt: null };
    expect(press_(state, 'return').kind).toBe('redraw');
    expect(press_(state, 'q').kind).toBe('redraw');
    expect(press_(state, 'l', '', true)).toEqual({ kind: 'lock' });
    expect(press_(state, 'o')).toEqual({ kind: 'decide', decision: 'approve' });
    press_(state, 'escape');
    expect(state.request).toBeNull();
    expect(state.later.size).toBe(1);
  });

  test('les animations s’arrêtent : rien à redessiner au repos', () => {
    const state = unlocked();
    state.unlockedAt = state.pageAt = Date.now();
    expect(animating(state, Date.now())).toBe(true);
    expect(animating(state, Date.now() + 1000)).toBe(false);
  });
});

const type = (state: State, text: string) => {
  for (const char of text) press_(state, char === ' ' ? 'space' : char, char);
};
const token = (name: string) => ({ id: name, name, tags: ['dev'], types: [], items: [], created_at: Date.now(), expires_at: Date.now() + 3600_000, uses_left: 5, last_used_at: null, status: 'actif' as const });

describe('pages et fenêtres', () => {
  test('jetons, journal, appareils et réglages s’affichent, en 120 comme en 56 colonnes', async () => {
    const state = unlocked();
    state.tokens = [token('bot')];
    state.clients = [{ id: 'c1', label: 'portable', fingerprint: null, paired_at: Date.now(), last_seen_at: null }];
    state.audit = { state: 'ok', total: 1, anchored: 1, unanchored: 0, problems: [], entries: [{ seq: 1, ts: Date.now(), actor: { kind: 'local' }, actor_label: 'local', action: 'get', outcome: 'denied', detail: 'non' }] };
    for (const [page, expected] of [['tokens', 'bot'], ['audit', 'local'], ['devices', 'portable'], ['settings', 'Langue']] as const) {
      state.page = page;
      for (const [cols, rows] of [[120, 30], [56, 15]] as const) expect(await render(state, cols, rows)).toContain(expected);
    }
  });

  test('une confirmation attend « o » : ni Entrée, ni une touche déjà en route', () => {
    const state = unlocked();
    const now = Date.now();
    handleKey(state, { name: 'x', sequence: 'x' }, size, now);
    expect(state.modal?.kind).toBe('confirm');
    expect(handleKey(state, { name: 'o', sequence: 'o' }, size, now + 10)).toEqual({ kind: 'none' });
    expect(handleKey(state, { name: 'return', sequence: '\r' }, size, now + 5000)).toEqual({ kind: 'none' });
    const modal = state.modal;
    for (const key of ['o', 'y']) {
      state.modal = modal;
      expect(handleKey(state, { name: key, sequence: key }, size, now + CONFIRM_ARM_MS + 1)).toEqual({ kind: 'act', act: { type: 'trash', name: 'github' } });
    }
    expect(state.modal).toBeNull();
  });

  test('un formulaire garde toutes les lettres, y compris les raccourcis', () => {
    const state = unlocked();
    press_(state, 'n');
    type(state, 'qxt?v');
    const form = state.modal!;
    expect(form.kind).toBe('form');
    if (form.kind !== 'form') return;
    expect(read(form, 'name')).toBe('qxt?v');
    expect(() => itemOptions(form)).toThrow();
    press_(state, 'down');
    press_(state, 'down');
    type(state, 's3cret');
    expect(itemOptions(form)).toMatchObject({ name: 'qxt?v', type: 'password', value: 's3cret', tags: [] });
    expect(handleKey(state, { name: 's', sequence: '\u0013', ctrl: true }, size)).toEqual({ kind: 'submit' });
  });

  test('la valeur collée garde ses lignes, pas les autres champs', () => {
    const state = unlocked();
    openModal(state, itemForm());
    paste(state, 'a\nb');
    const form = state.modal!;
    if (form.kind !== 'form') throw new Error('formulaire attendu');
    form.focus = 2;
    paste(state, 'ligne1\nligne2\n');
    expect([read(form, 'name'), read(form, 'value')]).toEqual(['a b', 'ligne1\nligne2']);
  });

  test('un jeton demande un tag ou un item, et « illimité » reste une valeur vide', () => {
    const form = tokenForm();
    form.fields[0]!.value = 'bot';
    expect(() => tokenOptions(form)).toThrow();
    form.fields[1]!.value = 'dev, ci';
    form.fields[5]!.value = '';
    expect(tokenOptions(form)).toMatchObject({ name: 'bot', tags: ['dev', 'ci'], types: [], ttlSeconds: 3600, uses: null });
  });

  test('les mots de passe saisis ne sont jamais écrits à l’écran, et le verrouillage ferme tout', async () => {
    const state = unlocked();
    openModal(state, doctorForm(), 0);
    paste(state, 'tres-secret');
    expect(await render(state)).not.toContain('tres-secret');
    state.tokens = [token('bot')];
    state.trash = [item('vieux')];
    forget(state);
    expect([state.modal, state.tokens, state.trash.length, state.items.length]).toEqual([null, null, 0, 0]);
  });

  test('un jeton affiché une seule fois ne se ferme que par échappement', () => {
    const state = unlocked();
    openModal(state, { kind: 'notice', title: 'jeton', lines: [], copy: 'hush_x' });
    for (const key of ['q', 'return', 'n']) press_(state, key);
    expect(state.modal?.kind).toBe('notice');
    expect(press_(state, 'y')).toEqual({ kind: 'copy-text', text: 'hush_x' });
    press_(state, 'escape');
    expect(state.modal).toBeNull();
  });

  test('changer de page demande ses données, sans attendre pour l’afficher', () => {
    const state = unlocked();
    expect(press_(state, '2')).toEqual({ kind: 'load', page: 'tokens' });
    expect(state.page).toBe('tokens');
  });
});

describe('clé de secours neuve', () => {
  const words = Array.from({ length: 24 }, (_, i) => `mot${String(i + 1).padStart(2, '0')}xx`);
  const shown = (): State => {
    const state = unlocked();
    openModal(state, { kind: 'recovery', words, openedAt: 0 }, 0);
    return state;
  };

  test('les 24 mots tiennent à la taille minimale', async () => {
    const state = shown();
    const now = Date.now();
    // Le message « mot de passe changé » arrive en même temps : il ne doit rien couvrir.
    state.toast = { text: 'mot de passe changé — il est court', tone: 'green', at: now - 1000, until: now + 3000 };
    const frame = await render(state, 56, 15, now);
    for (const word of words) expect(frame).toContain(word);
  });

  test('seul « n » la ferme, pas tout de suite, et pas sur un écran trop petit', () => {
    const state = shown();
    for (const key of ['escape', 'return', 'q', 'o']) press_(state, key);
    handleKey(state, { name: 'n', sequence: 'n' }, size, CONFIRM_ARM_MS - 1);
    handleKey(state, { name: 'n', sequence: 'n' }, { cols: 50, rows: 12 }, CONFIRM_ARM_MS);
    expect(state.modal?.kind).toBe('recovery');
    handleKey(state, { name: 'n', sequence: 'n' }, size, CONFIRM_ARM_MS);
    expect(state.modal).toBeNull();
  });

  test('le choix du mot de passe d’un coffre provisoire ne se ferme pas, mais ^l verrouille', async () => {
    const state = unlocked();
    openModal(state, passwordForm(true), 0);
    press_(state, 'escape');
    expect(state.modal?.kind).toBe('form');
    expect(await render(state)).not.toContain('annuler');
    expect(press_(state, 'l', '', true)).toEqual({ kind: 'lock' });

    openModal(state, passwordForm(), 0);
    press_(state, 'escape');
    expect(state.modal).toBeNull();
  });

  test('un verrouillage l’efface de la mémoire, et s’en souvient', async () => {
    const state = unlocked();
    const fresh = [...words];
    openModal(state, { kind: 'recovery', words: fresh, openedAt: 0 }, 0);
    forget(state);
    expect(JSON.stringify(state)).not.toContain('mot01xx');
    expect(fresh.join('')).toBe('');
    // Dit au déverrouillage suivant, même après un second verrouillage.
    forget(state);
    expect(state.recoveryLost).toBe(true);
  });
});

describe('partie native', () => {
  const dirs: string[] = [];
  afterEach(() => {
    for (const dir of dirs.splice(0)) removeDir(dir);
  });
  const temp = (): string => {
    const dir = mkdtempSync(join(tmpdir(), 'hush-native-'));
    dirs.push(dir);
    return dir;
  };
  const bytes = new TextEncoder().encode('bibliotheque');
  const mode = (path: string): number => lstatSync(path).mode & 0o777;

  test('installée dans un dossier privé, et remise en état si on l’a touchée', () => {
    const home = temp();
    const path = installLibrary(home, bytes);
    expect(path.startsWith(join(home, 'lib'))).toBe(true);
    expect([mode(join(home, 'lib')), mode(path)]).toEqual([0o700, 0o600]);

    writeFileSync(path, 'autre chose');
    expect(readFileSync(installLibrary(home, bytes), 'utf8')).toBe('bibliotheque');

    chmodSync(path, 0o666);
    expect(mode(installLibrary(home, bytes))).toBe(0o600);
  });

  test('un lien posé à la place du fichier est remplacé, pas suivi', () => {
    const home = temp();
    const path = installLibrary(home, bytes);
    const elsewhere = join(temp(), 'piege.so');
    writeFileSync(elsewhere, 'bibliotheque');
    rmSync(path);
    symlinkSync(elsewhere, path);

    installLibrary(home, bytes);
    expect(lstatSync(path).isSymbolicLink()).toBe(false);
  });

  test('les droits d’un dossier Hush existant sont laissés tels quels, lien compris', () => {
    const home = temp();
    chmodSync(home, 0o750);
    const link = join(temp(), 'hush');
    symlinkSync(home, link);

    installLibrary(link, bytes);
    expect(mode(home)).toBe(0o750);
  });

  test('un dossier Hush modifiable par d’autres est refusé', () => {
    const home = temp();
    chmodSync(home, 0o770);
    expect(() => installLibrary(home, bytes)).toThrow();
  });

  test('un dossier « lib » détourné est refusé', () => {
    const home = temp();
    const other = join(temp(), 'ailleurs');
    mkdirSync(other);
    symlinkSync(other, join(home, 'lib'));
    expect(() => installLibrary(home, bytes)).toThrow();
  });

  test('les variables qui détourneraient le chargement sont retirées', () => {
    const env: NodeJS.ProcessEnv = { OPENTUI_LIB_PATH: '/tmp/piege.so', OTUI_DEBUG_FFI: '1', OPENTUI_LIBC: 'musl', KEEP: '1' };
    const path = prepareOpenTui(temp(), env);
    expect(env).toEqual({ KEEP: '1', OPENTUI_LIB_PATH: path });
  });
});

describe('rendu : textes longs et terminal étroit', () => {
  const long = 'un-nom-de-secret-vraiment-tres-long-qui-ne-tient-dans-aucune-colonne';

  test('la demande en attente reste annoncée à 80 et 56 colonnes', async () => {
    const state = { ...unlocked(), waiting: 1, context: 'local', expiresInSeconds: 899 };
    // En français, la phrase complète ne tient pas à 80 : la forme courte reste.
    expect(await render(state, 80, 24)).toContain('● 1 · v');
    expect(await render(state, 120, 30)).toContain('● 1 en attente · v  local  14:59');
    expect(await render(state, 56, 15)).toContain('● 1');
  });

  test('un nom long est coupé avec « … » avant la colonne suivante', async () => {
    const state = unlocked();
    const summary = { ...item(long), type: 'env' };
    state.detail = { summary, full: full('v'), revealedAt: null };
    expect(await render(state, 80, 24)).toMatch(/… env/);
    state.detail = null;
    state.page = state.previousPage = 'tokens';
    state.tokens = [
      { id: 'd52ebf00', name: long, tags: ['dev'], items: [], types: [], status: 'actif', created_at: Date.now(), expires_at: Date.now() + 500_000, uses_left: 19, last_used_at: null },
    ] as unknown as NonNullable<State['tokens']>;
    expect(await render(state, 56, 15)).toMatch(/un-nom-de-secr\S*… ━/);
  });

  test('la fiche défile jusqu’au bout de la valeur et des notes', async () => {
    const value = Array.from({ length: 26 }, (_, i) => `ligne ${i + 1} de la clé`).join('\n');
    const state = unlocked();
    state.detail = { summary: state.items[0]!, full: { ...full(value), notes: 'Première note.\nDernière note.' }, revealedAt: 0 };
    expect(await render(state)).toContain('de plus · ↓');
    for (let i = 0; i < 5; i += 1) press_(state, 'pagedown');
    const bottom = await render(state);
    expect(bottom).toContain('ligne 26 de la clé');
    expect(bottom).toContain('Dernière note.');
    press_(state, 'up');
    expect(await render(state)).toContain('de plus · ↓');
  });
});

describe('secret proposé : on n’accepte que ce qui est affiché', () => {
  const proposal = (tags: string[], type = 'api_token') => ({
    id: 'a1b2c3d4e5f60718', name: 'npm', type, tags, username: null, url: null, notes: null, reason: 'essai', requester: 'mcp:essai',
    command: null, value_length: 12, exists: false, created_at: Date.now(), expires_at: Date.now() + 60_000, status: 'pending', decided_at: null, digest: 'd',
  }) as unknown as Proposal;
  const show = (tags: string[]): State => {
    const state = unlocked();
    openModal(state, { kind: 'proposal', proposal: proposal(tags), value: null, openedAt: 0, busy: false, error: null });
    return state;
  };

  test('une fiche jamais dessinée ne s’accepte pas', () => {
    expect(press_(show(['dev']), 'o')).toEqual({ kind: 'redraw' });
  });

  test('une fiche coupée ne s’accepte pas', async () => {
    const state = show(Array.from({ length: 32 }, (_, i) => `tag-${i}-${'x'.repeat(50)}`));
    await render(state);
    expect(press_(state, 'o')).toEqual({ kind: 'redraw' });
  });

  test('afficher la valeur ne débloque pas une fiche coupée', async () => {
    const state = show(Array.from({ length: 32 }, (_, i) => `tag-${i}-${'x'.repeat(50)}`));
    await render(state);
    (state.modal as { value: string | null }).value = 'v';
    await render(state);
    expect(press_(state, 'o')).toEqual({ kind: 'redraw' });
  });

  test('une fiche entière s’accepte', async () => {
    const state = show(['dev']);
    await render(state);
    expect(press_(state, 'o')).toEqual({ kind: 'proposal', action: 'accept' });
  });

  test('le type n’envoie aucune séquence au terminal', () => {
    const text = proposalRows(proposal([], 'note\x1b[2J\x1b]52;c;AAAA\x07')).map((row) => row.text).join('');
    expect(text).not.toMatch(/[\x00-\x1f]/);
  });
});
