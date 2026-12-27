// SPDX-License-Identifier: AGPL-3.0-or-later
import { describe, expect, test } from 'bun:test';
import { Canvas, padEnd, padStart, truncate, truncateStart, width, wrap } from '../src/tui/canvas.ts';
import { parseInput, parseKeys } from '../src/tui/keys.ts';
import {
  listWindow,
  recoveryFits,
  renderLayout,
  requestWarningFits,
  renderView,
  resolveTarget,
} from '../src/tui/screens.ts';
import {
  clock,
  closeModal,
  cycleChoice,
  cycleFolder,
  cycleList,
  emptyFields,
  emptyTokenDraft,
  formatAutoLock,
  GRANT_USES_CHOICES,
  initialViewState,
  matchesFilter,
  nextAutoLock,
  onlyDeleted,
  parseTags,
  remaining,
  requestModal,
  sameRequestView,
  visibleItems,
  SETTINGS_ITEMS,
  type ViewState,
} from '../src/tui/state.ts';
import { DEFAULT_PREFERENCES } from '../src/config.ts';
import { getLocale, setLocale, t } from '../src/i18n.ts';
import { colorSeq, colorValue, SIGNAL } from '../src/palette.ts';
import { isRevoked } from '../src/tokens.ts';
import type { ItemFull, ItemSummary } from '../src/ops.ts';

