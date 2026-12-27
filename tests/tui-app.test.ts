// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * Premier test de comportement de `TuiApp` : les gardes de taille et le survol
 * ne demandent pas de TTY, seulement un état et une taille injectés.
 */
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ClipboardGuard } from '../src/clipboard.ts';
import { TERMINAL_RESTORE, TuiApp } from '../src/tui/app.ts';
import { pasteSplitter, PASTE_OFF } from '../src/tui/keys.ts';
import { renderLayout } from '../src/tui/screens.ts';
import { emptyFields, emptyTokenDraft, SETTINGS_ITEMS, type Hit, type ViewState } from '../src/tui/state.ts';
import { getLocale, setLocale } from '../src/i18n.ts';
import { loadConfig, upsertContext } from '../src/config.ts';
import { removeDir } from './support/rm.ts';

const dirs: string[] = [];
const tempHome = (): string => {
  const dir = mkdtempSync(join(tmpdir(), 'hush-app-'));
  dirs.push(dir);
  return dir;
};

// L'app redessine l'écran sur stdout : on le coupe pour ne pas noyer la sortie des tests.
const realWrite = process.stdout.write;
beforeEach(() => {
  process.stdout.write = (() => true) as typeof process.stdout.write;
});

afterEach(() => {
  process.stdout.write = realWrite;
  for (const dir of dirs.splice(0)) removeDir(dir);
});

interface Internals {
  state: ViewState;
  zones: Array<{ hit: Hit; x: number; y: number; w: number; h: number }>;
  handleKey(key: string): void;
  handlePaste(text: string): void;
  lockNow(): void;
  handleMouse(mouse: {
    button: number;
    x: number;
    y: number;
    motion: boolean;
    modified: boolean;
    release: boolean;
  }): void;
}

const internals = (app: TuiApp): Internals => app as unknown as Internals;

/** La taille vient de `process.stdout` : on l'injecte le temps du test. */
function withSize(cols: number, rows: number, run: () => void): void {
  const out = process.stdout as typeof process.stdout & { columns?: number; rows?: number };
  const oldCols = Object.getOwnPropertyDescriptor(out, 'columns');
  const oldRows = Object.getOwnPropertyDescriptor(out, 'rows');

  Object.defineProperty(out, 'columns', { value: cols, configurable: true });
  Object.defineProperty(out, 'rows', { value: rows, configurable: true });
  try {
    run();
  } finally {
    if (oldCols) Object.defineProperty(out, 'columns', oldCols);
    else Reflect.deleteProperty(out, 'columns');
    if (oldRows) Object.defineProperty(out, 'rows', oldRows);
    else Reflect.deleteProperty(out, 'rows');
  }
}

describe('TuiApp : mot de passe court à la création', () => {
  const type = (inner: ReturnType<typeof internals>, text: string): void => {
    for (const key of text) inner.handleKey(key);
  };

  test('premier lancement et fenêtre « créer un coffre » : un second ↵ est demandé', () => {
    for (const kind of ['setup', 'modal'] as const) {
      const app = new TuiApp(tempHome());
      const inner = internals(app);
      const created: string[] = [];
      (app as unknown as { client: { initLocal: unknown } }).client.initLocal = async (password: string) => {
        created.push(password);
        throw new Error('stop');
      };
      const modal = { kind: 'init', password: '', confirm: '', focus: 0 } as { password: string; confirm: string; error?: string; weak?: boolean };
      if (kind === 'setup') {
        inner.state.screen = 'onboarding';
        inner.state.setup.step = 'create';
      } else inner.state.modal = modal as never;
      const form = kind === 'setup' ? inner.state.setup : modal;

      withSize(100, 30, () => {
        type(inner, 'court');
        inner.handleKey('enter');
        type(inner, 'court');
        inner.handleKey('enter');
        expect(created).toEqual([]);
        expect(form.error).toContain('12');
        // Modifier la saisie redemande l'accord.
        inner.handleKey('backspace');
        type(inner, 't');
        inner.handleKey('enter');
        expect(created).toEqual([]);
        inner.handleKey('enter');
      });
      expect(created).toEqual(['court']);
    }
  });

  test('12 caractères : aucun avertissement', () => {
    const app = new TuiApp(tempHome());
    const inner = internals(app);
    const created: string[] = [];
    (app as unknown as { client: { initLocal: unknown } }).client.initLocal = async (password: string) => {
      created.push(password);
      throw new Error('stop');
    };
    inner.state.screen = 'onboarding';
    inner.state.setup.step = 'create';
    withSize(100, 30, () => {
      type(inner, 'douze-lettre');
      inner.handleKey('enter');
      type(inner, 'douze-lettre');
      inner.handleKey('enter');
    });
    expect(created).toEqual(['douze-lettre']);
  });
});

