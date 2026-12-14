#!/usr/bin/env bun
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * Capture chaque écran de la TUI en image, pour un audit visuel.
 *
 * La TUI rend du texte ANSI. Ce script appelle `renderView(state, cols, rows)`
 * — la même fonction que la vraie TUI — avec un état fabriqué pour chaque
 * écran, puis convertit le résultat en HTML coloré et en PNG.
 *
 * Aucun terminal n'est nécessaire, et rien n'est simulé au niveau du rendu :
 * ce qui sort ici est exactement ce que l'utilisateur voit, à la taille près.
 *
 *   bun scripts/capture-tui.ts [dossier]      (défaut : $TMPDIR/hush-captures)
 */
import { mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { initialViewState, initialSetup, type ViewState, type Modal } from '../src/tui/state.ts';
import { renderView } from '../src/tui/screens.ts';
import type { ItemFull, ItemSummary } from '../src/ops.ts';
import type { AuditReport } from '../src/audit.ts';
import type { TokenSummary } from '../src/tokens.ts';
import { setLocale } from '../src/i18n.ts';
import { LOGO_BEVEL, LOGO_RAMP, SIGNAL } from '../src/palette.ts';

const OUT = resolve(process.argv[2] ?? join(tmpdir(), 'hush-captures'));
const COLS = Number(process.env.CAPTURE_COLS ?? 120);
const ROWS = Number(process.env.CAPTURE_ROWS ?? 38);

// ---------------------------------------------------------------- données

const summary = (name: string, type: string, tags: string[], updated: number): ItemSummary => ({
  id: `${name}-id`,
  name,
  type,
  tags,
  updated_at: updated,
  deleted_at: null,
});

const now = Date.now();
const items: ItemSummary[] = [
  summary('github', 'api_token', ['ci', 'dev'], now - 60_000),
  summary('npm-publish', 'api_token', ['ci'], now - 3_600_000),
  summary('stripe-test', 'api_token', ['dev'], now - 7_200_000),
  summary('openai', 'api_token', ['dev', 'ai'], now - 10_800_000),
  summary('aws-prod', 'api_token', ['prod', 'infra'], now - 86_400_000),
  summary('ssh-vps', 'ssh_key', ['infra'], now - 90_000_000),
  summary('app-env', 'env', ['dev'], now - 100_000_000),
  summary('gmail', 'password', ['perso'], now - 200_000_000),
  summary('banque', 'password', ['perso'], now - 300_000_000),
  summary('wifi-maison', 'password', ['maison'], now - 400_000_000),
  summary('ledger', 'crypto_seed', ['crypto'], now - 500_000_000),
  summary('notes-serveur', 'note', ['infra'], now - 900_000_000),
];

const detail: ItemFull = {
  id: 'github-id',
  name: 'github',
  type: 'api_token',
  username: 'enzo-dev',
  url: 'https://github.com',
  value: 'ghp_FAKE0demo0token0for0hush0only0000',
  tags: ['ci', 'dev'],
  notes: 'Demo token — repo scope',
  created_at: now - 5_000_000,
  updated_at: now - 60_000,
  deleted_at: null,
};

const tokens: TokenSummary[] = [
  {
    id: 'a1b2c3d4-0000-0000-0000-000000000001',
    name: 'claude-code',
    tags: ['dev'],
    types: ['api_token', 'password'],
    items: [],
    created_at: now - 86_400_000,
    expires_at: now + 6 * 86_400_000,
    uses_left: 187,
    last_used_at: now - 30_000,
    status: 'actif',
  },
  {
    id: 'a1b2c3d4-0000-0000-0000-000000000002',
    name: 'deploy-bot',
    tags: ['ci', 'infra'],
    types: ['ssh_key'],
    items: [],
    created_at: now - 3 * 86_400_000,
    expires_at: now + 2 * 86_400_000,
    uses_left: null,
    last_used_at: null,
    status: 'actif',
  },
  {
    id: 'a1b2c3d4-0000-0000-0000-000000000003',
    name: 'old-agent',
    tags: ['dev'],
    types: ['note'],
    items: [],
    created_at: now - 30 * 86_400_000,
    expires_at: now - 86_400_000,
    uses_left: 0,
    last_used_at: now - 5 * 86_400_000,
    status: 'expiré',
  },
];

const audit: AuditReport = {
  state: 'ok',
  total: 1284,
  anchored: 1284,
  unanchored: 0,
  problems: [],
  entries: [
    { seq: 1284, ts: now - 30_000, actor: { kind: 'token', id: 'a1b2c3d4' }, action: 'get', item: { name: 'github' }, outcome: 'ok', actor_label: 'jeton claude-code' },
    { seq: 1283, ts: now - 90_000, actor: { kind: 'session', id: 'KXAbdJba' }, action: 'unlock', item: null, outcome: 'ok', actor_label: 'session KXAbdJba' },
    { seq: 1282, ts: now - 300_000, actor: { kind: 'agent', label: 'claude-code' }, action: 'request', item: { name: 'aws-prod' }, outcome: 'denied', actor_label: 'agent claude-code', detail: 'accès à un item sensible' },
    { seq: 1281, ts: now - 600_000, actor: { kind: 'local' }, action: 'add', item: { name: 'notes-serveur' }, outcome: 'ok', actor_label: 'local' },
    { seq: 1280, ts: now - 3_600_000, actor: { kind: 'remote', client: 'c1' }, action: 'get', item: { name: 'npm-publish' }, outcome: 'ok', actor_label: 'distant portable' },
    { seq: 1279, ts: now - 7_200_000, actor: { kind: 'token', id: 'x' }, action: 'get', item: { name: 'ledger' }, outcome: 'denied', actor_label: 'jeton deploy-bot', detail: 'hors périmètre' },
  ],
};

const status = {
  unlocked: true,
  context: 'local',
  vault: '~/.hush/vault.db',
  items: items.length,
  pending_requests: 1,
  auto_lock_seconds: 900,
  session_valid: true,
  fingerprint: 'bleu-loup-42',
  remote: false,
  // Le nom exact du champ dans StatusPayload (`protocol.ts:53`) : avec
  // `session_expires_in`, le badge d'auto-lock sortait vide et les captures
  // sous-estimaient l'écrasement des onglets de quatre colonnes.
  expires_in_seconds: 780,
} as ViewState['status'];

const base = (): ViewState => {
  const state = initialViewState();
  state.unlocked = true;
  state.status = status;
  state.items = items;
  state.tags = ['ai', 'ci', 'crypto', 'dev', 'infra', 'maison', 'perso', 'prod'];
  state.screen = 'main';
  return state;
};

// ---------------------------------------------------------------- scènes

interface Scene {
  name: string;
  note: string;
  state: ViewState;
  locale: 'fr' | 'en';
}

const scenes: Scene[] = [];

const add = (name: string, note: string, mutate: (state: ViewState) => void, locale: 'fr' | 'en' = 'fr'): void => {
  const state = base();
  mutate(state);
  scenes.push({ name, note, state, locale });
};

add('01-main', 'liste des secrets, déverrouillé, sélection sur la 1re ligne', () => {});

add('02-main-filter', 'filtre actif « gi »', (s) => {
  s.filter = 'gi';
  s.filtering = true;
});

add('03-main-empty', 'coffre vide', (s) => {
  s.items = [];
  s.tags = [];
});

add('04-main-noresult', 'filtre sans résultat', (s) => {
  s.filter = 'zzz';
  s.filtering = false;
});

add('05-locked', 'coffre verrouillé (écran de données)', (s) => {
  s.unlocked = false;
  s.status = { ...status!, unlocked: false } as ViewState['status'];
  // Le verrouillage réel appelle `clearData()` : la liste, les tags et la
  // corbeille sont vidés. Une capture avec `items` rempli et `unlocked = false`
  // montre un état que la TUI ne produit jamais — elle a déjà fait croire à
  // une fuite d'inventaire derrière le panneau verrouillé.
  s.items = [];
  s.tags = [];
  s.trash = [];
});

add('06-detail', 'détail d’un secret, masqué', (s) => {
  s.screen = 'detail';
  s.detail = detail;
  s.revealed = false;
});

add('07-detail-revealed', 'détail, valeur révélée', (s) => {
  s.screen = 'detail';
  s.detail = detail;
  s.revealed = true;
});

add('08-tokens', 'liste des jetons d’agents', (s) => {
  s.screen = 'tokens';
  s.tokens = tokens;
});

add('09-audit', 'journal d’audit', (s) => {
  s.screen = 'audit';
  s.audit = audit;
});

add('10-audit-denied', 'journal filtré sur les refus', (s) => {
  s.screen = 'audit';
  s.auditDenied = true;
  s.audit = { ...audit, entries: audit.entries.filter((entry) => entry.outcome !== 'ok') };
});

add('11-settings', 'réglages', (s) => {
  s.screen = 'settings';
});

add('12-help', 'aide', (s) => {
  s.screen = 'help';
});

add('13-contexts', 'contextes / coffres', (s) => {
  s.screen = 'contexts';
  s.contexts = [
    { name: 'local', target: 'local', fingerprint: '—', default: true, current: true, remote: false },
    { name: 'vps', target: 'ssh://vps.example.com', fingerprint: 'bleu-loup-42', default: false, current: false, remote: true },
  ];
});

add('14-clients', 'appareils appairés', (s) => {
  s.screen = 'clients';
  s.clients = [
    {
      id: 'c1c2c3c4-0000-0000-0000-000000000001',
      label: 'portable',
      fingerprint: 'bleu-loup-42',
      paired_at: now - 86_400_000,
      last_seen_at: now - 3_600_000,
    },
  ];
});

add('15-modal-unlock', 'modale de déverrouillage', (s) => {
  s.unlocked = false;
  s.modal = { kind: 'unlock', input: '' };
});

add('16-modal-form', 'formulaire : ajouter un secret', (s) => {
  s.modal = {
    kind: 'form',
    mode: 'add',
    focus: 0,
    fields: { name: '', type: 'password', value: '', username: '', url: '', tags: '', notes: '' },
  };
});

add('17-modal-form-filled', 'formulaire rempli, focus sur les tags', (s) => {
  s.modal = {
    kind: 'form',
    mode: 'add',
    focus: 5,
    fields: {
      name: 'cloudflare',
      type: 'api_token',
      value: 'cf_FAKE_demo_token_0000',
      username: 'enzo',
      url: 'https://dash.cloudflare.com',
      tags: 'infra, dev',
      notes: '',
    },
  };
});

add('18-modal-confirm', 'confirmation de suppression', (s) => {
  s.modal = {
    kind: 'confirm',
    title: 'corbeille',
    message: 'Déplacer « github » dans la corbeille ?',
    action: { kind: 'trash', name: 'github' } as never,
  };
});

add('19-modal-history', 'historique d’un secret', (s) => {
  s.screen = 'detail';
  s.detail = detail;
  s.modal = {
    kind: 'history',
    name: 'github',
    sel: 0,
    versions: [
      { version: 3, createdAt: now - 60_000, current: true, changes: ['valeur'] },
      { version: 2, createdAt: now - 86_400_000, current: false, changes: ['valeur', 'tags'] },
      { version: 1, createdAt: now - 5_000_000, current: false, changes: [] },
    ],
  };
});

add('20-modal-token-created', 'jeton créé : affiché une seule fois', (s) => {
  s.modal = {
    kind: 'token',
    title: 'jeton créé',
    name: 'claude-code',
    token: 'hush_9f2a4c1e8b7d6a5f4e3d2c1b0a9f8e7d',
    expiresAt: now + 7 * 86_400_000,
    wrapped: 6,
    sensitive: ['aws-prod', 'ledger'],
  };
});

add('21-modal-invite', 'code d’appairage à 12 mots', (s) => {
  s.modal = {
    kind: 'invite',
    words: 'bleu loup arbre midi sel pierre vague nord tapis livre orage cuivre'.split(' '),
    expiresAt: now + 600_000,
  };
});

add('22-modal-recovery', 'clé de secours affichée une fois', (s) => {
  s.modal = {
    kind: 'recovery',
    words: Array.from({ length: 24 }, (_, i) => `mot${i + 1}`),
    fingerprint: 'bleu-loup-42',
  };
});

add('23-modal-doctor', 'doctor : coffre sain', (s) => {
  s.modal = {
    kind: 'doctor',
    password: '…',
    report: {
      schema: 8,
      wrap_version: 2,
      kdf: { memoryKiB: 65536, iterations: 3, parallelism: 1 },
      integrity: 'ok',
      items: 12,
      unreadable_items: [],
      unreadable_versions: [],
      legacy_items: 0,
      pending_rotations: 0,
      plaintext_token_scopes: 0,
      resealed: false,
      audit: { state: 'ok', total: 1284, unanchored: 0, problems: [] },
      permissions: { status: 'ok', entries: [] },
      kdf_heavy: false,
      unlock_limiter: 'aucun échec enregistré',
    } as never,
  };
});

add('24-modal-doctor-bad', 'doctor : coffre altéré', (s) => {
  s.modal = {
    kind: 'doctor',
    password: '…',
    report: {
      schema: 8,
      wrap_version: 2,
      kdf: { memoryKiB: 65536, iterations: 3, parallelism: 1 },
      integrity: 'altéré',
      items: 12,
      unreadable_items: ['github'],
      unreadable_versions: [2],
      legacy_items: 2,
      pending_rotations: 1,
      plaintext_token_scopes: 0,
      resealed: false,
      audit: { state: 'altéré', total: 1284, unanchored: 12, problems: ['entrée 1280 modifiée (chaîne rompue)'] },
      permissions: { status: 'warn', entries: [] },
      kdf_heavy: true,
      unlock_limiter: '3 échec(s) — verrouillé 12 s',
    } as never,
  };
});

add('25-modal-request', 'demande d’accès d’un agent', (s) => {
  s.modal = {
    kind: 'request',
    request: {
      id: '1d020e3b',
      kind: 'item',
      target: 'aws-prod',
      requester: 'claude-code',
      reason: 'Deploy the API to production',
      created_at: now - 30_000,
      expires_at: now + 570_000,
      status: 'pending',
      decided_at: null,
      token: null,
      matches: 1,
      sensitive: ['aws-prod'],
    },
    ttlSel: 2,
    usesSel: 0,
    focus: 0,
    openedAt: now,
  };
});

add('26-modal-token-create', 'création de jeton', (s) => {
  s.modal = {
    kind: 'token-create',
    focus: 0,
    fields: { name: 'claude-code', tags: 'dev', items: '', types: 'api_token,password', ttl: '7d', uses: '200' },
  };
});

add('27-modal-passwd', 'changement de mot de passe', (s) => {
  s.modal = { kind: 'passwd', current: '', next: '', confirm: '', focus: 0 };
});

add('28-modal-notice', 'notification (modale d’information)', (s) => {
  s.modal = {
    kind: 'notice',
    title: 'sauvegarde',
    lines: ['Sauvegarde vérifiée · 84 Kio', 'Elle est sur le même disque que le coffre.'],
  };
});

add('29-onboarding-welcome', 'premier lancement : accueil', (s) => {
  s.screen = 'onboarding';
  s.unlocked = false;
  s.setup = { ...initialSetup(), step: 'welcome' };
});

add('30-onboarding-safety', 'premier lancement : avertissement', (s) => {
  s.screen = 'onboarding';
  s.unlocked = false;
  s.setup = { ...initialSetup(), step: 'safety' };
});

add('31-onboarding-create', 'premier lancement : mot de passe', (s) => {
  s.screen = 'onboarding';
  s.unlocked = false;
  s.setup = { ...initialSetup(), step: 'create', password: 'x', confirm: '', focus: 1 };
});

add('32-onboarding-recovery', 'premier lancement : clé de secours', (s) => {
  s.screen = 'onboarding';
  s.unlocked = false;
  s.setup = { ...initialSetup(), step: 'recovery' };
});

add('33-onboarding-prefs', 'premier lancement : réglages', (s) => {
  s.screen = 'onboarding';
  s.unlocked = false;
  s.setup = { ...initialSetup(), step: 'prefs' };
});

add('34-toast-ok', 'toast de succès par-dessus la liste', (s) => {
  s.toast = { text: 'github copié · presse-papiers vidé dans 30 s', kind: 'ok', until: now + 600_000 };
});

add('35-toast-error', 'toast d’erreur', (s) => {
  s.toast = { text: 'mot de passe maître incorrect', kind: 'err', until: now + 600_000 };
});

add('36-busy', 'indicateur d’occupation', (s) => {
  s.busy = true;
  s.spinner = 3;
});

add('37-small-terminal', 'terminal trop petit (56×15 minimum)', () => {});

// Version anglaise de l'écran principal et de l'aide, pour comparer la densité
// et repérer les libellés trop longs qui débordent.
add('38-main-en', 'liste en anglais', () => {}, 'en');
add('39-help-en', 'aide en anglais', (s) => {
  s.screen = 'help';
}, 'en');
add('40-tokens-en', 'jetons en anglais', (s) => {
  s.screen = 'tokens';
  s.tokens = tokens;
}, 'en');

// ---------------------------------------------------------------- rendu

/** Codes 256 émis par la TUI → couleurs CSS, déduits de `src/palette.ts`. */
const ANSI_TO_CSS: Record<string, string> = Object.fromEntries(
  [...LOGO_RAMP, ...Object.values(LOGO_BEVEL), ...Object.values(SIGNAL)].map((swatch) => [
    String(swatch.code),
    `#${swatch.hex}`,
  ]),
);

function ansiToHtml(text: string): string {
  const escape = (value: string): string =>
    value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/ /g, '&#160;');

  // Comme un terminal : chaque séquence ajoute à l'état courant, seul « 0 » le
  // remet à zéro. La couleur du texte et celle du fond arrivent séparément.
  const state = { fg: '', bg: '', bold: false, italic: false, underline: false, reverse: false };
  const reset = (): void => {
    Object.assign(state, { fg: '', bg: '', bold: false, italic: false, underline: false, reverse: false });
  };

  const apply = (codes: string[]): void => {
    for (let j = 0; j < codes.length; j += 1) {
      const c = codes[j]!;
      if (c === '0' || c === '') reset();
      else if (c === '1') state.bold = true;
      else if (c === '3') state.italic = true;
      else if (c === '4') state.underline = true;
      else if (c === '7') state.reverse = true;
      else if ((c === '38' || c === '48') && (codes[j + 1] === '5' || codes[j + 1] === '2')) {
        const indexed = codes[j + 1] === '5';
        const color = indexed
          ? ANSI_TO_CSS[codes[j + 2] ?? '']
          : `rgb(${codes[j + 2]},${codes[j + 3]},${codes[j + 4]})`;
        state[c === '38' ? 'fg' : 'bg'] = color ?? '';
        j += indexed ? 2 : 4;
      }
    }
  };

  const wrap = (content: string): string => {
    if (!content) return '';
    const fg = state.reverse ? state.bg || `#${SIGNAL.black.hex}` : state.fg;
    const bg = state.reverse ? state.fg || `#${SIGNAL.text.hex}` : state.bg;
    const css = [
      fg && `color:${fg}`,
      bg && `background:${bg}`,
      state.bold && 'font-weight:700',
      state.italic && 'font-style:italic',
      state.underline && 'text-decoration:underline',
    ].filter(Boolean);
    return css.length ? `<span style="${css.join(';')}">${escape(content)}</span>` : escape(content);
  };

  return text
    .split('\n')
    .map((line) => {
      reset();
      // eslint-disable-next-line no-control-regex
      const parts = line.split(/\x1b\[([0-9;]*)m/);
      let html = wrap(parts[0] ?? '');
      for (let i = 1; i < parts.length; i += 2) {
        apply((parts[i] ?? '').split(';'));
        html += wrap(parts[i + 1] ?? '');
      }
      return html;
    })
    .join('\n');
}

function htmlPage(title: string, note: string, text: string, cols: number): string {
  return `<!doctype html><html><head><meta charset="utf-8"><title>${title}</title>
<style>
  html,body{margin:0;padding:0;background:#0a0a0a}
  .wrap{padding:18px}
  .cap{font:13px/1.5 ui-monospace,Menlo,monospace;color:#a8a8a0;margin:0 0 10px 2px}
  .cap b{color:#f5d328;font-weight:700}
  pre{
    margin:0;padding:16px 18px;background:#111111;border:1px solid #33332f;border-radius:10px;
    font:16px/1.22 "CaskaydiaMono NF","JetBrainsMono NF",ui-monospace,Menlo,Consolas,monospace;
    color:#edede8;white-space:pre;overflow:hidden;
    width:${cols}ch;
  }
</style></head><body><div class="wrap">
<p class="cap"><b>${title}</b> — ${note}</p>
<pre>${ansiToHtml(text)}</pre>
</div></body></html>`;
}

mkdirSync(OUT, { recursive: true });

const manifest: Array<{ file: string; name: string; note: string }> = [];

for (const scene of scenes) {
  // La langue est globale et lue au rendu : on la fixe juste avant.
  setLocale(scene.locale);
  const cols = scene.name === '37-small-terminal' ? 48 : COLS;
  const rows = scene.name === '37-small-terminal' ? 14 : ROWS;
  const text = renderView(scene.state, cols, rows).replace(/\s+$/gm, '');
  const html = htmlPage(scene.name, scene.note, text, cols);
  const htmlPath = join(OUT, `${scene.name}.html`);
  const pngPath = join(OUT, `${scene.name}.png`);
  writeFileSync(htmlPath, html);

  const shot = spawnSync(
    'chromium',
    [
      '--headless',
      '--disable-gpu',
      '--no-sandbox',
      '--hide-scrollbars',
      '--force-device-scale-factor=1',
      `--screenshot=${pngPath}`,
      `--window-size=${Math.ceil(cols * 9.7) + 40},${Math.ceil(rows * 19.6) + 80}`,
      htmlPath,
    ],
    { encoding: 'utf8' },
  );
  if (shot.status !== 0) {
    process.stderr.write(`échec capture ${scene.name}: ${shot.stderr?.slice(0, 200)}\n`);
  }
  manifest.push({ file: `${scene.name}.png`, name: scene.name, note: scene.note });
}

// Le texte brut aussi : utile pour analyser les libellés et l'alignement.
const raw = scenes
  .map((scene) => {
    setLocale(scene.locale);
    const cols = scene.name === '37-small-terminal' ? 48 : COLS;
    const rows = scene.name === '37-small-terminal' ? 14 : ROWS;
    const text = renderView(scene.state, cols, rows).replace(/\x1b\[[0-9;]*m/g, '');
    return `\n\n===== ${scene.name} — ${scene.note} (${cols}×${rows}) =====\n${text.replace(/\s+$/gm, '')}`;
  })
  .join('');
writeFileSync(join(OUT, 'all-screens.txt'), raw, 'utf8');
writeFileSync(join(OUT, 'manifest.json'), JSON.stringify(manifest, null, 2), 'utf8');

process.stdout.write(`captures : ${scenes.length} écrans → ${OUT}\n`);
process.stdout.write(`texte brut : ${join(OUT, 'all-screens.txt')}\n`);