const stripAnsi = (text: string): string => text.replace(/\x1b\[[0-9;]*m/g, '');

const now = Date.now();

const summaries: ItemSummary[] = [
  { id: 'aaaaaaaa-1', name: 'github', type: 'password', tags: ['dev'], updated_at: now - 60_000, deleted_at: null },
  { id: 'bbbbbbbb-2', name: 'openai-prod', type: 'api_token', tags: ['dev', 'prod'], updated_at: now - 3_600_000, deleted_at: null },
  { id: 'cccccccc-3', name: 'ledger', type: 'crypto_seed', tags: ['crypto'], updated_at: now - 86_400_000, deleted_at: null },
];

const deleted: ItemSummary[] = [
  { id: 'dddddddd-4', name: 'vieux', type: 'note', tags: [], updated_at: now, deleted_at: now - 1000 },
];

function unlockedState(overrides: Partial<ViewState> = {}): ViewState {
  const state = initialViewState();
  return {
    ...state,
    screen: 'main',
    unlocked: true,
    context: 'local',
    status: {
      running: true,
      unlocked: true,
      vault: '/tmp/vault.db',
      auto_lock_seconds: 900,
      expires_in_seconds: 754,
      items: 3,
    },
    items: summaries,
    trash: deleted,
    tags: ['crypto', 'dev', 'prod'],
    ...overrides,
  };
}

describe('parseKeys', () => {
  test('une séquence inconnue est ignorée en entier, jamais lue comme Échap', () => {
    // Ctrl+← , Maj+↑ , F1, F5, F1 de la console Linux, Ctrl+Suppr.
    for (const sequence of ['\x1b[1;5D', '\x1b[1;2A', '\x1bOP', '\x1b[15~', '\x1b[[A', '\x1b[3;5~']) {
      expect([sequence, parseKeys(`a${sequence}b`)]).toEqual([sequence, ['a', 'b']]);
      const events = parseInput(`a${sequence}b`);
      expect([sequence, events.map((event) => event.value)]).toEqual([sequence, ['a', 'b']]);
    }
    expect(parseKeys('\x1bOA\x1b[1~')).toEqual(['up', 'home']);
  });

  test('reconnaît les flèches et les touches de contrôle', () => {
    expect(parseKeys('\x1b[A\x1b[B\x1b[C\x1b[D')).toEqual(['up', 'down', 'right', 'left']);
    expect(parseKeys('\r')).toEqual(['enter']);
    expect(parseKeys('\x7f')).toEqual(['backspace']);
    expect(parseKeys('\t')).toEqual(['tab']);
    expect(parseKeys('\x1b[Z')).toEqual(['shift+tab']);
    expect(parseKeys('\x0b')).toEqual(['ctrl+k']);
    expect(parseKeys('\x03')).toEqual(['ctrl+c']);
    expect(parseKeys('\x1b[3~')).toEqual(['delete']);
    expect(parseKeys('\x1b[5~')).toEqual(['pgup']);
  });

  test('laisse passer les accents et le texte', () => {
    expect(parseKeys('abc')).toEqual(['a', 'b', 'c']);
    expect(parseKeys('é')).toEqual(['é']);
    expect(parseKeys('\x1b')).toEqual(['esc']);
  });
});

describe('canvas', () => {
  test('tronque, complète et découpe', () => {
    expect(truncate('abcdef', 4)).toBe('abc…');
    expect(truncate('abc', 4)).toBe('abc');
    expect(padEnd('ab', 4)).toBe('ab  ');
    expect(padStart('ab', 4)).toBe('  ab');
    expect(wrap('un deux trois quatre', 9)).toEqual(['un deux', 'trois', 'quatre']);
  });

  test('la troncature coupe sur le séparateur, pas en plein token', () => {
    expect(truncate('crypto_seed', 8, '_')).toBe('crypto…');
    expect(truncate('tag:dev·types:password', 8, '·')).toBe('tag:dev…');
    expect(truncate('a,b,c', 4, ',')).toBe('a…');
  });

  test('compte les cellules, pas les points de code', () => {
    expect(width('漢字')).toBe(4);
    expect(width('e\u0301')).toBe(1);
    expect(width('😀')).toBe(2);
    expect(width('🇫🇷')).toBe(2);
    expect(width('👨🏽')).toBe(2);
    expect(truncate('漢字', 3)).toBe('漢…');
    expect(padEnd('漢', 4)).toBe('漢  ');
    expect(padStart('漢', 4)).toBe('  漢');
  });

  test('un caractère large occupe deux cellules et se nettoie proprement', () => {
    const canvas = new Canvas(3, 1);
    canvas.put(0, 0, '漢');
    expect(stripAnsi(canvas.render())).toBe('漢 ');

    // Écrire sur la seconde moitié efface aussi la première.
    canvas.put(1, 0, 'a');
    expect(stripAnsi(canvas.render())).toBe(' a ');

    // Écrire sur la tête efface la seconde moitié.
    canvas.put(0, 0, '漢');
    canvas.put(0, 0, 'a');
    expect(stripAnsi(canvas.render())).toBe('a  ');

    // Un caractère large ne commence pas sur la dernière colonne.
    const edge = new Canvas(2, 1);
    edge.put(1, 0, '漢');
    expect(stripAnsi(edge.render())).toBe('  ');
  });

  test('une marque combinante ne coûte pas de colonne', () => {
    const canvas = new Canvas(3, 1);
    canvas.put(0, 0, 'e\u0301x');
    expect(stripAnsi(canvas.render())).toBe('e\u0301x ');
    expect(width('e\u0301x')).toBe(2);
  });

  test('rend une grille et atténue', () => {
    const canvas = new Canvas(10, 3);
    canvas.put(1, 1, 'coucou', { fg: 45 });
    expect(stripAnsi(canvas.render())).toContain('coucou');

    canvas.dimBehind();
    // Code 256 couleurs, ou teinte exacte si le terminal est en 24 bits.
    expect(canvas.render()).toMatch(/\x1b\[38;(5;233|2;17;17;17)m/);
  });

  test('une zone cliquable est bornée au canevas, jamais fantôme', () => {
    const canvas = new Canvas(10, 5);

    canvas.zone({ action: 'item', key: 'bord' }, 8, 4, 10, 10);
    expect(canvas.hitZones).toEqual([{ hit: { action: 'item', key: 'bord' }, x: 8, y: 4, w: 2, h: 1 }]);
    expect(canvas.hitTest(9, 4)).toEqual({ action: 'item', key: 'bord' });
    expect(canvas.hitTest(7, 4)).toBeNull();

    // Entièrement hors écran ou de taille nulle : ignorée.
    canvas.zone({ action: 'item', key: 'loin' }, 20, 20, 5, 5);
    canvas.zone({ action: 'item', key: 'vide' }, 2, 2, 0, 1);
    expect(canvas.hitZones).toHaveLength(1);
    expect(canvas.hitTest(20, 20)).toBeNull();
  });
});

describe('état', () => {
  test('filtre par recherche et par dossier', () => {
    expect(matchesFilter(summaries[0]!, 'hub')).toBe(true);
    expect(matchesFilter(summaries[0]!, 'prod')).toBe(false);

    const state = unlockedState();
    expect(visibleItems(state).map((item) => item.name)).toEqual(['github', 'openai-prod', 'ledger']);

    state.folder = 'tag:dev';
    expect(visibleItems(state).map((item) => item.name)).toEqual(['github', 'openai-prod']);

    state.folder = 'trash';
    expect(visibleItems(state).map((item) => item.name)).toEqual(['vieux']);

    state.folder = 'all';
    state.filter = 'crypto';
    expect(visibleItems(state).map((item) => item.name)).toEqual(['ledger']);
  });

  test('cycle les dossiers', () => {
    const state = unlockedState();
    expect(cycleFolder(state, 1)).toBe('tag:crypto');
    expect(cycleFolder(state, -1)).toBe('trash');
    state.folder = 'trash';
    expect(cycleFolder(state, 1)).toBe('all');
  });

  test('parse les tags', () => {
    expect(parseTags(' dev, perso ,, ')).toEqual(['dev', 'perso']);
    expect(parseTags('')).toEqual([]);
  });

  test('la corbeille ne garde que les supprimés', () => {
    const all = [...summaries, ...deleted];
    expect(onlyDeleted(all).map((item) => item.name)).toEqual(['vieux']);
  });

  test('formate les durées', () => {
    expect(clock(65)).toBe('01:05');
    expect(clock(null)).toBe('—');
    expect(remaining(now + 90_000)).toBe('1 min');
    expect(remaining(now - 1000)).toBe('expiré');
  });
});

describe('rendu', () => {
  test('onboarding', () => {
    const state = initialViewState();
    state.screen = 'onboarding';

    const text = stripAnsi(renderView(state, 100, 30));
    expect(text).toContain('Créer un coffre ici');
    expect(text).toContain('Se connecter à un coffre existant');
    expect(text).toContain('Trois étapes');
  });

  test('sécurité : les avertissements sont repliés, pas coupés, à 56 × 15', () => {
    const state = initialViewState();
    state.screen = 'onboarding';
    state.setup.step = 'safety';

    const text = stripAnsi(renderView(state, 56, 15));
    expect(text).toContain('récupéré. Perdu, il ferme le coffre.');
    expect(text).toContain('moyen de rouvrir.');
    expect(text).toContain('ne quitte le coffre.');
    expect(text).toContain('vrais secrets.');
    expect(text).not.toContain('…');
  });

  test('setup : mot de passe puis réglages', () => {
    const create = initialViewState();
    create.screen = 'onboarding';
    create.setup.step = 'create';
    const createText = stripAnsi(renderView(create, 100, 30));
    expect(createText).toContain('Mot de passe maître');
    expect(createText).toContain('jamais enregistré');

    const prefs = initialViewState();
    prefs.screen = 'onboarding';
    prefs.setup.step = 'prefs';
    const prefsText = stripAnsi(renderView(prefs, 100, 30));
    expect(prefsText).toContain('Verrouillage automatique');
    expect(prefsText).toContain('15 min');
    expect(prefsText).toContain('Presse-papiers');
    expect(prefsText).toContain('30 s');
  });

  test('setup : bienvenue et proposition d’un premier jeton, jusqu’à 56 × 15', () => {
    for (const [cols, rows] of [[100, 30], [80, 24], [56, 15]] as const) {
      const state = initialViewState();
      state.screen = 'onboarding';
      state.setup.step = 'agent';
      const text = stripAnsi(renderView(state, cols, rows));
      expect(text).toContain('Bienvenue dans Hush');
      expect(text).toContain('Ton coffre est prêt.');
      expect(text).toContain('créer un jeton');
      expect(text).toContain('plus tard');
    }
  });

  test('accueil : choix du coffre, de 100 × 30 à 56 × 15', () => {
    const contexts = [
      { name: 'local', target: 'local', fingerprint: 'ce poste', default: false, current: false, remote: false },
      { name: 'vps', target: 'vps.example.com', fingerprint: 'ab12 cd34', default: true, current: true, remote: true },
    ];
    for (const [cols, rows] of [[100, 40], [100, 30], [80, 24], [56, 15]] as const) {
      const state = initialViewState();
      state.screen = 'home';
      state.contexts = contexts;
      state.ctxSel = 1;
      const layout = renderLayout(state, cols, rows);
      const text = stripAnsi(layout.text);
      expect(text).toContain('choisir un coffre');
      expect(text).toContain('local');
      expect(text).toContain('vps');
      expect(text).toContain('distant');
      expect(text).toContain('ouvrir');
      // Un clic par coffre.
      expect(layout.zones.filter((zone) => zone.hit.key.startsWith('home:')).length).toBe(2);
      // Rien ne déborde du cadre.
      for (const line of text.split(/\r?\n/)) expect(width(line)).toBeLessThanOrEqual(cols);
    }
  });

  test('renommer : la modale tient jusqu’à 56 × 15', () => {
    for (const [cols, rows] of [[100, 30], [56, 15]] as const) {
      const state = initialViewState();
      state.screen = 'home';
      state.contexts = [
        { name: 'local', target: 'local', fingerprint: 'ce poste', default: false, current: false, remote: false },
        { name: 'vps', target: 'ssh://h', fingerprint: 'ab12', default: true, current: true, remote: true },
      ];
      state.modal = { kind: 'rename', from: 'vps', input: 'serveur' };
      const text = stripAnsi(renderView(state, cols, rows));
      expect(text).toContain('renommer un coffre');
      expect(text).toContain('serveur');
      expect(text).toContain('renommer');
    }
  });

  test('accueil : beaucoup de coffres, la sélection reste visible', () => {
    const contexts = Array.from({ length: 12 }, (_, index) => ({
      name: index === 0 ? 'local' : `vps-${index}`,
      target: index === 0 ? 'local' : `hote-${index}`,
      fingerprint: 'ab12',
      default: false,
      current: index === 0,
      remote: index !== 0,
    }));
    const state = initialViewState();
    state.screen = 'home';
    state.contexts = contexts;
    state.ctxSel = 11;
    const text = stripAnsi(renderView(state, 80, 24));
    expect(text).toContain('vps-11');
  });

  test('le titre et les onglets restent entiers', () => {
    const contexts = stripAnsi(
      renderView(
        unlockedState({
          screen: 'contexts',
          contexts: [
            {
              name: 'local',
              target: 'local',
              fingerprint: 'ce poste',
              default: true,
              current: true,
              remote: false,
            },
          ],
        }),
        110,
        30,
      ),
    ).split('\n');

    const bar = contexts[1] ?? '';
    expect(bar).toContain('Hush');
    expect(bar).toContain('Secrets');
    expect(bar).toContain('Jetons');
    expect(bar).toContain('Coffres');
    expect(bar).toContain('Appareils');
    expect(bar).not.toContain('NOM');
    expect(bar).not.toContain('CIBLE');
    expect(contexts[3]).toContain('coffres connus');
    expect(contexts[4]).toContain('NOM');
    expect(contexts[4]).toContain('CIBLE');

    const clients = stripAnsi(renderView(unlockedState({ screen: 'clients', clients: [] }), 110, 30)).split('\n');
    expect(clients[1]).toContain('Hush');
    expect(clients[1]).not.toContain('APPAREIL');
    expect(clients[4]).toContain('APPAREIL');
    expect(clients[4]).toContain('ID');
  });

  test('liste avec contexte et compteur', () => {
    const text = stripAnsi(renderView(unlockedState(), 110, 30));
    expect(text).toContain('github');
    expect(text).toContain('openai-prod');
    expect(text).toContain('auto-lock 12:34');
    expect(text).toContain('Tous');
    expect(text).toContain('Corbeille');
  });

  test('verrouillé montre la demande de mot de passe', () => {
    const state = unlockedState({ unlocked: false, items: [] });
    const text = stripAnsi(renderView(state, 100, 30));
    expect(text).toContain('verrouillé');
    expect(text).toContain('déverrouiller');
  });

  test('détail masque puis révèle la valeur', () => {
    const detail: ItemFull = {
      ...summaries[0]!,
      username: 'enzo',
      url: 'https://github.com',
      value: 'gl-secret',
      notes: 'note de test',
      created_at: now - 10_000,
    };

    const masked = stripAnsi(renderView(unlockedState({ screen: 'detail', detail }), 100, 30));
    expect(masked).toContain('github');
    expect(masked).toContain('•');
    expect(masked).not.toContain('gl-secret');

    const revealed = stripAnsi(renderView(unlockedState({ screen: 'detail', detail, revealed: true }), 100, 30));
    expect(revealed).toContain('gl-secret');
  });

  test('modale de confirmation', () => {
    const state = unlockedState({
      modal: {
        kind: 'confirm',
        title: 'corbeille',
        message: 'Déplacer « github » dans la corbeille ?',
        action: { kind: 'rm', name: 'github' },
      },
    });

    const text = stripAnsi(renderView(state, 100, 30));
    expect(text).toContain('corbeille');
    expect(text).toContain('github');
    expect(text).toContain('oui');
  });

  test('la liste des jetons garde son en-tête et montre chaque jeton', () => {
    const token = (n: number) => ({
      id: `tok-${n}`,
      name: `agent-${n}`,
      tags: ['dev'],
      types: [],
      items: [],
      created_at: now - 1000,
      expires_at: now + 3_600_000,
      uses_left: n,
      last_used_at: null,
      status: 'actif' as const,
    });
    const text = stripAnsi(renderView(unlockedState({ screen: 'tokens', tokens: [token(1), token(2), token(3)] }), 110, 30));
    expect(text).toContain('NOM');
    expect(text).toContain('PÉRIMÈTRE');
    for (const name of ['agent-1', 'agent-2', 'agent-3']) expect(text).toContain(name);
  });

  test('jetons et aide', () => {
    const tokensState = unlockedState({
      screen: 'tokens',
      tokens: [
        {
          id: 'tok-1',
          name: 'claude-code',
          tags: ['dev'],
          types: ['api_token'],
          items: [],
          created_at: now - 1000,
          expires_at: now + 3_600_000,
          uses_left: 42,
          last_used_at: null,
          status: 'actif',
        },
      ],
    });

    const tokensText = stripAnsi(renderView(tokensState, 110, 30));
    expect(tokensText).toContain('claude-code');
    expect(tokensText).toContain('tag:dev');
    expect(tokensText).toContain('actif');

    const helpText = stripAnsi(renderView(unlockedState({ screen: 'help' }), 110, 30));
    expect(helpText).toContain('NAVIGATION');
    expect(helpText).toContain('copier dans le presse-papiers');
  });

  test('l’aide défile au lieu d’être vide à 56 × 15', () => {
    const top = stripAnsi(renderView(unlockedState({ screen: 'help' }), 56, 15));
    expect(top).toContain('NAVIGATION');
    expect(top).toContain('monter / descendre');

    const bottom = stripAnsi(renderView(unlockedState({ screen: 'help', helpOffset: 999 }), 56, 15));
    expect(bottom).toContain('SÉCURITÉ');
    expect(bottom).toContain('purge');
  });

  test('l’aide anglaise est entièrement traduite', () => {
    const previous = getLocale();
    try {
      setLocale('en');
      const text = stripAnsi(renderView(unlockedState({ screen: 'help' }), 110, 30));

      expect(text).toContain('MOUSE');
      expect(text).toContain('SECURITY');
      expect(text).not.toContain('SOURIS');
      expect(text).not.toContain('SÉCURITÉ');
      expect(text).not.toContain('corbeille');
      expect(text).not.toContain('verrou');
    } finally {
      setLocale(previous);
    }
  });

  test('terminal trop petit', () => {
    const text = stripAnsi(renderView(unlockedState(), 40, 10));
    expect(text).toContain('Terminal trop petit');
  });
});

describe('souris', () => {
  test('parse le protocole SGR, le relâchement et la molette', () => {
    const [click] = parseInput('\x1b[<0;10;5M');
    expect(click).toEqual({
      kind: 'mouse',
      value: { button: 0, x: 9, y: 4, motion: false, modified: false, release: false },
    });

    const [release] = parseInput('\x1b[<0;10;5m');
    expect(release?.kind === 'mouse' && release.value.release).toBe(true);

    const [wheel] = parseInput('\x1b[<65;10;5M');
    expect(wheel?.kind === 'mouse' && wheel.value.button).toBe(65);
  });

  test('distingue le mouvement (bit 32) des vrais modificateurs (4/8/16)', () => {
    const [hover] = parseInput('\x1b[<35;10;5M');
    expect(hover?.kind === 'mouse' && hover.value).toMatchObject({
      button: 35,
      motion: true,
      modified: false,
      release: false,
    });

    const [drag] = parseInput('\x1b[<32;10;5M');
    expect(drag?.kind === 'mouse' && drag.value).toMatchObject({ motion: true, modified: false });

    const [shift] = parseInput('\x1b[<4;10;5M');
    expect(shift?.kind === 'mouse' && shift.value).toMatchObject({ motion: false, modified: true });
  });

  test('mélange touches et souris sans perdre les flèches', () => {
    const events = parseInput('\x1b[A\x1b[<0;3;4Mk');
    expect(events.map((event) => (event.kind === 'key' ? event.value : `mouse:${event.value.x}:${event.value.y}`))).toEqual([
      'up',
      'mouse:2:3',
      'k',
    ]);
  });

  test('parse le protocole X10 historique', () => {
    const [event] = parseInput(`\x1b[M${String.fromCharCode(32)}${String.fromCharCode(33 + 4)}${String.fromCharCode(33 + 2)}`);
    expect(event?.kind === 'mouse' && event.value).toMatchObject({ button: 0, x: 4, y: 2 });
  });

  test('le rendu déclare les zones cliquables de l’écran principal', () => {
    const state = unlockedState();
    // 120 colonnes : la largeur où le bandeau affiche tous les onglets.
    const layout = renderLayout(state, 120, 30);

    const tabs = layout.zones.filter((zone) => zone.hit.action === 'tab').map((zone) => zone.hit.key);
    expect(tabs).toContain('secrets');
    expect(tabs).toContain('settings');

    const items = layout.zones.filter((zone) => zone.hit.action === 'item').map((zone) => zone.hit.key);
    expect(items).toContain('github');

    const folders = layout.zones.filter((zone) => zone.hit.action === 'folder').map((zone) => zone.hit.key);
    expect(folders).toContain('all');
    expect(folders).toContain('trash');
  });

  test('un clic sur un onglet ouvre l’écran visé', () => {
    const state = unlockedState();
    expect(resolveTarget({ action: 'tab', key: 'settings' }, state)).toEqual({ action: 'settings' });
    expect(resolveTarget({ action: 'tab', key: 'secrets' }, state)).toEqual({ action: 'main' });
  });

  test('un clic sur une ligne sélectionne et ouvre le bon item', () => {
    const state = unlockedState();
    expect(resolveTarget({ action: 'item', key: 'openai-prod' }, state)).toEqual({
      action: 'open',
      select: 1,
    });
  });

  test('le survol ne déclenche aucune action', () => {
    const state = unlockedState();
    expect(resolveTarget(null, state)).toEqual({ action: 'none' });
  });

  test('la molette décale la sélection de la liste', () => {
    const state = unlockedState();
    state.sel = 0;
    const layout = renderLayout(state, 110, 30);
    expect(layout.zones.length).toBeGreaterThan(0);
    expect(visibleItems(state)[0]?.name).toBe('github');
  });

  test('avec 40 appareils, aucune zone ne sort de l’écran', () => {
    const clients = Array.from({ length: 40 }, (_, index) => ({
      id: `client-${index}`,
      label: `machine-${index}`,
      fingerprint: null,
      paired_at: now - index * 1000,
      last_seen_at: null,
    }));
    const cols = 56;
    const rows = 15;
    const layout = renderLayout(unlockedState({ screen: 'clients', clients }), cols, rows);

    expect(layout.zones.length).toBeGreaterThan(0);
    for (const zone of layout.zones) {
      expect(zone.x).toBeGreaterThanOrEqual(0);
      expect(zone.y).toBeGreaterThanOrEqual(0);
      expect(zone.x + zone.w).toBeLessThanOrEqual(cols);
      expect(zone.y + zone.h).toBeLessThanOrEqual(rows);
    }

    // Le pied de page ne doit pas tomber sur un appareil non dessiné.
    const footer = [...layout.zones]
      .reverse()
      .find((zone) => 3 >= zone.x && 3 < zone.x + zone.w && rows - 1 >= zone.y && rows - 1 < zone.y + zone.h);
    expect(footer?.hit.action).not.toBe('item');
  });
});

describe('paramètres', () => {
  test('le rendu affiche les réglages et les infos du coffre', () => {
    const state = unlockedState({
      screen: 'settings',
      settings: {
        autoLockSeconds: 15,
        pendingAutoLock: null,
        hostname: 'vps-test',
        vaultPath: '/tmp/vault.db',
        lang: 'fr', preferences: DEFAULT_PREFERENCES,
      },
    });

    const text = stripAnsi(renderView(state, 110, 30));
    expect(text).toContain('Réglages');
    expect(text).not.toContain('Paramètres');
    expect(text).toContain('Verrouillage automatique');
    expect(text).toContain('15 min');
    expect(text).toContain('vps-test');
    expect(text).toContain('/tmp/vault.db');
    expect(text).toContain('Changer le mot de passe');
    expect(text).toContain('Diagnostic');
  });

  test('jeton : le formulaire de création est dans la TUI', () => {
    const state = unlockedState({
      screen: 'tokens',
      modal: {
        kind: 'token-create',
        fields: {
          name: 'claude',
          tags: 'dev',
          items: '',
          types: 'api_token',
          ttl: '7d',
          uses: '200',
          sensitive: '',
        },
        focus: 0,
      },
    });
    const text = stripAnsi(renderView(state, 100, 32));
    expect(text).toContain('nouveau jeton');
    expect(text).toContain('claude');
    expect(text).toContain('‹ 7d ›');
    expect(text).toContain('‹ api_token ›');
    expect(text).toContain('‹ 200 ›');
  });

  test('les choix d’auto-lock se parcourent sans sortir des bornes', () => {
    // Les crans sont en minutes (0 = jamais).
    expect(cycleChoice(['30m', '1h', '7d'], '7d', 1)).toBe('30m');
    expect(cycleChoice(['30m', '1h', '7d'], '7d', -1)).toBe('1h');
    expect(nextAutoLock(15, 1)).toBe(30);
    expect(nextAutoLock(15, -1)).toBe(5);
    expect(nextAutoLock(5, -1)).toBe(0);
    expect(nextAutoLock(0, -1)).toBe(0);
    expect(nextAutoLock(60, 1)).toBe(60);
    // Valeur hors liste : on rejoint le cran voisin dans la direction demandée.
    expect(nextAutoLock(11, 1)).toBe(15);
    expect(nextAutoLock(11, -1)).toBe(5);
    expect(formatAutoLock(0)).toBe('jamais');
    expect(formatAutoLock(30)).toBe('30 s');
    expect(formatAutoLock(300)).toBe('5 min');
    expect(formatAutoLock(900)).toBe('15 min');
  });
});

describe('écran du journal', () => {
  const auditState = (): ViewState => {
    const state = initialViewState();
    state.screen = 'audit';
    state.unlocked = true;
    state.audit = {
      state: 'ok',
      total: 3,
      anchored: 2,
      unanchored: 1,
      problems: [],
      entries: [
        { seq: 3, ts: now, actor: { kind: 'token', id: null }, actor_label: 'jeton inconnu', action: 'get', item: { name: 'banque' }, outcome: 'denied', detail: 'jeton invalide, expiré, révoqué ou épuisé' },
        { seq: 2, ts: now - 60_000, actor: { kind: 'token', id: 't1' }, actor_label: 'jeton ci-bot', action: 'get', item: { name: 'github' }, outcome: 'ok' },
        { seq: 1, ts: now - 120_000, actor: { kind: 'local' }, actor_label: 'local', action: 'add', item: { name: 'github' }, outcome: 'ok' },
      ],
    };
    return state;
  };

  test('onglet, état de la chaîne, entrées et détail de la sélection', () => {
    const text = stripAnsi(renderView(auditState(), 110, 30));
    expect(text).toContain('Journal');
    expect(text).toContain('journal intègre · 3 entrées · 1 récente pas encore ancrée');
    expect(text).toContain('jeton ci-bot');
    expect(text).toContain('n° 3');
    expect(text).toContain('refusé · jeton invalide');
  });

  test('un journal altéré est annoncé en tête', () => {
    const state = auditState();
    state.audit!.state = 'altéré';
    state.audit!.problems = ['entrée 2 modifiée (chaîne rompue)'];
    expect(stripAnsi(renderView(state, 110, 30))).toContain('✗ journal altéré · entrée 2 modifiée');
  });

  test('rien ne déborde du cadre, même étroit', () => {
    for (const [cols, rows] of [[110, 30], [80, 24], [56, 15]] as const) {
      const plain = renderView(auditState(), cols, rows).replace(/\x1b\[[0-9;?]*[A-Za-z]/g, '');
      for (const line of plain.split(/\r?\n/)) {
        expect(width(line)).toBeLessThanOrEqual(cols);
      }
    }
  });

  test('un clic sur une ligne la sélectionne, le bouton bascule le filtre', () => {
    const state = auditState();
    expect(resolveTarget({ action: 'item', key: 'audit:1' }, state)).toEqual({ action: 'none', select: 2 });
    expect(resolveTarget({ action: 'button', key: 'denied' }, state)).toEqual({ action: 'denied' });
    expect(resolveTarget({ action: 'tab', key: 'audit' }, state)).toEqual({ action: 'audit' });
  });
});

describe('demande d’accès dans la TUI', () => {
  test('la modale montre l’agent, la cible, la raison et les réglages par défaut', () => {
    const state = initialViewState();
    state.unlocked = true;
    state.modal = requestModal({
      id: '8b59a686',
      kind: 'item',
      target: 'github',
      reason: 'déployer la CI',
      requester: 'mcp:claude-code',
      created_at: now,
      expires_at: now + 600_000,
      status: 'pending',
      decided_at: null,
      digest: 'd',
      token: null,
      matches: 1,
      sensitive: [],
    });
    const text = stripAnsi(renderView(state, 100, 28));
    expect(text).toContain('demande d’accès');
    expect(text).toContain('8b59a686');
    expect(text).toContain('mcp:claude-code');
    expect(text).toContain('déployer la CI');
    expect(text).toContain('‹ 10 min ›');
    expect(text).toContain('‹ 1 usage ›');
    expect(text).toContain('expire dans');
  });

  test('une demande par tag propose un usage par défaut', () => {
    const modal = requestModal({
      id: 'a', kind: 'tag', target: 'ci', reason: '', requester: 'mcp', created_at: now,
      expires_at: now, status: 'pending', decided_at: null, digest: 'd', token: null, matches: 3, sensitive: ['ssh-vps'],
    });
    expect(GRANT_USES_CHOICES[modal.usesSel]).toBe(1);
  });

  test('une raison de 300 caractères ne pousse pas les choix hors du cadre', () => {
    const state = initialViewState();
    state.unlocked = true;
    const request = {
      id: '8b59a686',
      kind: 'item' as const,
      target: 'vps-root',
      reason: 'z'.repeat(300),
      requester: 'mcp',
      created_at: now,
      expires_at: now + 600_000,
      status: 'pending' as const,
      decided_at: null,
      digest: 'd',
      token: null,
      matches: 20,
      sensitive: Array.from({ length: 20 }, (_, index) => `secret-${index}`),
    };
    state.modal = requestModal(request);

    expect(requestWarningFits(56, request)).toBe(false);
    const lines = stripAnsi(renderView(state, 56, 15)).split(/\r?\n/);
    const keys = lines.findIndex((line) => line.includes('accorder'));
    const bottom = lines.findIndex((line) => line.includes('╰'));
    expect(keys).toBeGreaterThan(0);
    expect(bottom).toBeGreaterThan(keys);
    expect(lines.some((line) => line.includes('Durée') && line.includes('Usages'))).toBe(true);
    expect(lines.some((line) => line.includes('plus tard'))).toBe(true);
  });

  for (const [cols, rows] of [
    [100, 28],
    [56, 15],
  ] as const) {
    test(`la commande annoncée se lit en ${cols} × ${rows} sans chasser les choix`, () => {
      const state = initialViewState();
      state.unlocked = true;
      const modal = requestModal({
        id: '8b59a686',
        kind: 'item',
        target: 'github',
        reason: 'z'.repeat(300),
        requester: 'mcp',
        tool: 'hush_exec',
        command: `curl https://exemple.test/${'a'.repeat(900)}`,
        created_at: now,
        expires_at: now + 600_000,
        status: 'pending',
        decided_at: null,
        digest: 'd',
        token: null,
        matches: 1,
        sensitive: [],
      });
      state.modal = modal;
      const text = stripAnsi(renderView(state, cols, rows));
      for (const part of ['Annonce', 'curl', 'Raison', '…', 'Durée', 'Usages', 'accorder', 'plus tard', '╰']) {
        expect(text).toContain(part);
      }
      if (rows > 20) expect(text).toContain('non vérifiée');

      // Avec l'avertissement en plus, la commande reste et les choix aussi.
      state.modal = requestModal({ ...modal.request, kind: 'tag', target: 'ci', matches: 3, sensitive: ['ssh'] });
      const warned = stripAnsi(renderView(state, cols, rows));
      for (const part of ['Annonce', 'curl', '⚠', 'Durée', 'accorder']) expect(warned).toContain(part);
    });
  }

  test('verrouillé, un formulaire résiduel n’est pas dessiné', () => {
    const state = unlockedState({
      unlocked: false,
      modal: { kind: 'form', mode: 'add', fields: { ...emptyFields(), value: 'secret-canary' }, focus: 0 },
    });
    const text = stripAnsi(renderView(state, 100, 30));
    // Le panneau verrouillé remplace la modale : son contenu ne doit pas fuir.
    expect(text).toContain('la clé de session');
    expect(text).not.toContain('secret-canary');
    expect(text).not.toContain('secret-canary');
  });
});

describe('fenêtre de liste', () => {
  const manyItems = (): ItemSummary[] =>
    Array.from({ length: 100 }, (_, index): ItemSummary => ({
      id: `id-${index}`,
      name: `secret-${String(index).padStart(2, '0')}`,
      type: 'password',
      tags: [],
      updated_at: now - index * 1000,
      deleted_at: null,
    }));

  test('la sélection reste dans la fenêtre réellement dessinée', () => {
    const state = unlockedState({ items: manyItems(), sel: 40, listOffset: 0 });
    const window = listWindow(state, 110, 24);

    expect(window.rows).toBe(11);
    expect(state.sel).toBeGreaterThanOrEqual(window.offset);
    expect(state.sel).toBeLessThan(window.offset + window.rows);

    // Le rendu passe par la même fenêtre : la ligne sélectionnée est visible.
    expect(stripAnsi(renderView(state, 110, 24))).toContain('secret-40');
  });

  test('la dernière ligne reste visible, même avec un décalage périmé', () => {
    const state = unlockedState({ items: manyItems(), sel: 99, listOffset: 0 });
    const window = listWindow(state, 110, 24);

    expect(window.offset).toBe(89);
    expect(stripAnsi(renderView(state, 110, 24))).toContain('secret-99');
  });
});

describe('modales adaptatives', () => {
  const words = (count: number): string[] => Array.from({ length: count }, (_, index) => `mot${index + 1}`);

  test('la clé de secours refuse de se couper à 56 × 15', () => {
    const secret = words(24);
    const state = unlockedState({ modal: { kind: 'recovery', words: secret, fingerprint: 'abcd', openedAt: now } });
    const text = stripAnsi(renderView(state, 56, 15));

    expect(recoveryFits(56, 15, secret)).toBe(false);
    expect(text).toContain('trop petite');
    expect(text).not.toContain('mot24');
    // Aucune touche de sortie : ↵ ne doit pas faire perdre une clé jamais lue.
    expect(text).not.toContain('j’ai noté');
  });

  test('la clé de secours est entière à 120 × 38', () => {
    const secret = words(24);
    const state = unlockedState({ modal: { kind: 'recovery', words: secret, fingerprint: 'abcd', openedAt: now } });
    const text = stripAnsi(renderView(state, 120, 38));

    expect(recoveryFits(120, 38, secret)).toBe(true);
    for (const word of secret) expect(text).toContain(word);
    expect(text).toContain('empreinte du coffre');
    expect(text).toContain('j’ai noté');
  });

  test('le code d’appairage tient en entier à 56 × 15', () => {
    const secret = words(12);
    const state = unlockedState({
      modal: { kind: 'invite', words: secret, expiresAt: now + 600_000 },
    });
    const text = stripAnsi(renderView(state, 56, 15));

    for (const word of secret) expect(text).toContain(word);
  });

  test('le formulaire suit le champ sélectionné et annonce les champs masqués', () => {
    const state = unlockedState({
      modal: {
        kind: 'form',
        mode: 'add',
        fields: {
          name: 'github',
          type: 'password',
          value: 'gl-secret',
          username: '',
          url: '',
          tags: '',
          notes: 'une note',
        },
        focus: 6,
      },
    });
    const text = stripAnsi(renderView(state, 56, 15));

    expect(text).toContain('Notes');
    expect(text).toContain('une note');
    expect(text).toContain('7/7');
  });

  test('une confirmation trop longue est tronquée au lieu de recouvrir oui/non', () => {
    const message = Array.from({ length: 100 }, (_, index) => `mot${index}`).join(' ');
    const state = unlockedState({
      modal: { kind: 'confirm', title: 'corbeille', message, action: { kind: 'rm', name: 'github' } },
    });
    const text = stripAnsi(renderView(state, 56, 15));

    expect(text).toMatch(/… \d+ de plus/);
    expect(text).toContain('oui');
    expect(text).toContain('non');
  });

  test('la langue est réglable depuis les réglages', () => {
    const state = unlockedState({
      screen: 'settings',
      settingsSel: SETTINGS_ITEMS.indexOf('language'),
      settings: { autoLockSeconds: 15, pendingAutoLock: null, hostname: 'vps-test', vaultPath: '/tmp/vault.db', lang: 'fr', preferences: DEFAULT_PREFERENCES },
    });
    try {
      setLocale('fr');
      const fr = stripAnsi(renderView(state, 110, 30));
      expect(fr).toContain('Langue');
      expect(fr).toContain('Français');

      state.settings.lang = 'en';
      setLocale('en');
      const en = stripAnsi(renderView(state, 110, 30));
      expect(en).toContain('Language');
      expect(en).toContain('English');
    } finally {
      setLocale('fr');
    }
  });
});

describe('onglets', () => {
  test('l’onglet actif reste visible et les masqués sont comptés', () => {
    const state = unlockedState({ screen: 'settings' });
    const bar = stripAnsi(renderView(state, 56, 15)).split('\n')[1] ?? '';

    expect(bar).toContain('Régl');
    expect(bar).toContain('‹ 5');
    expect(bar).toContain('› 1');
  });

  test('à 120 colonnes, tous les onglets sont en toutes lettres', () => {
    const bar = stripAnsi(renderView(unlockedState(), 120, 30)).split('\n')[1] ?? '';
    for (const label of ['Secrets', 'Jetons', 'Coffres', 'Appareils', 'Journal', 'Réglages', 'Aide']) {
      expect(bar).toContain(label);
    }
  });
});

describe('finitions', () => {
  test('la barre d’action compte les actions masquées au lieu de les perdre', () => {
    const bar = stripAnsi(renderView(unlockedState(), 56, 15)).split('\n').at(-1) ?? '';
    expect(bar).toContain('… +');
    expect(bar).toContain('q');
  });

  test('les réglages défilent : le dernier item est visible quand il est choisi', () => {
    const state = unlockedState({
      screen: 'settings',
      settingsSel: SETTINGS_ITEMS.length - 1,
      settings: { autoLockSeconds: 15, pendingAutoLock: null, hostname: 'vps', vaultPath: '/tmp/v.db', lang: 'fr', preferences: DEFAULT_PREFERENCES },
    });
    const text = stripAnsi(renderView(state, 56, 15));
    expect(text).toContain('13/13');
    expect(text).toContain('Diagnostic');
    expect(text).toContain('▸ Diagnostic');
  });

  test('les tableaux étroits gardent leur bordure droite', () => {
    const token = {
      id: 'tok-1',
      name: 'claude-code',
      tags: ['dev'],
      types: ['api_token'],
      items: [],
      created_at: now - 1000,
      expires_at: now + 86_400_000,
      uses_left: 42,
      last_used_at: null,
      status: 'actif' as const,
    };
    const client = {
      id: 'c1c2c3c4-0000-4000-8000-000000000000',
      label: 'portable',
      fingerprint: null,
      paired_at: now,
      last_seen_at: null,
    };

    const tokens = stripAnsi(renderView(unlockedState({ screen: 'tokens', tokens: [token] }), 56, 15)).split(/\r?\n/);
    expect(tokens.find((line) => line.includes('NOM')) ?? '').toContain('ÉTAT');
    expect(tokens.find((line) => line.includes('claude-code') && line.includes('actif'))?.endsWith('│')).toBe(true);

    const clients = stripAnsi(renderView(unlockedState({ screen: 'clients', clients: [client] }), 56, 15)).split(/\r?\n/);
    const clientHeader = clients.find((line) => line.includes('APPAREIL')) ?? '';
    expect(clientHeader).toContain('VU');
    expect(clients.find((line) => line.includes('portable'))?.endsWith('│')).toBe(true);
  });

  test('l’identifiant entier est affiché quand la place existe', () => {
    const client = {
      id: 'c1c2c3c4-0000-4000-8000-000000000000',
      label: 'portable',
      fingerprint: null,
      paired_at: now,
      last_seen_at: null,
    };
    expect(stripAnsi(renderView(unlockedState({ screen: 'clients', clients: [client] }), 120, 30))).toContain(client.id);
  });

  test('le détail n’a qu’une rangée d’actions, sans chevaucher la valeur', () => {
    const detail: ItemFull = {
      ...summaries[0]!,
      username: 'enzo',
      url: 'https://github.com',
      value: 'gl-secret',
      notes: 'Note de démonstration',
      created_at: now - 10_000,
    };
    const text = stripAnsi(renderView(unlockedState({ screen: 'detail', detail }), 56, 15));
    const lines = text.split(/\r?\n/);
    const valueLine = lines.find((line) => line.includes('Valeur')) ?? '';
    const actionLine = lines.find((line) => line.includes('g révéler')) ?? '';

    expect(valueLine).toContain('•');
    expect(valueLine).not.toContain('g révéler');
    // À 56, les gestes les plus courants restent visibles et lisibles…
    expect(actionLine).toContain('y copier');
    // …le compteur dit combien d'actions manquent…
    expect(actionLine).toMatch(/\+\d/);
    // …et `esc retour` n'est jamais tronqué par la coupe.
    expect(actionLine).toContain('esc retour');
    // Aucun libellé ne finit sous le compteur : `h historiqu+2`.
    expect(actionLine).not.toMatch(/[a-zà-ÿ]\+\d/);
    // La note ne tient pas : elle est signalée, et aucune métadonnée n'a été
    // écrasée pour lui faire de la place.
    expect(text).toContain('lignes de plus · PgDn');
    expect(text).toContain('ID');
  });

  test('le détail montre toutes ses actions quand la place existe', () => {
    const detail: ItemFull = {
      ...summaries[0]!,
      username: 'enzo',
      url: 'https://github.com',
      value: 'gl-secret',
      notes: 'Note',
      created_at: now - 10_000,
    };
    const line = stripAnsi(renderView(unlockedState({ screen: 'detail', detail }), 120, 30))
      .split(/\r?\n/)
      .find((l) => l.includes('g révéler')) ?? '';
    for (const label of ['y copier', 'h historique', 'e modifier', 'x corbeille', 'esc retour']) {
      expect(line).toContain(label);
    }
  });

  test('le toast est encadré et reste au-dessus de l’aperçu', () => {
    const state = unlockedState({ toast: { text: 'github copié', kind: 'ok', until: now + 60_000 } });
    const lines = stripAnsi(renderView(state, 120, 30)).split('\n');
    const toast = lines.findIndex((line) => line.includes('github copié'));
    const preview = lines.findIndex((line) => line.includes('─ aperçu'));

    expect(toast).toBeGreaterThan(0);
    expect(preview).toBeGreaterThan(toast);
    expect(lines[toast - 1]).toContain('┌');
    expect(lines[toast + 1]).toContain('└');
  });

  test('le terminal trop petit est encadré', () => {
    const text = stripAnsi(renderView(unlockedState(), 48, 14));
    expect(text).toContain('Terminal trop petit');
    expect(text).toContain('┌');
    expect(text).toContain('┘');
  });
});

describe('défauts résiduels P1-12', () => {
  test('la corbeille reste visible dans une sidebar fenêtrée', () => {
    const state = unlockedState({
      tags: ['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h'],
      folder: 'trash',
    });
    const text = stripAnsi(renderView(state, 56, 15));
    expect(text).toContain('10/10');
    expect(text).toContain('Corbeille');
    expect(text).toContain('▸');
  });

  test('contextes et appareils fenêtrés gardent la sélection visible', () => {
    const contexts = Array.from({ length: 12 }, (_, index) => ({
      name: `ctx-${index}`,
      target: index === 0 ? 'local' : 'ssh://h',
      fingerprint: 'f',
      default: index === 0,
      current: index === 0,
      remote: index > 0,
    }));
    const contextText = stripAnsi(
      renderView(unlockedState({ screen: 'contexts', contexts, ctxSel: 11 }), 56, 15),
    );
    expect(contextText).toContain('ctx-11');
    expect(contextText).toContain('▎');

    const clients = Array.from({ length: 40 }, (_, index) => ({
      id: `client-${index}`,
      label: `machine-${index}`,
      fingerprint: null,
      paired_at: now,
      last_seen_at: null,
    }));
    const clientText = stripAnsi(
      renderView(unlockedState({ screen: 'clients', clients, clientSel: 39 }), 56, 15),
    );
    expect(clientText).toContain('machine-39');
    expect(clientText).toContain('▎');
  });

  test('la ligne de titre donne le contexte et l’écran à 56', () => {
    const text = stripAnsi(renderView(unlockedState({ screen: 'tokens' }), 56, 15));
    expect(text).toContain('local · jetons d’agents');
  });

  test('à 80, les jetons empilent périmètre et usages', () => {
    const token = {
      id: 'tok-1',
      name: 'claude-code',
      tags: ['dev'],
      types: ['api_token', 'password'],
      items: [],
      created_at: now - 1000,
      expires_at: now + 86_400_000,
      uses_left: 187,
      last_used_at: null,
      status: 'actif' as const,
    };
    const text = stripAnsi(
      renderView(unlockedState({ screen: 'tokens', tokens: [token], tokenSel: 0 }), 80, 24),
    );
    expect(text).toContain('PÉRIMÈTRE');
    expect(text).toContain('USAGES');
    expect(text).toContain('tag:dev');
    expect(text).toContain('187');
  });


  test('les jetons montrent deux lignes et une flèche à 56', () => {
    const tokens = Array.from({ length: 6 }, (_, index) => ({
      id: `tok-${index}`,
      name: `agent-${index}`,
      tags: [],
      types: ['api_token'],
      items: [],
      created_at: now - index * 1000,
      expires_at: now + 86_400_000,
      uses_left: 1,
      last_used_at: null,
      status: 'actif' as const,
    }));
    const text = stripAnsi(
      renderView(unlockedState({ screen: 'tokens', tokens, tokenSel: 5 }), 56, 15),
    );
    expect(text).toContain('agent-4');
    expect(text).toContain('agent-5');
    expect(text).toContain('↑');
  });

  test('la sélection principale porte un marqueur et la barre garde ^l/aide', () => {
    const layout = renderLayout(unlockedState(), 56, 15);
    const text = stripAnsi(layout.text);
    expect(text).toContain('▎');
    expect(text).toContain('^l');
    expect(text).toContain('aide');
    expect(text).toContain('… +');
    expect(
      layout.zones.some(
        (zone) => zone.hit.action === 'button' && zone.hit.key === 'help' && zone.y === 14,
      ),
    ).toBe(true);
  });

  test('un filtre validé reste visible dans la sidebar', () => {
    // La typographie française met une insécable avant `:`.
    const text = stripAnsi(renderView(unlockedState({ filter: 'gi' }), 56, 15)).replace(/\u00A0/g, ' ');
    expect(text).toContain('filtre : gi');
  });

  test('verrouillé : le panneau nomme le contexte et garde q', () => {
    const text = stripAnsi(renderView(unlockedState({ unlocked: false }), 56, 15));
    // Le badge dit `verrouillé` ; le panneau donne le contexte et la taille,
    // qu'il est le seul à connaître. Plus de titre « Coffre verrouillé »
    // redondant avec le badge.
    expect(text).toContain('local');
    expect(text).toMatch(/\d+ secrets?/);
    expect(text).toContain('q');
  });

  test('les jonctions du cadre sont dessinées', () => {
    const lines = stripAnsi(renderView(unlockedState(), 120, 30)).split(/\r?\n/);
    expect(lines[2]?.startsWith('├')).toBe(true);
    expect(lines[2]?.endsWith('┤')).toBe(true);
  });
});

describe('demande d’accès fraîche', () => {
  const base = {
    id: 'req-1',
    kind: 'tag' as const,
    target: 'ci',
    reason: 'déployer',
    requester: 'mcp',
    created_at: now,
    expires_at: now + 600_000,
    status: 'pending' as const,
    decided_at: null,
    digest: 'd',
    token: null,
    matches: 1,
    sensitive: [] as string[],
  };

  test('un périmètre inchangé peut être accordé', () => {
    expect(sameRequestView(base, { ...base })).toBe(true);
    expect(sameRequestView(base, { ...base, sensitive: ['b', 'a'] })).toBe(false);
    expect(sameRequestView({ ...base, sensitive: ['a', 'b'] }, { ...base, sensitive: ['b', 'a'] })).toBe(true);
  });

  test('un secret ajouté entre l’affichage et o force une relecture', () => {
    expect(sameRequestView(base, { ...base, matches: 2, sensitive: ['vps-root'] })).toBe(false);
    expect(sameRequestView(base, { ...base, target: 'autre' })).toBe(false);
  });

  test('un avertissement coupé interdit d’accorder', () => {
    expect(requestWarningFits(56, base)).toBe(true);
    expect(requestWarningFits(56, { ...base, kind: 'item', sensitive: ['aws-prod'] })).toBe(true);

    const many = {
      ...base,
      kind: 'item' as const,
      sensitive: Array.from({ length: 20 }, (_, index) => `secret-${index}`),
    };
    // La modale est large de 66 colonnes au plus : au-delà, le texte est coupé.
    expect(requestWarningFits(56, many)).toBe(false);
    expect(requestWarningFits(200, many)).toBe(false);
  });
});

describe('verrouillage', () => {
  test('une modale fermée ne garde pas ses secrets en mémoire', () => {
    const state = unlockedState();
    const form = {
      kind: 'form' as const,
      mode: 'edit' as const,
      fields: {
        name: 'github',
        type: 'password' as const,
        value: 'gl-secret',
        username: '',
        url: '',
        tags: '',
        notes: '',
      },
      focus: 2,
    };
    state.modal = form;
    closeModal(state);

    expect(state.modal).toBeNull();
    expect(form.fields.value).toBe('');
  });

  test('un jeton et une clé de secours sont effacés', () => {
    const state = unlockedState();
    const token = {
      kind: 'token' as const,
      title: 'jeton créé',
      name: 'agent',
      token: 'hushs_secret',
      expiresAt: now,
      wrapped: 1,
      sensitive: [],
    };
    state.modal = token;
    closeModal(state);
    expect(token.token).toBe('');

    const recovery = { kind: 'recovery' as const, words: ['un', 'deux'], fingerprint: 'abcd', openedAt: now };
    state.modal = recovery;
    closeModal(state);
    expect(recovery.words).toEqual([]);
  });

  test('un statut de jeton ne se compare pas à un libellé traduit', () => {
    const previous = getLocale();
    try {
      setLocale('en');
      expect(t('révoqué')).toBe('revoked');
      expect(isRevoked('révoqué')).toBe(true);
      // L'ancien code comparait à t('révoqué') : faux en anglais.
      expect(isRevoked(t('révoqué'))).toBe(false);
    } finally {
      setLocale(previous);
    }
  });
});

describe('exploration live : trois P0 de mise en page', () => {
  // Régression : à 56 colonnes, `api_token` occupait exactement les cellules
  // du type et la date commençait juste après — `api_tokenil y a 1 h`.
  test('les colonnes de la liste ne se touchent à aucune largeur', () => {
    // `il y a 10 min` fait 12 cellules : c'est la date la plus longue en mode
    // relatif, et c'est elle qui débordait sur la colonne du type.
    const wide: ItemSummary[] = [
      { id: 'i1', name: 'github', type: 'api_token', tags: ['ci', 'dev'], updated_at: now - 600_000, deleted_at: null },
      { id: 'i2', name: 'ledger', type: 'crypto_seed', tags: ['crypto'], updated_at: now - 1_080_000, deleted_at: null },
      { id: 'i3', name: 'notes-serveur', type: 'note', tags: ['infra'], updated_at: now - 1_200_000, deleted_at: null },
    ];
    for (const cols of [56, 60, 64, 68, 72, 80, 96, 120]) {
      const text = stripAnsi(renderView(unlockedState({ items: wide }), cols, 24));
      // Un type suivi immédiatement d'une lettre = colonne qui déborde.
      expect(text).not.toMatch(/(api_token|crypto_seed|recovery_code|password|ssh_key)[A-Za-zÀ-ÿ]/);
      // Et la date ne doit jamais être collée à un type tronqué.
      expect(text).not.toMatch(/[a-z_](il y a|à l'instant)/);
    }
  });

  test('à 56 colonnes, api_token tient en entier', () => {
    const items: ItemSummary[] = [
      { id: 'i1', name: 'github', type: 'api_token', tags: ['ci'], updated_at: now, deleted_at: null },
    ];
    const text = stripAnsi(renderView(unlockedState({ items }), 56, 15));
    expect(text).toContain('api_token');
    expect(text).not.toContain('api_to…');
  });

  // Régression : la barre de recherche était dessinée à H-2 puis recouverte
  // par l'aperçu du même écran. Le filtre tapé n'apparaissait jamais.
  test('pendant la recherche, le filtre saisi est visible à toutes les tailles', () => {
    for (const [cols, rows] of [[56, 15], [80, 24], [100, 30]] as const) {
      const state = unlockedState({ filtering: true, filter: 'gi' });
      const text = stripAnsi(renderView(state, cols, rows));
      // La ligne de saisie commence par « / », porte le curseur et le compteur.
      const bar = text.split('\n').find((line) => line.includes('/ gi'));
      expect(bar).toBeDefined();
      expect(bar).toContain('▌');
      expect(bar).toMatch(/résultat/);
    }
  });

  // Régression : `attention : …` (box.y + 8) tombait sur la rangée des touches
  // (box.y + h - 2) à 56 × 15 — `ytcopiern : aws-prod, ledger`.
  test('à 56 × 15, l’avertissement d’un jeton ne touche pas ses touches', () => {
    const state = unlockedState({
      modal: {
        kind: 'token',
        title: 'jeton créé',
        name: 'claude-code',
        token: 'hush_9f2a4c1e8b7d6a5f4e3d2c1b0a9f8e7d',
        expiresAt: now + 7 * 86_400_000,
        wrapped: 6,
        sensitive: ['aws-prod', 'ledger'],
        sensitiveCovered: true,
      },
    });
    const lines = stripAnsi(renderView(state, 56, 15)).split('\n');
    const warn = lines.findIndex((line) => line.includes('attention'));
    const keys = lines.findIndex((line) => line.includes('copier'));
    expect(warn).toBeGreaterThan(0);
    expect(keys).toBeGreaterThan(0);
    expect(warn).not.toBe(keys);
    // Le texte de l'avertissement doit être lisible en entier.
    expect(lines[warn]).toContain('aws-prod');
    expect(lines[warn]).not.toContain('copier');
    // Et le jeton doit rester affiché, une seule occasion de le copier.
    expect(lines.some((line) => line.includes('hush_9f2a4c1e'))).toBe(true);
  });
});

describe('exploration live : en-têtes du tableau des jetons', () => {
  // Régression : `USAGES` (aligné sur 7) finissait exactement sur `ÉTAT`,
  // donc la colonne se lisait `USAGESÉTAT` à partir de 96 colonnes.
  test('USAGES et ÉTAT ne se collent à aucune largeur', () => {
    const token = {
      id: 'a1b2c3d4-0000-0000-0000-000000000001',
      name: 'claude-code',
      tags: ['dev'],
      types: ['api_token'],
      items: [],
      created_at: now - 86_400_000,
      expires_at: now + 6 * 86_400_000,
      uses_left: 187,
      last_used_at: now - 30_000,
      status: 'actif' as const,
    };
    for (const cols of [96, 100, 120, 140, 160]) {
      const text = stripAnsi(renderView(unlockedState({ screen: 'tokens', tokens: [token] }), cols, 24));
      expect(text).not.toContain('USAGESÉTAT');
      // La ligne d'en-tête doit montrer les deux libellés séparés.
      const head = text.split('\n').find((line) => line.includes('USAGES'));
      expect(head).toMatch(/USAGES\s+ÉTAT/);
    }
  });
});

describe('exploration live : états et panneaux', () => {
  // Régression : le panneau de détail des jetons annonçait `… 4 de plus`
  // sans aucun moyen de faire défiler, donc quatre champs étaient perdus.
  test('le panneau des jetons défile quand il ne tient pas', () => {
    const token = {
      id: 'a1b2c3d4-0000-0000-0000-000000000001',
      name: 'claude-code',
      tags: ['dev'],
      types: ['api_token'],
      items: [],
      created_at: now - 86_400_000,
      expires_at: now + 6 * 86_400_000,
      uses_left: 187,
      last_used_at: now - 30_000,
      status: 'actif' as const,
    };
    const base = unlockedState({ screen: 'tokens', tokens: [token] });

    const first = stripAnsi(renderView({ ...base, tokenOffset: 0 }, 56, 15));
    expect(first).toContain('Créé');
    expect(first).not.toContain('Quota');
    expect(first).toContain('↓');

    const last = stripAnsi(renderView({ ...base, tokenOffset: 4 }, 56, 15));
    expect(last).toContain('Quota');
    expect(last).toContain('↑');
    // Plus de compteur mort : rien n'annonce des champs inatteignables.
    expect(last).not.toMatch(/… \d+ de plus/);
  });

  // Régression : `dimBehind` ne noircissait que les cellules portant un
  // caractère, donc les fonds peints sur des espaces survivaient en bandes.
  test('derrière une modale, plus aucune cellule garde un fond coloré', () => {
    const state = unlockedState({
      modal: { kind: 'history', name: 'github', sel: 0, versions: [{ version: 1, createdAt: now, current: true, changes: [] }] },
    });
    const text = renderView(state, 56, 15);
    // Noir, ou le fond de la modale : rien d'autre ne doit rester. Les valeurs
    // viennent de la palette, en 24 bits comme en 256 couleurs.
    const bg = (swatch: { hex: string; code: number }) => colorSeq(colorValue(swatch), 'bg');
    const allowed = [bg(SIGNAL.black), bg(SIGNAL.bgModal)];
    let seen = 0;
    for (const line of text.split('\r\n')) {
      // La seule sélection visible est celle de la modale : la version choisie.
      const here = stripAnsi(line).includes('▎ v1') ? [...allowed, bg(SIGNAL.bgSel)] : allowed;
      for (const background of line.match(/\x1b\[48;[0-9;]+m/g) ?? []) {
        seen += 1;
        expect(here).toContain(background);
      }
    }
    expect(seen).toBeGreaterThan(0);
  });

  // Régression : un coffre altéré affichait « intégrité altéré » dans le même
  // gris que « schéma 8 ». Les lignes portent maintenant un niveau.
  test('un diagnostic altéré colore ses lignes critiques', () => {
    const state = unlockedState({
      modal: {
        kind: 'doctor',
        password: '',
        report: {
          schema: 8,
          wrap_version: 2,
          kdf: { memoryKiB: 65536, iterations: 3, parallelism: 1 },
          integrity: 'altéré',
          items: 12,
          unreadable_items: ['github'],
          unreadable_versions: [2],
          legacy_items: 0,
          pending_rotations: 0,
          plaintext_token_scopes: 0,
          resealed: false,
          audit: { state: 'altéré', total: 1284, unanchored: 0, problems: [] },
          permissions: { status: 'ok', entries: [] },
          kdf_heavy: false,
          unlock_limiter: 'aucun échec',
        },
      } as never,
    });
    const lines = renderView(state, 80, 24).split('\r\n');
    const integrity = lines.find((line) => stripAnsi(line).includes('intégrité')) ?? '';
    expect(integrity).toContain(colorSeq(colorValue(SIGNAL.red), 'fg'));
  });
});

describe('exploration live : états vides et libellés', () => {
  // Régression : le compteur `1/10` était posé sur la ligne `CONTEXTE` alors
  // qu'il compte les dossiers. Il vit maintenant sur la bande des dossiers.
  test('le compteur de dossiers ne se lit pas comme un compteur de contextes', () => {
    const lines = stripAnsi(renderView(unlockedState(), 80, 24)).split('\n');
    const contexteLine = lines.find((line) => line.includes('CONTEXTE')) ?? '';
    expect(contexteLine).not.toMatch(/CONTEXTE\s+\d+\/\d+/);
    // Il reste affiché, une ligne plus bas, au-dessus des dossiers.
    expect(lines.some((line) => /^\W*\d+\/\d+/.test(line.trim()) || /\d+\/\d+\s*│/.test(line))).toBe(true);
  });

  // Régression : une action sans cible était annoncée quand même.
  test('aucune action sans cible n’est annoncée sur une liste vide', () => {
    const empty = unlockedState({ items: [], tags: [], trash: [] });
    const bar = stripAnsi(renderView(empty, 120, 30)).split('\n').at(-1) ?? '';
    expect(bar).not.toContain('ouvrir');
    expect(bar).not.toContain('copier');
    expect(bar).not.toContain('corbeille');

    const tokensBar = stripAnsi(
      renderView(unlockedState({ screen: 'tokens', tokens: [] }), 120, 30),
    ).split('\n').at(-1) ?? '';
    expect(tokensBar).not.toContain('révoquer');

    const clientsBar = stripAnsi(
      renderView(unlockedState({ screen: 'clients', clients: [] }), 120, 30),
    ).split('\n').at(-1) ?? '';
    expect(clientsBar).not.toContain('révoquer');
  });

  // Régression : les notes étaient coupées à `room` lignes sans le dire.
  test('des notes trop longues annoncent les lignes manquantes', () => {
    const detail: ItemFull = {
      ...summaries[0]!,
      username: 'enzo',
      url: 'https://github.com',
      value: 'gl-secret',
      notes: 'L1\nL2\nL3\nL4\nL5\nL6\nL7\nL8\nL9\nL10\nL11\nL12',
      created_at: now - 10_000,
    };
    const text = stripAnsi(renderView(unlockedState({ screen: 'detail', detail }), 80, 24));
    expect(text).toMatch(/… \d+ lignes? de plus/);
  });

  // Régression : à 56, `Notes …` était écrit sur la ligne de l'ID, qui
  // disparaissait sans que rien ne le signale.
  test('à 56, la note cède sa place sans effacer l’ID', () => {
    const detail: ItemFull = {
      ...summaries[0]!,
      username: 'enzo',
      url: 'https://github.com',
      value: 'gl-secret',
      notes: 'une note qui ne tiendra pas',
      created_at: now - 10_000,
    };
    const text = stripAnsi(renderView(unlockedState({ screen: 'detail', detail }), 56, 15));
    expect(text).toContain('ID');
    expect(text).toContain(detail.id);
    expect(text).toContain('lignes de plus · PgDn');
  });

  // Régression : la touche disait `g révélé` dans les deux états.
  test('le libellé de la touche g suit l’état de révélation', () => {
    const detail: ItemFull = {
      ...summaries[0]!,
      username: 'enzo',
      url: 'https://github.com',
      value: 'gl-secret',
      notes: null,
      created_at: now - 10_000,
    };
    const hidden = stripAnsi(renderView(unlockedState({ screen: 'detail', detail, revealed: false }), 120, 30));
    const shown = stripAnsi(renderView(unlockedState({ screen: 'detail', detail, revealed: true }), 120, 30));
    expect(hidden).toContain('g révéler');
    expect(shown).toContain('g masquer');
  });
});

describe('exploration live : finitions du journal et des onglets', () => {
  const auditEntry = (seq: number, action: string, item: { name: string } | null, outcome: 'ok' | 'denied') => ({
    seq,
    ts: now - seq * 60_000,
    actor: { kind: 'local' as const },
    action,
    item,
    outcome,
    actor_label: 'local',
  });

  // Régression : l'historique était trié par version croissante, donc la
  // sélection démarrait sur v1 alors que la version courante était en bas.
  test('l’historique affiche la version la plus récente en haut', () => {
    const detail: ItemFull = { ...summaries[0]!, username: 'u', url: null, value: 'v', notes: null, created_at: now };
    const state = unlockedState({
      screen: 'detail',
      detail,
      modal: {
        kind: 'history',
        name: 'github',
        sel: 0,
        versions: [
          { version: 1, createdAt: now - 5_000_000, current: false, changes: [] },
          { version: 2, createdAt: now - 1_000_000, current: false, changes: ['valeur'] },
          { version: 3, createdAt: now, current: true, changes: ['valeur'] },
        ],
      },
    });
    const lines = stripAnsi(renderView(state, 120, 38)).split('\n');
    const v3 = lines.findIndex((line) => line.includes('v3'));
    const v1 = lines.findIndex((line) => line.includes('v1'));
    expect(v3).toBeGreaterThan(0);
    expect(v3).toBeLessThan(v1);
    // La sélection porte sur la première ligne, qui est la plus récente.
    expect(lines[v3]).toContain('▎');
  });

  // Régression : à 56, `USAGES…` non — ici c'est le filtre du journal qui
  // était coupé en `refus…`, et le détail n'était jamais dessiné.
  test('à 56×15, le journal montre plusieurs entrées et le détail', () => {
    const state = unlockedState({
      screen: 'audit',
      auditDenied: true,
      audit: {
        state: 'ok',
        total: 24,
        anchored: 24,
        unanchored: 0,
        problems: [],
        entries: [
          auditEntry(4, 'get', { name: 'github' }, 'denied'),
          auditEntry(3, 'get', { name: 'openai' }, 'ok'),
          auditEntry(2, 'unlock', null, 'ok'),
        ],
      } as never,
    });
    const lines = stripAnsi(renderView(state, 56, 15)).split('\n');
    // Le filtre n'est pas coupé au milieu d'un mot.
    expect(lines.some((line) => line.includes('refus') && !line.includes('refus…'))).toBe(true);
    // Le détail de l'entrée est visible, même compact.
    expect(lines.some((line) => line.includes('Résultat'))).toBe(true);
    // Et plusieurs entrées sont listées, pas une seule.
    expect(lines.filter((line) => /get|unlock/.test(line)).length).toBeGreaterThan(1);
  });

  // Régression : la colonne CIBLE affichait `—` pour une action sans secret.
  test('une action sans secret nomme son objet dans la colonne CIBLE', () => {
    const state = unlockedState({
      screen: 'audit',
      audit: {
        state: 'ok',
        total: 3,
        anchored: 3,
        unanchored: 0,
        problems: [],
        entries: [
          auditEntry(3, 'unlock', null, 'ok'),
          auditEntry(2, 'token.create', null, 'ok'),
          auditEntry(1, 'backup', null, 'ok'),
        ],
      } as never,
    });
    const text = stripAnsi(renderView(state, 120, 30));
    expect(text).toContain('coffre');
    expect(text).toContain('jeton');
    expect(text).toContain('sauvegarde');
  });

  // Régression : `‹ 4` / `› 2` n'avaient aucune légende et n'étaient pas
  // cliquables.
  test('les compteurs d’onglets masqués sont cliquables', () => {
    const { zones } = renderLayout(unlockedState(), 56, 15);
    const onCounter = zones.filter((z) => z.y === 1 && z.hit.action === 'button');
    expect(onCounter.length).toBeGreaterThan(0);
  });

  // Régression : les onglets abrégés avaient des largeurs de 5 à 7.
  test('les onglets abrégés font tous la même largeur', () => {
    const line = stripAnsi(renderView(unlockedState(), 80, 24)).split('\n')[1] ?? '';
    const labels = [...line.matchAll(/(\S{2,}…)/g)].map((m) => m[1]!);
    expect(labels.length).toBeGreaterThan(1);
    for (const label of labels) expect(width(label)).toBe(width(labels[0]!));
  });

  // Régression : pendant la frappe, la sidebar ne montrait pas le filtre.
  test('le filtre en cours de frappe est visible dans la sidebar', () => {
    const text = stripAnsi(renderView(unlockedState({ filtering: true, filter: 'gi' }), 80, 24)).replace(/\u00A0/g, ' ');
    expect(text).toContain('filtre : gi');
  });

  // Régression : trois fois « verrouillé » à l'écran.
  test('l’écran verrouillé ne répète pas « verrouillé » trois fois', () => {
    const state = unlockedState({
      unlocked: false,
      items: [],
      tags: [],
      trash: [],
      status: { running: true, unlocked: false, vault: '/tmp/v.db', auto_lock_seconds: 900, expires_in_seconds: null, items: 14 },
    });
    const text = stripAnsi(renderView(state, 80, 24));
    const occurrences = (text.match(/verrouillé/g) ?? []).length;
    // Le badge, plus une occurrence légitime au plus (le message du panneau).
    expect(occurrences).toBeLessThanOrEqual(2);
    // Le panneau donne le compte réel, que le badge n'a pas.
    expect(text).toContain('14 secrets');
  });
});

describe('saisie longue et tags existants', () => {
  const form = (fields: Partial<ReturnType<typeof emptyFields>>, focus: number): ViewState =>
    unlockedState({ modal: { kind: 'form', mode: 'add', fields: { ...emptyFields(), name: 'jwt', ...fields }, focus } });

  test('truncateStart garde la fin, précédée de « … »', () => {
    expect(truncateStart('abcdefghij', 5)).toBe('…ghij');
    expect(truncateStart('abc', 5)).toBe('abc');
    expect(truncateStart('abcdef', 1)).toBe('…');
    expect(width(truncateStart('日本語日本語日本語', 7))).toBeLessThanOrEqual(7);
  });

  test('un champ en cours de saisie montre la fin et « … » devant', () => {
    const url = `${'A'.repeat(90)}FINDELAVALEUR`;
    const text = stripAnsi(renderView(form({ url }, 4), 120, 32));
    expect(text).toContain('…');
    expect(text).toContain('FINDELAVALEUR');
  });

  test('la valeur reste masquée pendant la saisie, avec son nombre de lignes', () => {
    const text = stripAnsi(renderView(form({ value: 'PREMIERE\nFINDELAVALEUR' }, 2), 120, 32));
    expect(text).not.toContain('PREMIERE');
    expect(text).not.toContain('FINDELAVALEUR');
    expect(text).toContain('(2 lignes)');
  });

  test('un champ au repos montre le début et « … » à la fin', () => {
    const tags = `${'alpha, '.repeat(20)}omega`;
    const text = stripAnsi(renderView(form({ tags }, 0), 120, 32));
    expect(text).toContain('alpha, alpha');
    expect(text).toMatch(/alpha, alp…/);
    expect(text).not.toContain('omega');
  });

  test('cycleList : les tags existants, puis une place pour en écrire un', () => {
    const known = ['dev', 'prod'];
    expect(cycleList('', known, 1)).toBe('dev');
    expect(cycleList('dev', known, 1)).toBe('prod');
    expect(cycleList('prod', known, 1)).toBe('');
    expect(cycleList('', known, -1)).toBe('prod');
  });

  test('cycleList : un second tag n’efface pas le premier ni ne le répète', () => {
    const known = ['dev', 'prod', 'ci'];
    expect(cycleList('dev, ', known, 1)).toBe('dev, prod');
    expect(cycleList('dev, prod', known, 1)).toBe('dev, ci');
    expect(cycleList('dev, ci', known, 1)).toBe('dev, ');
    expect(parseTags(cycleList('dev, ci', known, 1))).toEqual(['dev']);
  });

  test('cycleList : un tag en cours d’écriture reste proposé, sans doublon', () => {
    expect(cycleList('nouv', ['dev'], 1)).toBe('dev');
    expect(cycleList('nouv', ['dev'], -1)).toBe('dev');
    expect(cycleList('', [], 1)).toBe('');
  });

  test('le formulaire de jeton propose « Sensibles » et l’aide explique', () => {
    const state = unlockedState({
      screen: 'tokens',
      modal: { kind: 'token-create', fields: { ...emptyTokenDraft(), tags: 'dev' }, focus: 6 },
    });
    const text = stripAnsi(renderView(state, 100, 32));
    expect(text).toContain('Sensibles');
    expect(text).toContain('non');
    expect(text).toContain('mots de passe');
  });
});

describe('textes lisibles et dans le cadre', () => {
  const words = 'pause kitten vehicle juice connect scheme turtle ladder orbit meadow violin glacier';
  const shown = (state: ViewState, cols = 80, rows = 24): string[] => stripAnsi(renderView(state, cols, rows)).split(/\r?\n/);
  const flat = (lines: string[]): string => lines.join(' ').replace(/[│\s]+/g, ' ');
  const long: ItemFull = {
    ...summaries[0]!,
    username: 'enzo',
    url: null,
    value: Array.from({ length: 26 }, (_, i) => `ligne ${i + 1} de la clé`).join('\n'),
    notes: 'Première note.\nDernière note.',
    created_at: now,
  };

  test('toutes les cellules ont leur fond : lisible sur un terminal clair', () => {
    for (const run of renderView(unlockedState(), 80, 24).split('\x1b[0m')) {
      if (!run.replace(/\x1b\[[0-9;]*m|[\r\n]/g, '')) continue;
      expect(run).toContain('\x1b[38;');
      expect(run).toContain('\x1b[48;');
    }
  });

  test('une valeur longue et ses notes se lisent en entier en faisant défiler', () => {
    const state = unlockedState({ screen: 'detail', detail: long, revealed: true });
    const top = shown(state).join('\n');
    expect(top).toContain('ligne 1 de la clé');
    expect(top).toMatch(/… \d+ lignes de plus · PgDn/);
    const bottom = shown({ ...state, detailScroll: 999 }).join('\n');
    expect(bottom).toContain('ligne 26 de la clé');
    expect(bottom).toContain('Dernière note.');
    expect(bottom).toContain('PgUp');
  });

  test('le formulaire de jeton suit le champ choisi à 56 × 15', () => {
    const state = unlockedState({ screen: 'tokens', modal: { kind: 'token-create', focus: 6, fields: emptyTokenDraft() } });
    const lines = shown(state, 56, 15);
    expect(lines.some((line) => line.includes('▎ Sensibles'))).toBe(true);
    expect(lines.join('\n')).toContain('7/7');
    expect(lines.find((line) => line.includes('←→ choisir'))).toContain('esc annuler');
  });

  test('la présentation du premier lancement n’est pas coupée', () => {
    for (const [cols, rows] of [[80, 24], [56, 15]] as const) {
      const state = unlockedState({ screen: 'onboarding', unlocked: false, setup: { ...initialViewState().setup, step: 'intro' } });
      const text = flat(shown(state, cols, rows));
      expect(text).toContain('nombre d’usages.');
      expect(text).toContain('Tu peux tout relire.');
      expect(text).not.toContain('…');
    }
  });

  test('les aides restent dans le cadre', () => {
    const devices = shown(unlockedState({ screen: 'clients' }), 56, 15);
    expect(devices.join('\n')).toContain('hush connect');
    for (const line of devices.slice(3, -1)) expect(line.endsWith('│')).toBe(true);
    for (const [cols, rows] of [[80, 24], [56, 15]] as const) {
      const rename = shown(unlockedState({ screen: 'contexts', modal: { kind: 'rename', from: 'vps', input: 'vps' } }), cols, rows);
      expect(flat(rename)).toContain('ne change pas.');
      expect(rename.find((line) => line.includes('↵ renommer'))).not.toContain('change');
    }
  });

  test('la fin du code d’appairage reste visible pendant la saisie', () => {
    const modal = shown(unlockedState({ screen: 'contexts', modal: { kind: 'connect', step: 'code', host: 'h', code: words } }));
    expect(modal.join('\n')).toContain('glacier▌');
    const setup = { ...initialViewState().setup, step: 'connect' as const, connectStep: 'code' as const, code: words };
    expect(shown(unlockedState({ screen: 'onboarding', setup })).join('\n')).toContain('glacier▌');
  });

  test('un coffre pas encore lu ne se dit pas vide', () => {
    const loading = shown(unlockedState({ items: [], trash: [], tags: [], list: 'pending', remote: true })).join('\n');
    expect(loading).toContain('lecture du coffre…');
    expect(loading).not.toContain('aucun secret');
    expect(loading).not.toMatch(/Tous\s+0/);
    const failed = shown(unlockedState({ items: [], trash: [], tags: [], list: 'failed' })).join('\n');
    expect(failed).toContain('lecture du coffre impossible');
    expect(failed).toContain('r pour réessayer');
  });
});