describe('TuiApp : réglages', () => {
  test('la langue bascule et se persiste dans la config', () => {
    const home = tempHome();
    const app = new TuiApp(home);
    const inner = internals(app);
    inner.state.screen = 'settings';
    inner.state.settingsSel = SETTINGS_ITEMS.indexOf('language');
    inner.state.settings.lang = 'fr';
    try {
      setLocale('fr');
      withSize(120, 30, () => inner.handleKey('right'));
      expect(getLocale()).toBe('en');
      expect(loadConfig(home).preferences.lang).toBe('en');
      expect(String(inner.state.settings.lang)).toBe('en');
    } finally {
      setLocale('fr');
    }
  });
});

describe('TuiApp : renommer un coffre', () => {
  const entry = {
    name: 'vps',
    target: 'ssh://vps.example.com',
    clientId: 'client-test',
    label: 'test',
    fingerprint: 'chat-bleu',
  };

  test('r ouvre la modale sur un coffre distant, Entrée renomme', () => {
    const home = tempHome();
    upsertContext(home, entry, true);
    const app = new TuiApp(home);
    const inner = internals(app);
    inner.state.screen = 'contexts';
    inner.state.contexts = (app as unknown as { client: { contexts(): never[] } }).client.contexts();
    inner.state.ctxSel = 1;

    withSize(120, 30, () => {
      inner.handleKey('r');
      expect(inner.state.modal?.kind).toBe('rename');
      for (let i = 0; i < 3; i += 1) inner.handleKey('backspace');
      for (const letter of 'pc') inner.handleKey(letter);
      inner.handleKey('enter');
    });

    expect(inner.state.modal).toBeNull();
    expect(Object.keys(loadConfig(home).vaults)).toEqual(['pc']);
    expect(loadConfig(home).default).toBe('pc');
    expect(inner.state.contexts.map((row) => row.name)).toEqual(['local', 'pc']);
  });

  test('le coffre de ce poste ne se renomme pas ; un nom pris reste dans la modale', () => {
    const home = tempHome();
    upsertContext(home, entry, true);
    upsertContext(home, { ...entry, name: 'maison' }, false);
    const app = new TuiApp(home);
    const inner = internals(app);
    inner.state.screen = 'contexts';
    inner.state.contexts = (app as unknown as { client: { contexts(): never[] } }).client.contexts();

    withSize(120, 30, () => {
      inner.state.ctxSel = 0;
      inner.handleKey('r');
      expect(inner.state.modal).toBeNull();

      inner.state.ctxSel = 1;
      inner.handleKey('r');
      for (let i = 0; i < 3; i += 1) inner.handleKey('backspace');
      for (const letter of 'maison') inner.handleKey(letter);
      inner.handleKey('enter');
    });

    expect(inner.state.modal?.kind).toBe('rename');
    expect(String((inner.state.modal as { error?: string }).error)).toContain('déjà pris');
    expect(Object.keys(loadConfig(home).vaults)).toEqual(['vps', 'maison']);
  });
});

describe('TuiApp : seuil et survol', () => {
  test('sous 56 × 15, aucune touche ne remplit une modale invisible', () => {
    const app = new TuiApp(tempHome());
    const inner = internals(app);
    inner.state.screen = 'main';
    inner.state.unlocked = true;

    withSize(50, 14, () => inner.handleKey('n'));
    expect(inner.state.modal).toBeNull();

    withSize(120, 30, () => inner.handleKey('n'));
    expect(inner.state.modal?.kind).toBe('form');
  });

  test('ctrl+l ferme et vide une modale avant de verrouiller', () => {
    const app = new TuiApp(tempHome());
    const inner = internals(app);
    inner.state.screen = 'main';
    inner.state.unlocked = true;

    let locked = false;
    inner.lockNow = () => {
      locked = true;
    };

    withSize(120, 30, () => inner.handleKey('n'));
    const modal = inner.state.modal;
    expect(modal?.kind).toBe('form');
    if (modal?.kind === 'form') modal.fields.value = 'secret';

    withSize(120, 30, () => inner.handleKey('ctrl+l'));
    expect(locked).toBe(true);
    expect(inner.state.modal).toBeNull();
    if (modal?.kind === 'form') expect(modal.fields.value).toBe('');
  });

  test('verrouillé, une modale résiduelle est vidée avant de recevoir une touche', () => {
    const app = new TuiApp(tempHome());
    const inner = internals(app);
    inner.state.screen = 'main';
    inner.state.unlocked = false;
    const fields = { ...emptyFields(), value: 'secret' };
    inner.state.modal = { kind: 'form', mode: 'add', fields, focus: 0 };

    withSize(120, 30, () => inner.handleKey('a'));
    expect(fields.value).toBe('');
    expect((inner.state.modal as { kind: string } | null)?.kind).toBe('unlock');
  });

  test('la sortie efface l’écran normal avant de quitter l’écran alterné', () => {
    expect(TERMINAL_RESTORE).toContain('\x1b[2J');
    expect(TERMINAL_RESTORE.indexOf('\x1b[2J')).toBeLessThan(TERMINAL_RESTORE.indexOf('\x1b[?1049l'));
  });

  test('quitter pendant une copie attend qu’elle arrive, la retire, puis sort', async () => {
    const app = new TuiApp(tempHome());
    const inner = internals(app);
    const cleared: string[] = [];
    const guard = new ClipboardGuard(60, (secret) => (cleared.push(secret), true));
    Object.assign(app, { clipboard: guard });
    let finish: () => void = () => undefined;
    const written = new Promise<void>((resolve) => (finish = resolve));
    void guard.copy('s3cr3t', async () => (await written, true));

    const realExit = process.exit;
    const exits: number[] = [];
    process.exit = ((code: number) => void exits.push(code)) as typeof process.exit;
    try {
      withSize(120, 30, () => inner.handleKey('ctrl+c'));
      expect(exits).toEqual([]);
      finish();
      await guard.settle();
      await Bun.sleep(0);
      expect([cleared, exits]).toEqual([['s3cr3t'], [0]]);
    } finally {
      process.exit = realExit;
    }
  });

  test('le mouvement de souris allume la cible sans cliquer', () => {
    const app = new TuiApp(tempHome());
    const inner = internals(app);
    inner.zones = [{ hit: { action: 'tab', key: 'secrets' }, x: 2, y: 1, w: 9, h: 1 }];

    withSize(120, 30, () => {
      inner.handleMouse({ button: 35, x: 3, y: 1, motion: true, modified: false, release: false });
    });

    expect(inner.state.hover).toEqual({ action: 'tab', key: 'secrets' });
    // Un mouvement n'agit pas : pas de modale, pas de changement d'écran.
    expect(inner.state.modal).toBeNull();
    expect(inner.state.screen).toBe('main');

    // Sortir de la zone éteint la cible.
    withSize(120, 30, () => {
      inner.handleMouse({ button: 35, x: 40, y: 1, motion: true, modified: false, release: false });
    });
    expect(inner.state.hover).toBeNull();
  });
});

describe('TuiApp : les onglets répondent au clavier sur tous les écrans', () => {
  // Régression : `t`/`c`/`p`/`a`/`s`/`?` n'étaient câblés que depuis la liste
  // principale. Depuis le détail ou le journal, l'onglet restait dessiné et
  // cliquable, mais la touche ne faisait rien — il fallait `esc` d'abord.
  const screens = ['detail', 'audit', 'tokens', 'clients'] as const;

  for (const screen of screens) {
    test(`depuis ${screen}, chaque touche d'onglet ouvre son écran`, () => {
      const cases: Array<[string, string]> = [
        ['t', 'tokens'],
        ['c', 'contexts'],
        ['p', 'clients'],
        ['a', 'audit'],
        ['s', 'settings'],
        ['?', 'help'],
      ];
      for (const [key, expected] of cases) {
        const app = new TuiApp(tempHome());
        const inner = internals(app);
        inner.state.unlocked = true;
        inner.state.screen = screen;
        withSize(120, 30, () => inner.handleKey(key));
        // `expected` est un littéral de test : le type de `screen` s'élargit trop.
        expect(inner.state.screen as string).toBe(expected);
      }
    });
  }

  test('dans les contextes, `a` garde son sens local (créer un coffre)', () => {
    const app = new TuiApp(tempHome());
    const inner = internals(app);
    inner.state.unlocked = true;
    inner.state.screen = 'contexts';
    inner.state.contexts = [{ name: 'local', target: 'local', fingerprint: '—', default: true, current: true, remote: false }];
    withSize(120, 30, () => inner.handleKey('a'));
    // `a` ouvre la modale de création, il ne saute pas au journal.
    expect(inner.state.screen).toBe('contexts');
    expect(inner.state.modal?.kind).toBe('init');
  });
});

describe('TuiApp : le choix de l’accueil', () => {
  const entry = { name: 'vps', target: 'ssh://vps.example.com', clientId: 'client-test', label: 'test', fingerprint: 'chat-bleu' };

  test('ne change que la session : le coffre par défaut des agents reste le même', () => {
    const home = tempHome();
    // Le coffre par défaut est « local » ; « vps » est connu mais pas par défaut.
    upsertContext(home, entry, false);
    expect(loadConfig(home).default).toBe('local');

    const app = new TuiApp(home);
    const inner = internals(app) as unknown as { chooseHome(index: number): void; state: ViewState };
    inner.state.contexts = (app as unknown as { client: { contexts(): never[] } }).client.contexts();
    const index = inner.state.contexts.findIndex((row) => row.name === 'vps');

    const previous = process.env.HUSH_SSH_BIN;
    process.env.HUSH_SSH_BIN = '/bin/false'; // la suite de l'ouverture tente un ssh : il échoue vite
    try {
      inner.chooseHome(index);
    } finally {
      if (previous === undefined) delete process.env.HUSH_SSH_BIN;
      else process.env.HUSH_SSH_BIN = previous;
    }

    expect(inner.state.context).toBe('vps');
    expect(loadConfig(home).default).toBe('local');
  });

  test('Entrée dans l’écran des coffres, elle, reste « hush use » : le défaut change', () => {
    const home = tempHome();
    upsertContext(home, entry, false);
    const app = new TuiApp(home);
    const inner = internals(app);
    inner.state.screen = 'contexts';
    inner.state.contexts = (app as unknown as { client: { contexts(): never[] } }).client.contexts();
    inner.state.ctxSel = inner.state.contexts.findIndex((row) => row.name === 'vps');

    const previous = process.env.HUSH_SSH_BIN;
    process.env.HUSH_SSH_BIN = '/bin/false';
    try {
      withSize(120, 30, () => inner.handleKey('enter'));
    } finally {
      if (previous === undefined) delete process.env.HUSH_SSH_BIN;
      else process.env.HUSH_SSH_BIN = previous;
    }
    expect(loadConfig(home).default).toBe('vps');
  });
});

describe('TuiApp : choisir un tag existant avec ← →', () => {
  const open = (): Internals => {
    const inner = internals(new TuiApp(tempHome()));
    inner.state.screen = 'main';
    inner.state.unlocked = true;
    inner.state.tags = ['dev', 'prod'];
    return inner;
  };

  test('formulaire de secret : ← → parcourt les tags, et on peut toujours en écrire un', () => {
    const inner = open();
    inner.state.modal = { kind: 'form', mode: 'add', fields: emptyFields(), focus: 5 };
    const fields = (inner.state.modal as { fields: { tags: string } }).fields;

    withSize(120, 30, () => inner.handleKey('right'));
    expect(fields.tags).toBe('dev');
    withSize(120, 30, () => inner.handleKey('right'));
    expect(fields.tags).toBe('prod');
    withSize(120, 30, () => inner.handleKey('right'));
    expect(fields.tags).toBe('');

    for (const key of ['n', 'e', 'u', 'f']) withSize(120, 30, () => inner.handleKey(key));
    expect(fields.tags).toBe('neuf');
    withSize(120, 30, () => inner.handleKey(','));
    withSize(120, 30, () => inner.handleKey('right'));
    expect(fields.tags).toBe('neuf, dev');
  });

  test('formulaire de jeton : tags et items existants, puis « Sensibles » bascule', () => {
    const inner = open();
    inner.state.modal = { kind: 'token-create', fields: emptyTokenDraft(), focus: 1 };
    const fields = (inner.state.modal as { fields: ReturnType<typeof emptyTokenDraft> }).fields;

    withSize(120, 30, () => inner.handleKey('right'));
    expect(fields.tags).toBe('dev');

    (inner.state.modal as { focus: number }).focus = 6;
    expect(fields.sensitive).toBe('');
    withSize(120, 30, () => inner.handleKey('right'));
    expect(fields.sensitive).toBe('oui');
    withSize(120, 30, () => inner.handleKey('left'));
    expect(fields.sensitive).toBe('');
  });
});

describe('TuiApp : nettoyer les jetons', () => {
  const token = (id: string, status: string) =>
    ({ id, name: id, status, tags: ['dev'], types: [], items: [], created_at: Date.now(), expires_at: Date.now() + 3600_000, uses_left: null, last_used_at: null }) as never;

  function open(statuses: string[]): Internals {
    const inner = internals(new TuiApp(tempHome()));
    inner.state.screen = 'tokens';
    inner.state.unlocked = true;
    inner.state.tokens = statuses.map((status, index) => token(`t${index}`, status));
    return inner;
  }

  test('C propose d’effacer les jetons morts, pas les actifs', () => {
    const inner = open(['actif', 'révoqué', 'expiré', 'épuisé']);
    withSize(120, 30, () => inner.handleKey('C'));
    const modal = inner.state.modal as { kind: string; message: string; action: { kind: string } } | null;
    expect(modal?.kind).toBe('confirm');
    expect(modal?.action.kind).toBe('purge-tokens');
    expect(modal?.message).toContain('3');
  });

  test('sans jeton mort, rien à confirmer', () => {
    const inner = open(['actif']);
    withSize(120, 30, () => inner.handleKey('C'));
    expect(inner.state.modal).toBeNull();
  });

  test('confirmer efface via le coffre puis recharge la liste', async () => {
    const inner = open(['actif', 'révoqué']);
    const calls: string[] = [];
    Object.assign(inner, {
      client: {
        purgeTokens: async () => (calls.push('purge'), { removed: 1, names: ['t1'] }),
        tokens: async () => (calls.push('list'), [token('t0', 'actif')]),
      },
    });
    withSize(120, 30, () => inner.handleKey('C'));
    withSize(120, 30, () => inner.handleKey('y'));
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(calls).toEqual(['purge', 'list']);
    expect(inner.state.tokens).toHaveLength(1);
  });
});

describe('TuiApp : coffre provisoire (installé par un agent)', () => {
  function provisional(changePassword: () => Promise<string[] | null>): Internals & { enforceOwnerPassword(known?: string): void } {
    const inner = internals(new TuiApp(tempHome())) as Internals & { enforceOwnerPassword(known?: string): void };
    inner.state.unlocked = true;
    Object.assign(inner, {
      client: { isProvisional: () => true, changePassword, items: async () => [], status: async () => null },
    });
    return inner;
  }
  const type = (inner: Internals, text: string) => {
    for (const char of text) withSize(120, 30, () => inner.handleKey(char));
  };

  test('la première connexion ouvre le choix du mot de passe, ancien mot de passe prérempli', () => {
    const inner = provisional(async () => null);
    withSize(120, 30, () => inner.enforceOwnerPassword('simple'));
    const modal = inner.state.modal as { kind: string; current: string; focus: number; forced?: boolean } | null;
    expect(modal).toMatchObject({ kind: 'passwd', current: 'simple', focus: 1, forced: true });
  });

  test('Échap ne ferme pas la modale tant que le mot de passe n’est pas choisi', () => {
    const inner = provisional(async () => null);
    withSize(120, 30, () => inner.enforceOwnerPassword('simple'));
    withSize(120, 30, () => inner.handleKey('esc'));
    expect((inner.state.modal as { kind: string } | null)?.kind).toBe('passwd');
  });

  test('un coffre ordinaire n’impose rien', () => {
    const inner = provisional(async () => null);
    Object.assign(inner, { client: { isProvisional: () => false } });
    withSize(120, 30, () => inner.enforceOwnerPassword('x'));
    expect(inner.state.modal).toBeNull();
  });

  test('une fois choisi, la nouvelle clé de secours est montrée à son propriétaire', async () => {
    const words = Array.from({ length: 24 }, (_, index) => `mot${index}`);
    const inner = provisional(async () => words);
    withSize(120, 30, () => inner.enforceOwnerPassword('simple'));
    type(inner, 'un-vrai-mot-de-passe-long');
    withSize(120, 30, () => inner.handleKey('enter'));
    type(inner, 'un-vrai-mot-de-passe-long');
    withSize(120, 30, () => inner.handleKey('enter'));
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(inner.state.modal).toMatchObject({ kind: 'recovery', words });
  });
});

describe('TuiApp : formulaires ouverts sur un coffre verrouillé', () => {
  type Modal = Record<string, unknown> & { kind: string };
  const words = Array.from({ length: 24 }, (_, index) => `mot${index}`);

  function locked(client: Record<string, unknown> = {}): Internals {
    const inner = internals(new TuiApp(tempHome()));
    inner.state.screen = 'settings';
    inner.state.unlocked = false;
    Object.assign(inner, {
      client: { isRemote: false, hasLocalVault: true, status: async () => null, contexts: () => [], ...client },
    });
    return inner;
  }
  const press = (inner: Internals, ...keys: string[]) => {
    for (const key of keys) withSize(120, 30, () => inner.handleKey(key));
  };
  const modalOf = (inner: Internals) => inner.state.modal as unknown as Modal | null;
  const settle = () => new Promise((resolve) => setTimeout(resolve, 50));
  const screen = (inner: Internals) => renderLayout(inner.state, 120, 30).text.replace(/\x1b\[[0-9;]*m/g, '');

  test('mot de passe, clé de secours, récupération et diagnostic reçoivent la frappe', () => {
    const forms: Array<[Modal, string, string]> = [
      [{ kind: 'recover', phrase: '', next: '', confirm: '', replace: false, focus: 0 }, 'phrase', 'mot de passe oublié'],
      [{ kind: 'passwd', current: '', next: '', confirm: '', focus: 0 }, 'current', 'Nouveau'],
      [{ kind: 'recovery-key', password: '' }, 'password', 'nouvelle clé de secours'],
      [{ kind: 'doctor', password: '', report: null }, 'password', 'Mot de passe'],
    ];
    for (const [modal, field, title] of forms) {
      const inner = locked();
      inner.state.modal = modal as unknown as ViewState['modal'];
      press(inner, 'a', 'b');
      expect([modal.kind, modalOf(inner)?.kind, modalOf(inner)?.[field]]).toEqual([modal.kind, modal.kind, 'ab']);
      expect(screen(inner)).toContain(title);
    }
  });

  test('depuis l’écran verrouillé, f récupère le coffre et la nouvelle clé reste affichée', async () => {
    let received: unknown[] = [];
    const inner = locked({
      recover: async (...args: unknown[]) => {
        received = args;
        return words;
      },
    });
    inner.state.screen = 'main';

    press(inner, 'f', ...'les mots', 'enter', ...'nouveau', 'enter', ...'nouveau', 'enter', 'right', 'enter');
    await settle();
    expect(received).toEqual(['les mots', 'nouveau', true]);
    expect(modalOf(inner)).toMatchObject({ kind: 'recovery', words });

    // Ni une touche quelconque, ni la fin d'une session du démon ne la retirent.
    press(inner, 'j', 'a');
    (inner as unknown as { clearData(): void }).clearData();
    expect(modalOf(inner)).toMatchObject({ kind: 'recovery', words });
    expect(screen(inner)).toContain('mot23');

    // Entrée et Échap ne la ferment pas, et « n » pas avant un court délai.
    press(inner, 'enter', 'esc', 'n');
    expect(modalOf(inner)).toMatchObject({ kind: 'recovery', words });

    modalOf(inner)!.openedAt = 0;
    press(inner, 'n');
    // Toujours verrouillé : on revient à l'écran de déverrouillage.
    expect(modalOf(inner)).toMatchObject({ kind: 'unlock' });
  });

  test('toute clé de secours neuve survit au verrouillage, ctrl+l et collage compris', async () => {
    const inner = locked({ flush: () => true, lock: async () => null });
    inner.state.unlocked = true;
    Object.assign(inner, { client: { rotateRecovery: async () => words, lock: async () => null, status: async () => null } });
    inner.state.modal = { kind: 'recovery-key', password: 'x' };
    press(inner, 'enter');
    await settle();
    modalOf(inner)!.openedAt = 0;

    inner.handlePaste('un texte collé avec des n');
    press(inner, 'ctrl+l');
    await settle();
    expect(modalOf(inner)).toMatchObject({ kind: 'recovery', words });
    expect(screen(inner)).toContain('mot23');
  });

  test('depuis les coffres : appairer, créer et oublier un coffre', () => {
    const connect = locked();
    connect.state.screen = 'contexts';
    press(connect, 'n', 'v');
    expect(modalOf(connect)).toMatchObject({ kind: 'connect', host: 'v' });

    const init = locked();
    init.state.screen = 'contexts';
    press(init, 'a', 'x');
    expect(modalOf(init)).toMatchObject({ kind: 'init', password: 'x' });

    let forgotten = '';
    const forget = locked({
      disconnect: (name: string) => {
        forgotten = name;
      },
    });
    forget.state.screen = 'contexts';
    forget.state.contexts = [{ name: 'vps', remote: true }] as unknown as ViewState['contexts'];
    forget.state.ctxSel = 0;
    press(forget, 'x', 'enter');
    expect(forgotten).toBe('vps');
  });
});

describe('TuiApp : collage', () => {
  const KEY = '-----BEGIN OPENSSH PRIVATE KEY-----\r\nb3BlbnNzaC1rZXk\r\n-----END OPENSSH PRIVATE KEY-----\r\n';

  const open = (focus: number) => {
    const inner = internals(new TuiApp(tempHome()));
    inner.state.screen = 'main';
    inner.state.unlocked = true;
    const fields = emptyFields();
    inner.state.modal = { kind: 'form', mode: 'add', fields, focus };
    return { inner, fields };
  };

  test('une clé collée reste entière dans la valeur, sans avancer de champ', () => {
    const { inner, fields } = open(2);
    withSize(120, 30, () => inner.handlePaste(KEY));
    expect(fields.value.split('\n')).toHaveLength(3);
    expect(fields.value).not.toContain('\r');
    expect([fields.username, fields.url, fields.tags, fields.notes]).toEqual(['', '', '', '']);
    expect((inner.state.modal as { focus: number }).focus).toBe(2);
  });

  test('ailleurs qu’à la valeur, les sauts de ligne deviennent des espaces', () => {
    const { inner, fields } = open(0);
    withSize(120, 30, () => inner.handlePaste('deux\nlignes\n'));
    expect(fields.name).toBe('deux lignes');
    expect((inner.state.modal as { focus: number }).focus).toBe(0);
  });

  test('hors d’un champ, un collage ne déclenche aucun raccourci', () => {
    const inner = internals(new TuiApp(tempHome()));
    inner.state.screen = 'main';
    inner.state.unlocked = true;
    withSize(120, 30, () => inner.handlePaste('nq\n'));
    expect(inner.state.modal).toBeNull();
    expect(inner.state.quit).toBeFalsy();
  });

  test('dans la recherche, les lettres des onglets restent du texte', () => {
    const inner = internals(new TuiApp(tempHome()));
    inner.state.screen = 'main';
    inner.state.unlocked = true;
    inner.state.filtering = true;
    withSize(120, 30, () => inner.handlePaste('tacps?q'));
    expect(inner.state.filter).toBe('tacps?q');
    expect(inner.state.screen).toBe('main');
  });

  test('les balises sont reconnues même coupées entre deux paquets', () => {
    const split = pasteSplitter();
    const parts = ['a\x1b[200', '~une\ndeux\x1b[2', '01~b'].flatMap(split);
    expect(parts).toEqual([
      { kind: 'keys', text: 'a' },
      { kind: 'paste', text: 'une\ndeux' },
      { kind: 'keys', text: 'b' },
    ]);
    expect(TERMINAL_RESTORE).toContain(PASTE_OFF);
  });

  test('la balise de début est reconnue quel que soit l’endroit de la coupure', () => {
    const marker = '\x1b[200~';
    for (let cut = 1; cut < marker.length; cut += 1) {
      const split = pasteSplitter();
      const parts = [marker.slice(0, cut), `${marker.slice(cut)}une\ndeux\x1b[201~`].flatMap(split);
      expect([cut, parts.filter((part) => part.kind === 'paste')]).toEqual([cut, [{ kind: 'paste', text: 'une\ndeux' }]]);
      // Rien du texte collé ne passe en touches. Échap seul, lui, part tout de suite.
      expect([cut, parts.filter((part) => part.kind === 'keys').map((part) => part.text)]).toEqual([
        cut,
        cut === 1 ? ['\x1b'] : [],
      ]);
    }
  });

  test('quel que soit le découpage en trois paquets ou octet par octet, le collage reste un collage', () => {
    const stream = 'a\x1b[200~une\ndeux\x1b[201~b';
    const slicings: string[][] = [[...stream]];
    for (let first = 1; first < stream.length; first += 1) {
      for (let second = first + 1; second < stream.length; second += 1) {
        slicings.push([stream.slice(0, first), stream.slice(first, second), stream.slice(second)]);
      }
    }
    for (const parts of slicings) {
      const chunks = parts.flatMap(pasteSplitter());
      const pasted = chunks.filter((part) => part.kind === 'paste').map((part) => part.text);
      const typed = chunks.filter((part) => part.kind === 'keys').map((part) => part.text).join('');
      expect([parts, pasted]).toEqual([parts, ['une\ndeux']]);
      // L'ESC déjà parti comme « Échap » est le seul reste possible de la balise.
      expect([parts, typed === 'ab' || typed === 'a\x1bb']).toEqual([parts, true]);
    }
  });

  test('après Échap, un « [ » tapé reste un « [ »', () => {
    const split = pasteSplitter();
    expect(split('\x1b')).toEqual([{ kind: 'keys', text: '\x1b' }]);
    expect(split('[')).toEqual([]);
    expect(split('a')).toEqual([{ kind: 'keys', text: '[a' }]);
  });

  test('un collage trop long est jeté jusqu’à sa balise de fin', () => {
    const split = pasteSplitter();
    const huge = 'x'.repeat(4 * 1024 * 1024 + 1);
    expect(split(`\x1b[200~${huge}`)).toEqual([]);
    expect(split('\nsuite\r\n')).toEqual([]);
    expect(split('encore\r\x1b[20')).toEqual([]);
    expect(split('1~b')).toEqual([{ kind: 'keys', text: 'b' }]);
  });

  test('sans balise de fin, Ctrl-C rend toujours la main', () => {
    for (const start of ['abc', 'x'.repeat(4 * 1024 * 1024 + 1)]) {
      const split = pasteSplitter();
      split(`\x1b[200~${start}`);
      expect(split('\x03')).toEqual([{ kind: 'keys', text: '\x03' }]);
      expect(split('a')).toEqual([{ kind: 'keys', text: 'a' }]);
    }
  });

  test('la valeur saisie reste masquée', () => {
    const { inner } = open(2);
    withSize(120, 30, () => inner.handlePaste('motdepasse-visible'));
    const text = renderLayout(inner.state, 120, 30).text;
    expect(text).not.toContain('motdepasse-visible');
    expect(text).toContain('••••');
  });
});

describe('TuiApp : la sélection suit le secret', () => {
  test('après une modification, la relecture garde le même secret sélectionné', async () => {
    const inner = internals(new TuiApp(tempHome()));
    const item = (name: string, updated_at: number) => ({ id: name, name, type: 'note', tags: [], updated_at, deleted_at: null });
    let items = [item('a', 3), item('b', 2), item('c', 1)];
    Object.assign(inner, {
      client: { status: async () => ({ unlocked: true }), contexts: () => [], list: async () => items, contextName: 'local', isRemote: false },
    });
    inner.state.screen = 'main';
    inner.state.unlocked = true;
    const refresh = () => (inner as unknown as { refresh(): Promise<void> }).refresh();

    await refresh();
    inner.state.sel = 2;
    // « c » vient d'être modifié : la liste, triée par date, le remonte en tête.
    items = [item('c', 4), item('a', 3), item('b', 2)];
    await refresh();
    expect(inner.state.sel).toBe(0);
  });
});

describe('TuiApp : écrans des coffres, des appareils et des demandes', () => {
  const coffre = { name: 'local', target: 'local', fingerprint: '—', default: true, current: true, remote: false };

  test('depuis les coffres, les lettres des onglets mènent aux onglets', () => {
    for (const [key, screen] of [['t', 'tokens'], ['s', 'settings'], ['?', 'help']] as const) {
      const app = new TuiApp(tempHome());
      const inner = internals(app);
      inner.state.unlocked = true;
      inner.state.screen = 'contexts';
      inner.state.contexts = [coffre];
      withSize(120, 30, () => inner.handleKey(key));
      expect(inner.state.screen as string).toBe(screen);
    }
  });

  test('Entrée sur un appareil propose de le révoquer, comme l’annonce la barre', () => {
    const app = new TuiApp(tempHome());
    const inner = internals(app);
    inner.state.unlocked = true;
    inner.state.screen = 'clients';
    inner.state.clients = [{ id: 'abc', label: 'portable', fingerprint: null, paired_at: 0, last_seen_at: null }];
    withSize(120, 30, () => inner.handleKey('enter'));
    expect(inner.state.modal?.kind).toBe('confirm');
  });

  test('une demande repoussée puis traitée ailleurs n’empêche pas la suivante de s’ouvrir', async () => {
    const app = new TuiApp(tempHome());
    const inner = internals(app) as Internals & {
      dismissedRequests: Set<string>;
      client: unknown;
      refreshStatus(): Promise<void>;
    };
    inner.state.unlocked = true;
    inner.dismissedRequests.add('ancienne');
    const request = {
      id: 'nouvelle', kind: 'item', target: 'openai', reason: 'test', requester: 'agent',
      created_at: Date.now(), expires_at: Date.now() + 600_000, status: 'pending', decided_at: null,
      token: null, matches: 1, sensitive: [], digest: 'empreinte',
    };
    inner.client = {
      status: async () => ({ running: true, unlocked: true, pending_requests: 1 }),
      requests: async () => [request],
      proposals: async () => [],
    };

    await inner.refreshStatus();
    await Bun.sleep(0);

    expect(inner.state.modal?.kind).toBe('request');
    expect(inner.dismissedRequests.size).toBe(0);
  });

  test('après « plus tard », la demande suivante s’ouvre sans attendre', async () => {
    const app = new TuiApp(tempHome());
    const inner = internals(app) as Internals & {
      client: unknown;
      refreshStatus(): Promise<void>;
    };
    inner.state.unlocked = true;
    const request = (id: string) => ({
      id, kind: 'item', target: 'openai', reason: 'test', requester: 'agent',
      created_at: Date.now(), expires_at: Date.now() + 600_000, status: 'pending', decided_at: null,
      token: null, matches: 1, sensitive: [], digest: 'empreinte',
    });
    inner.client = {
      status: async () => ({ running: true, unlocked: true, pending_requests: 2 }),
      // La plus récente d'abord, comme le coffre.
      requests: async () => [request('seconde'), request('premiere')],
      proposals: async () => [],
    };
    const opened = async (): Promise<string | undefined> => {
      await inner.refreshStatus();
      await Bun.sleep(0);
      return inner.state.modal?.kind === 'request' ? inner.state.modal.request.id : undefined;
    };

    expect(await opened()).toBe('premiere');
    withSize(120, 30, () => inner.handleKey('esc'));
    expect(await opened()).toBe('seconde');
  });
});

describe('TuiApp : fiche et liste', () => {
  const summary = { id: 'a', name: 'cle', type: 'note', tags: [], updated_at: 0, deleted_at: null };

  test('PgDn et PgUp font défiler la fiche sans changer de secret', () => {
    const app = new TuiApp(tempHome());
    const inner = internals(app);
    inner.state.unlocked = true;
    inner.state.screen = 'detail';
    inner.state.revealed = true;
    inner.state.detail = { ...summary, username: null, url: null, notes: null, created_at: 0, value: 'x\n'.repeat(80) };
    withSize(80, 24, () => {
      inner.handleKey('pgdown');
      expect(inner.state.detailScroll).toBeGreaterThan(0);
      inner.handleKey('pgup');
    });
    expect(inner.state.detailScroll).toBe(0);
    expect(inner.state.detail?.name).toBe('cle');
  });

  test('une lecture qui échoue le dit, au lieu d’un coffre vide', async () => {
    const app = new TuiApp(tempHome());
    const inner = internals(app) as Internals & { client: unknown; refresh(): Promise<void> };
    inner.client = {
      status: async () => ({ running: true, unlocked: true }),
      contexts: () => [],
      contextName: 'vps',
      isRemote: true,
      list: async () => {
        throw new Error('ssh coupé');
      },
    };
    await expect(inner.refresh()).rejects.toThrow('ssh coupé');
    expect(inner.state.list).toBe('failed');

    // « r pour réessayer » vaut aussi dans la corbeille, où « r » restaure d’habitude.
    let reads = 0;
    (inner.client as { list: () => Promise<unknown[]> }).list = async () => {
      reads += 1;
      return [];
    };
    inner.state.folder = 'trash';
    withSize(120, 30, () => inner.handleKey('r'));
    await Bun.sleep(0);
    expect(reads).toBeGreaterThan(0);
    expect(inner.state.list as string).toBe('ready');
  });
});
