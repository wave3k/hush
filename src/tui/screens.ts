// SPDX-License-Identifier: AGPL-3.0-or-later
import { displayActor } from '../audit.ts';
import { t } from '../i18n.ts';
import { safeLines } from '../text.ts';
import { doctorLines } from '../doctor.ts';
import { describeClaim } from '../requests.ts';
import { newsUrl } from '../news.ts';
import { proposalLines } from '../proposals.ts';
import type { AuditOutcome } from '../audit.ts';
import { formatDate, relativeTime } from '../output.ts';
import {
  C,
  Canvas,
  padEnd,
  padStart,
  truncate,
  truncateStart,
  miniWordmark,
  width,
  wordmark,
  wrap,
  wrapHard,
  type LogoLine,
  type Zone,
} from './canvas.ts';
import {
  FORM_LABELS,
  SETTINGS_ITEMS,
  settingsLabel,
  isToggle,
  TOGGLES,
  tokenFields,
  TOKEN_FIELD_COUNT,
  TOKEN_SELECTS,
  clamp,
  clock,
  folderKeys,
  folderLabel,
  formatAutoLock,
  formatGrantTtl,
  formatGrantUses,
  GRANT_TTL_CHOICES,
  GRANT_USES_CHOICES,
  formatClipboard,
  needsSession,
  remaining,
  tokenScope,
  visibleItems,
  type Folder,
  type Hit,
  type Modal,
  type Screen,
  type ViewState,
} from './state.ts';

const DATA_SCREENS = new Set(['main', 'detail', 'tokens', 'clients', 'audit']);
const SPINNER = ['⠋', '⠙', '⠹', '⠸', '⠼', '⠴', '⠦', '⠧', '⠇', '⠏'];

/** Actions navigables, partagées entre le clavier, la souris et les onglets. */
export type TuiAction =
  | 'none'
  | 'main'
  | 'tokens'
  | 'contexts'
  | 'clients'
  | 'audit'
  | 'denied'
  | 'export'
  | 'settings'
  | 'help'
  | 'open'
  | 'search'
  | 'back'
  | 'settings-up'
  | 'settings-down'
  | 'reveal'
  | 'copy'
  | 'edit'
  | 'history'
  | 'trash'
  | 'new'
  | 'rotate'
  | 'clean'
  | 'lock';

type Tabs = Array<[string, string]>;

export interface Layout {
  text: string;
  zones: Zone[];
}

const style = (fg: number, bg = 0, bold = false) => ({ fg, bg, bold });


/** En dessous, la TUI ne dessine rien et doit ignorer le clavier. */
export const MIN_COLS = 56;
export const MIN_ROWS = 15;

/**
 * Quatre lignes de chrome : bordure, barre d'onglets, filet, puis la ligne de
 * titre. Le contenu commence en dessous. La ligne de titre coûte une rangée au
 * plancher 56×15, mais elle donne le contexte et le nom de l'écran.
 */
export const HEADER_ROWS = 4;

/**
 * Rangées de liste réellement dessinées. Le calcul est ici et nulle part
 * ailleurs : `clampSelection` et `drawMain` doivent voir la même fenêtre.
 */
export function listRows(rows: number): number {
  const listEnd = rows >= 24 ? rows - 7 : rows - 2;
  return Math.max(1, listEnd - HEADER_ROWS - 2);
}

export interface ListWindow {
  /** Rangées dessinées sous l'en-tête de colonnes. */
  rows: number;
  /** Index du premier élément dessiné. */
  offset: number;
}

/**
 * Fenêtre de la liste des secrets : celle qui contient la sélection. Le rendu
 * et le déplacement du curseur passent par elle, donc la ligne sélectionnée ne
 * peut plus sortir de l'écran (elle le faisait deux rangées trop tôt).
 */
export function listWindow(state: ViewState, _cols: number, rows: number): ListWindow {
  const total = visibleItems(state).length;
  const visible = listRows(rows);
  const sel = clamp(state.sel, 0, Math.max(0, total - 1));
  const maxOffset = Math.max(0, total - visible);
  let offset = clamp(state.listOffset, 0, maxOffset);

  if (sel < offset) offset = sel;
  else if (sel >= offset + visible) offset = sel - visible + 1;

  return { rows: visible, offset: clamp(offset, 0, maxOffset) };
}

const BRAND = '▌ Hush';

/** Marque d’une ligne : un trait d’accent, puis « Hush » en sable. */
function putBrand(cv: Canvas, x: number, y: number): void {
  cv.put(x, y, '▌', style(C.accent, 0, true));
  cv.put(x + 2, y, 'Hush', style(C.accent, 0, true));
}

function drawChrome(cv: Canvas, state: ViewState, title: string): void {
  const W = cv.width;
  const H = cv.height;
  const bar = 1;
  // Le filet reste au-dessus de la ligne de titre : HEADER_ROWS contient
  // désormais le titre, pas seulement le chrome.
  const bottom = 2;

  cv.put(0, 0, '┌', style(C.border));
  cv.hline(1, 0, W - 2, '─', style(C.border));
  cv.hline(2, 0, width(BRAND), '─', style(C.accent));
  cv.put(W - 1, 0, '┐', style(C.border));

  cv.fill(1, bar, W - 2, 1, style(0, 0));
  putBrand(cv, 2, bar);

  const badge = statusBadge(state);
  const badgeText = ` ${badge.text} `;
  const badgeX = W - width(badgeText) - 2;
  cv.put(badgeX, bar, badgeText, style(badge.fg, badge.bg, true));

  const spinner = state.busy ? ` ${busyText(state)} ` : '';
  if (spinner) cv.put(badgeX - width(spinner), bar, spinner, style(C.amber));

  cv.put(0, bottom, '├', style(C.border));
  cv.hline(1, bottom, W - 2, '─', style(C.border));
  cv.put(W - 1, bottom, '┤', style(C.border));

  if (title) {
    cv.put(3, HEADER_ROWS - 1, truncate(title, W - 6), style(C.dim));
  }
  // Une demande repoussée, ou qui ne s'ouvre pas d'elle-même, reste annoncée.
  const pending = state.unlocked ? (state.status?.pending_requests ?? 0) : 0;
  if (pending > 0) {
    const text = state.screen === 'main' ? `● ${t('{n} en attente · v', { n: pending })}` : `● ${t('{n} en attente', { n: pending })}`;
    const x = W - width(text) - 3;
    if (x > 3 + Math.min(width(title), W - 6) + 1) cv.put(x, HEADER_ROWS - 1, text, style(C.amber));
  }

  cv.put(0, H - 1, '└', style(C.border));
  cv.hline(1, H - 1, W - 2, '─', style(C.border));
  cv.put(W - 1, H - 1, '┘', style(C.border));
  cv.vline(0, 1, H - 2, '│', style(C.border));
  cv.vline(W - 1, 1, H - 2, '│', style(C.border));
  // Les verticales passent par la ligne de séparation : reposer les jonctions.
  cv.put(0, bottom, '├', style(C.border));
  cv.put(W - 1, bottom, '┤', style(C.border));
}

function statusBadge(state: ViewState): { text: string; fg: number; bg: number } {
  if (!state.unlocked) return { text: t('verrouillé'), fg: C.red, bg: 0 };
  if (state.remote) return { text: t('distant'), fg: C.accent, bg: 0 };
  if (state.status && state.status.auto_lock_seconds === 0) return { text: t('sans auto-lock'), fg: C.dim, bg: 0 };
  const seconds = state.status?.expires_in_seconds ?? null;
  return { text: `auto-lock ${clock(seconds)}`, fg: C.dim, bg: 0 };
}

/** Libellé d'occupation : un glyphe seul ressemble à un caractère parasite. */
function busyText(state: ViewState): string {
  if (!state.busy) return '';
  const glyph = SPINNER[state.spinner % SPINNER.length]!;
  return `${glyph} ${t('chargement…')}`;
}

function drawKeys(cv: Canvas, pairs: Array<[string, string]>): void {
  const y = cv.height - 1;
  cv.fill(1, y, cv.width - 2, 1, style(0, C.bgBar));
  cv.put(0, y, '└', style(C.border, C.bgBar));
  cv.put(cv.width - 1, y, '┘', style(C.border, C.bgBar));

  const quit = pairs.find(([key]) => key === 'q');
  const rest = quit ? pairs.filter((pair) => pair !== quit) : pairs;
  let limit = cv.width - 2;

  if (quit) {
    const keyText = ` ${quit[0]} `;
    const labelText = ` ${quit[1]}  `;
    const qx = cv.width - 2 - width(keyText) - width(labelText);
    cv.put(qx, y, keyText, style(C.bright, C.bgBar, true));
    cv.put(qx + width(keyText), y, labelText, style(C.dim, C.bgBar));
    limit = qx - 2;
  }

  let x = 2;
  for (const [key, label] of rest) {
    const keyText = ` ${key} `;
    const need = width(keyText) + width(label) + 3;
    if (x + need > limit) break;
    cv.put(x, y, keyText, style(C.bright, C.bgBar, true));
    x += width(keyText);
    cv.put(x, y, ` ${label}  `, style(C.dim, C.bgBar));
    x += width(label) + 3;
  }
}

function centerText(cv: Canvas, y: number, text: string, fg: number): void {
  const shown = truncate(text, cv.width - 2);
  const x = Math.max(1, Math.floor((cv.width - width(shown)) / 2));
  cv.put(x, y, shown, style(fg));
}

// ---------------------------------------------------------------- écrans

export function renderView(state: ViewState, cols: number, rows: number): string {
  return renderLayout(state, cols, rows).text;
}

/** Rendu + zones interactives : la souris s'appuie sur cette version. */
export function renderLayout(state: ViewState, cols: number, rows: number): Layout {
  const cv = new Canvas(cols, rows);

  if (cols < MIN_COLS || rows < MIN_ROWS) {
    drawChrome(cv, state, '');
    const mid = Math.max(2, Math.floor(rows / 2) - 2);
    centerText(cv, mid, t('Terminal trop petit.'), C.amber);
    centerText(cv, mid + 2, t('Minimum 56 × 15 (actuel {cols} × {rows}).', { cols, rows }), C.dim);
    centerText(cv, mid + 3, t('Agrandis la fenêtre ou utilise le CLI.'), C.dim);
    return { text: cv.render(), zones: cv.hitZones };
  }

  if (state.screen === 'home') {
    drawHome(cv, state);
    if (state.modal) drawModal(cv, state, state.modal);
    drawToast(cv, state);
    return { text: cv.render(), zones: cv.hitZones };
  }

  if (state.screen === 'onboarding') {
    drawOnboarding(cv, state);
    if (state.modal) drawModal(cv, state, state.modal);
    drawToast(cv, state);
    return { text: cv.render(), zones: cv.hitZones };
  }

  switch (state.screen) {
    case 'main':
      drawMain(cv, state);
      break;
    case 'detail':
      drawDetail(cv, state);
      break;
    case 'tokens':
      drawTokens(cv, state);
      break;
    case 'contexts':
      drawContexts(cv, state);
      break;
    case 'clients':
      drawClients(cv, state);
      break;
    case 'audit':
      drawAudit(cv, state);
      break;
    case 'settings':
      drawSettings(cv, state);
      break;
    case 'help':
      drawHelp(cv, state);
      break;
  }

  // Une modale porteuse de secret ne survit pas au verrouillage : même si
  // l'état est incohérent, elle n'est pas dessinée et le panneau la remplace.
  const hiddenSecretModal = !state.unlocked && state.modal !== null && needsSession(state.modal);
  const lockedPanel =
    !state.unlocked && DATA_SCREENS.has(state.screen) && (state.modal === null || hiddenSecretModal);
  if (lockedPanel) drawLockedPanel(cv, state);

  if (state.modal && !hiddenSecretModal) {
    drawModal(cv, state, state.modal);
  } else if (!lockedPanel) {
    // Le panneau verrouillé remplace la navigation : les onglets ne restent
    // pas allumés au-dessus d'un coffre fermé.
    drawTabs(cv, state);
  }

  drawToast(cv, state);

  return { text: cv.render(), zones: cv.hitZones };
}

/** Bandeau de navigation permanent. Rendu dans des zones déclarées, donc cliquable. */
function drawTabs(cv: Canvas, state: ViewState): void {
  const items: Tabs = [
    ['secrets', t('Secrets')],
    ['tokens', t('Jetons')],
    ['contexts', t('Coffres')],
    ['clients', t('Appareils')],
    ['audit', t('Journal')],
    ['settings', t('Réglages')],
    ['help', t('Aide')],
  ];

  const badge = statusBadge(state);
  const busy = state.busy ? width(` ${busyText(state)} `) : 0;
  const limit = cv.width - width(` ${badge.text} `) - 3 - busy;
  const start = 2 + width(BRAND) + 2;
  const activeIndex = items.findIndex(([key]) => screenForTab(key) === state.screen);
  const gap = 1;

  const totalWidth = (labels: string[]): number =>
    labels.reduce((sum, label) => sum + width(label) + gap, 0) - gap;

  // Plein, puis abrégé à largeur constante : une barre d'onglets qui ondule
  // (`Secr…` à 5, `Jetons…` à 7) se lit mal. Tous les onglets abrégés font la
  // même largeur, coupés sur une frontière de mot quand c'est possible.
  const ABBREV = 6;
  const abbreviate = (label: string): string => {
    const clean = label.trim();
    if (width(clean) <= ABBREV) return clean;
    // Coupe à la dernière frontière lisible avant la limite, sinon brute.
    let cut = ABBREV - 1;
    while (cut > 3 && !/[\s-]/.test(clean[cut] ?? '')) cut -= 1;
    const head = cut > 3 ? clean.slice(0, cut) : clean.slice(0, ABBREV - 1);
    return `${head.trimEnd()}…`;
  };
  let labels = items.map(([, label]) => ` ${label} `);
  if (start + totalWidth(labels) > limit) {
    labels = items.map(([, label]) => ` ${abbreviate(label)} `);
  }

  let first = 0;
  let last = labels.length;

  if (start + totalWidth(labels) > limit) {
    // Fenêtre autour de l'onglet actif, avec un compteur de chaque côté.
    let count = 0;
    let room = 0;
    for (const label of labels) {
      const need = width(label) + (count > 0 ? gap : 0);
      if (room + need > limit - start) break;
      room += need;
      count += 1;
    }
    count = Math.max(1, count);
    first = activeIndex >= 0 ? clamp(activeIndex - count + 1, 0, Math.max(0, labels.length - count)) : 0;
    last = first + count;

    const fitsWithCounters = (): boolean => {
      const left = first > 0 ? width(`‹ ${first}`) + 2 : 0;
      const right = last < labels.length ? width(`› ${labels.length - last}`) + 3 : 0;
      return totalWidth(labels.slice(first, last)) + left + right <= limit - start;
    };

    // L'actif reste affiché : on retire de l'autre côté de la fenêtre.
    while (last - first > 1 && !fitsWithCounters()) {
      if (activeIndex > first) first += 1;
      else last -= 1;
    }
  }

  let x = start;
  // Les compteurs disent ce qu'ils cachent et sont cliquables : `‹ 4` seul ne
  // se lit pas sans avoir lu l'audit. `‹` et `›` restent, la souris les ouvre.
  if (first > 0) {
    const text = `‹ ${first}`;
    cv.zone({ action: 'button', key: 'help' }, x, 1, width(text), 1);
    cv.put(x, 1, text, style(C.dim));
    x += width(text) + 2;
  }

  for (let index = first; index < last; index += 1) {
    const [key] = items[index]!;
    const text = labels[index]!;
    const target = screenForTab(key);
    const active = state.screen === target;
    const hot = state.hover?.action === 'tab' && state.hover.key === key;

    cv.zone({ action: 'tab', key }, x, 1, width(text), 1);
    cv.put(
      x,
      1,
      text,
      style(active ? C.bright : hot ? C.text : C.dim, hot && !active ? C.bgSel : 0, active),
    );

    x += width(text) + gap;
  }

  if (last < items.length) {
    const text = `› ${items.length - last}`;
    cv.zone({ action: 'button', key: 'help' }, x, 1, width(text), 1);
    cv.put(x, 1, text, style(C.dim));
  }
}

function screenForTab(key: string): 'main' | 'tokens' | 'contexts' | 'clients' | 'audit' | 'settings' | 'help' {
  if (key === 'tokens') return 'tokens';
  if (key === 'audit') return 'audit';
  if (key === 'contexts') return 'contexts';
  if (key === 'clients') return 'clients';
  if (key === 'settings') return 'settings';
  if (key === 'help') return 'help';
  return 'main';
}

export interface Resolution {
  action: TuiAction;
  /** Nouvelle sélection, si l'élément visé est une ligne de liste. */
  select?: number;
  /** Valeur à appliquer, pour les contrôles de réglage. */
  value?: number;
}

/**
 * Traduit une zone rendue en intention d'interface : ouvre l'écran visé,
 * sélectionne l'élément cliqué, ou règle une valeur. Fonction pure, testable.
 */
export function resolveTarget(zone: Hit | null, state: ViewState): Resolution {
  if (!zone) return { action: 'none' };

  if (zone.action === 'tab') {
    const target = screenForTab(zone.key);
    return { action: target };
  }

  if (zone.action === 'button') {
    if (zone.key.startsWith('settings:')) {
      const item = zone.key.slice('settings:'.length);
      const index = SETTINGS_ITEMS.indexOf(item as (typeof SETTINGS_ITEMS)[number]);
      if (item === 'autolock') return { action: 'settings-up', select: index };
      if (item === 'rotate-autolock') return { action: 'settings-down', select: index };
      return { action: 'open', select: index };
    }
    if (zone.key.startsWith('detail:')) {
      const item = zone.key.slice('detail:'.length);
      return { action: DETAIL_ACTIONS.has(item) ? (item as TuiAction) : 'none' };
    }
    return { action: BUTTON_ACTIONS.has(zone.key) ? (zone.key as TuiAction) : 'none' };
  }

  if (zone.action === 'folder') {
    if (zone.key.startsWith('onboard:')) {
      const index = Number(zone.key.slice('onboard:'.length));
      return { action: 'open', select: Number.isFinite(index) ? index : 0 };
    }
    return { action: 'open' };
  }

  if (zone.action === 'item') {
    if (zone.key.startsWith('token:')) {
      const id = zone.key.slice('token:'.length);
      const index = state.tokens.findIndex((token) => token.id === id);
      return { action: 'open', select: index >= 0 ? index : undefined };
    }
    if (zone.key.startsWith('ctx:')) {
      const name = zone.key.slice('ctx:'.length);
      const index = state.contexts.findIndex((entry) => entry.name === name);
      return { action: 'open', select: index >= 0 ? index : undefined };
    }
    if (zone.key.startsWith('audit:')) {
      const seq = Number(zone.key.slice('audit:'.length));
      const index = (state.audit?.entries ?? []).findIndex((entry) => entry.seq === seq);
      return { action: 'none', select: index >= 0 ? index : undefined };
    }
    if (zone.key.startsWith('client:')) {
      const id = zone.key.slice('client:'.length);
      const index = state.clients.findIndex((client) => client.id === id);
      return { action: 'open', select: index >= 0 ? index : undefined };
    }
    const index = visibleItems(state).findIndex((item) => item.name === zone.key);
    return { action: 'open', select: index >= 0 ? index : undefined };
  }

  return { action: 'none' };
}

const BUTTON_ACTIONS = new Set<string>([
  'main',
  'tokens',
  'contexts',
  'clients',
  'audit',
  'denied',
  'export',
  'settings',
  'help',
  'open',
  'new',
  'rotate',
  'clean',
  'search',
  'back',
  'settings-up',
  'settings-down',
  'lock',
]);

const DETAIL_ACTIONS = new Set<string>([
  'reveal',
  'copy',
  'edit',
  'history',
  'trash',
  'back',
]);

/** Touche réelle pour chaque action de la barre du bas. */
const ACTION_KEYS: Partial<Record<TuiAction, string>> = {
  open: '↵',
  new: 'n',
  rotate: 'o',
  clean: 'C',
  search: '/',
  tokens: 't',
  contexts: 'c',
  clients: 'p',
  audit: 'a',
  denied: 'd',
  export: 'e',
  settings: 's',
  help: '?',
  back: 'esc',
  lock: '^l',
  reveal: 'g',
  copy: 'y',
  edit: 'e',
  history: 'h',
  trash: 'x',
  'settings-up': '−',
  'settings-down': '+',
};

function drawOnboarding(cv: Canvas, state: ViewState): void {
  const step = state.setup.step;
  if (step === 'intro') {
    drawSetupIntro(cv, state);
    return;
  }
  if (step === 'safety') {
    drawSetupSafety(cv, state);
    return;
  }
  if (step === 'create') {
    drawSetupCreate(cv, state);
    return;
  }
  if (step === 'connect') {
    drawSetupConnect(cv, state);
    return;
  }
  if (step === 'prefs') {
    drawSetupPrefs(cv, state);
    return;
  }
  if (step === 'agent') {
    drawSetupAgent(cv, state);
    return;
  }
  if (step === 'recovery') {
    drawChrome(cv, state, t('étape 2 · clé de secours'));
    const y = HEADER_ROWS + 1;
    centerText(cv, y, t('Note les 24 mots avant de continuer.'), C.dim);
    drawKeys(cv, [['↵', t('continuer')], ['esc', t('annuler')]]);
    return;
  }

  drawSetupWelcome(cv, state);
}

/** Dessine des lignes de logo centrées, segment par segment. */
function putLogo(cv: Canvas, y: number, lines: LogoLine[]): void {
  const w = Math.max(...lines.map((line) => width(line.text)));
  const x = Math.max(1, Math.floor((cv.width - w) / 2));
  lines.forEach((line, row) => {
    let dx = 0;
    for (const segment of line.segments) {
      if (segment.color !== 0) cv.put(x + dx, y + row, segment.text, style(segment.color, 0, segment.bold));
      dx += width(segment.text);
    }
  });
}

/**
 * HUSH en grand si la place le permet, en petit sinon, et la simple marque sur
 * un terminal étroit. Renvoie la ligne libre suivante.
 */
function drawLogo(cv: Canvas, y: number): number {
  const big = wordmark();
  const bigWidth = Math.max(...big.map((line) => width(line.text)));
  if (cv.height >= 34 && cv.width >= bigWidth + 6) {
    putLogo(cv, y, big);
    return y + big.length + 1;
  }

  const mini = miniWordmark();
  if (cv.height >= 26) {
    putLogo(cv, y, mini);
    return y + mini.length + 1;
  }

  const brandX = Math.max(1, Math.floor((cv.width - width(BRAND)) / 2));
  putBrand(cv, brandX, y);
  cv.hline(brandX, y + 1, width(BRAND), '─', style(C.accent));
  return y + 3;
}


/**
 * Écrans de présentation du premier lancement. Deux idées, pas plus : ce que fait
 * Hush, et ce qu'il attend de toi. Le texte est court et aligné à gauche pour
 * rester lisible sur un terminal étroit.
 */
function drawSetupIntro(cv: Canvas, state: ViewState): void {
  drawChrome(cv, state, t('premier lancement'));
  const x = 4;
  const y = HEADER_ROWS + 1;

  const lines: Array<[string, string]> = [
    [
      t('Le coffre'),
      t('Tes secrets restent chiffrés sur cette machine. Rien ne part ailleurs.'),
    ],
    [
      t('Les agents'),
      t('Un agent qui a besoin d’un secret le demande. Tu accordes, pour une durée et un nombre d’usages.'),
    ],
    [
      t('La trace'),
      t('Chaque lecture est journalisée, même refusée. Tu peux tout relire.'),
    ],
  ];

  // Du plus aéré au plus serré : on garde la première mise en page qui tient
  // en entier entre l'en-tête et la barre des touches.
  const room = cv.height - 1 - y;
  const inner = cv.width - x - 4;
  const layouts = [
    { heading: 2, gap: 1, inline: false },
    { heading: 1, gap: 0, inline: false },
    { heading: 0, gap: 0, inline: true },
  ];
  const build = ({ heading, gap, inline }: (typeof layouts)[number]) => {
    const rows: Array<{ dx: number; dy: number; text: string; tone: ReturnType<typeof style> }> = [];
    let dy = 0;
    if (heading) {
      rows.push({ dx: 0, dy, text: t('Ce que fait Hush'), tone: style(C.accent, 0, true) });
      dy += heading;
    }
    for (const [label, text] of lines) {
      if (inline) {
        // L'étiquette ouvre la phrase : une rangée de gagnée par bloc.
        wrap(`${label} — ${text}`, inner).forEach((line) => rows.push({ dx: 0, dy: dy++, text: line, tone: style(C.dim) }));
      } else {
        rows.push({ dx: 0, dy: dy++, text: label, tone: style(C.bright, 0, true) });
        wrap(text, inner).forEach((line) => rows.push({ dx: 2, dy: dy++, text: line, tone: style(C.dim) }));
      }
      dy += gap;
    }
    return { rows, height: dy - gap };
  };
  const fitting = layouts.map(build).find((layout) => layout.height <= room) ?? build(layouts.at(-1)!);
  for (const row of fitting.rows) if (row.dy < room) cv.put(x + row.dx, y + row.dy, row.text, row.tone);

  drawKeys(cv, [
    ['↵', t('continuer')],
    ['esc', t('revenir')],
    ['?', t('aide')],
    ['q', t('quitter')],
  ]);
}

/** Ce qu'il faut avoir en tête avant de choisir un mot de passe. */
function drawSetupSafety(cv: Canvas, state: ViewState): void {
  drawChrome(cv, state, t('premier lancement'));
  const x = 4;
  let y = HEADER_ROWS + 1;

  cv.put(x, y, t('Avant de créer le coffre'), style(C.accent, 0, true));
  y += cv.height >= 24 ? 2 : 1;

  const warnings: string[] = [
    t('Le mot de passe maître ne peut pas être récupéré. Perdu, il ferme le coffre.'),
    t('La clé de secours, 24 mots, est le seul autre moyen de rouvrir.'),
    t('Note les deux hors de cette machine. Ni l’un ni l’autre ne quitte le coffre.'),
    t('Pour essayer, utilise un coffre de test, pas de vrais secrets.'),
  ];

  // À 56 × 15, chaque avertissement tient sur deux lignes : on supprime les
  // lignes vides plutôt que de couper les mots.
  const gap = cv.height >= 24 ? 1 : 0;
  for (const warning of warnings) {
    const lines = wrap(warning, cv.width - x - 4);
    if (y + lines.length > cv.height - 1) break;
    lines.forEach((line, index) => {
      if (index === 0) cv.put(x, y, '•', style(C.amber, 0, true));
      cv.put(x + 2, y, truncate(line, cv.width - x - 4), style(C.dim));
      y += 1;
    });
    y += gap;
  }

  drawKeys(cv, [
    ['↵', t('créer le coffre')],
    ['esc', t('revenir')],
    ['?', t('aide')],
    ['q', t('quitter')],
  ]);
}

/**
 * Page d'accueil quand plusieurs coffres existent : celui de ce poste et les
 * distants. Le logo en grand si la place le permet, puis un choix.
 */
function drawHome(cv: Canvas, state: ViewState): void {
  drawChrome(cv, state, t('choisir un coffre'));
  const W = cv.width;
  const H = cv.height;
  const roomy = H >= 24;

  let y = HEADER_ROWS + 1;
  // Sous 20 rangées, la marque du bandeau suffit : la liste passe avant le logo.
  if (H >= 20) {
    y = drawLogo(cv, y);
    if (roomy) {
      centerText(cv, y, t('Un coffre qui répond,'), C.text);
      centerText(cv, y + 1, t('pas un coffre qu’on ouvre.'), C.dim);
      y += 3;
    }
  }

  const entries = state.contexts;
  const rowH = roomy ? 2 : 1;
  const step = H >= 30 ? rowH + 1 : rowH;
  const pad = roomy ? 1 : 0;
  const bw = Math.min(64, W - 8);
  const bx = Math.floor((W - bw) / 2);
  const by = Math.min(y, H - 6);
  // Le cadre se ferme sur l'avant-dernière rangée ; la dernière porte les touches.
  const room = H - 3 - by - 2 * pad + (step - rowH);
  const visible = Math.max(1, Math.min(entries.length, Math.floor(room / step)));
  const boxH = 2 + 2 * pad + visible * step - (step - rowH);

  cv.box(bx, by, bw, boxH, style(C.border), { round: true });
  cv.put(bx + 2, by, ` ${t('coffres')} `, style(C.accent));

  const start = windowStart(entries.length, state.ctxSel, visible);
  entries.slice(start, start + visible).forEach((entry, offset) => {
    const index = start + offset;
    const selected = state.ctxSel === index;
    const hovered = state.hover?.action === 'folder' && state.hover.key === `home:${index}`;
    const rowY = by + 1 + pad + offset * step;

    cv.zone({ action: 'folder', key: `home:${index}` }, bx + 1, rowY, bw - 2, rowH);

    if (selected) {
      cv.fill(bx + 1, rowY, bw - 2, rowH, style(0, C.bgSel));
      for (let row = 0; row < rowH; row += 1) cv.put(bx + 1, rowY + row, '▎', style(C.accent, C.bgSel));
    } else if (hovered) {
      cv.fill(bx + 1, rowY, bw - 2, rowH, style(0, C.bgBar));
    }
    const bg = selected ? C.bgSel : hovered ? C.bgBar : 0;

    const missing = !entry.remote && entry.fingerprint === '—';
    const kind = entry.remote ? t('distant') : missing ? t('à créer') : t('ce poste');
    const detail = entry.remote
      ? entry.target
      : missing
        ? t('aucun coffre ici — création guidée')
        : t('coffre de cette machine');

    const kindX = bx + bw - 3 - width(kind);
    cv.put(kindX, rowY, kind, style(entry.remote ? C.accent : C.dim, bg));
    cv.put(bx + 4, rowY, index < 9 ? String(index + 1) : ' ', style(selected ? C.accent : C.dim, bg, true));
    cv.put(bx + 7, rowY, truncate(entry.name, Math.max(4, kindX - bx - 9)), style(selected || hovered ? C.bright : C.text, bg, selected));

    if (roomy) {
      cv.put(bx + 7, rowY + 1, truncate(detail, bw - 11), style(C.dim, bg));
    } else {
      const detailX = bx + 7 + Math.min(width(entry.name), 16) + 2;
      const left = kindX - detailX - 2;
      if (left >= 6) cv.put(detailX, rowY, truncate(detail, left), style(C.dim, bg));
    }
  });

  drawKeys(cv, [
    ['↑↓', t('choisir')],
    ['↵', t('ouvrir')],
    ['n', t('relier un coffre')],
    ['r', t('renommer')],
    ['?', t('aide')],
    ['q', t('quitter')],
  ]);
}

function drawSetupWelcome(cv: Canvas, state: ViewState): void {
  drawChrome(cv, state, t('premier lancement'));
  const W = cv.width;
  const H = cv.height;

  let y = HEADER_ROWS + 2;
  y = drawLogo(cv, y);
  if (H >= 24) {
    centerText(cv, y, t('Un coffre qui répond,'), C.text);
    centerText(cv, y + 1, t('pas un coffre qu’on ouvre.'), C.dim);
    y += 3;
  }

  if (y + 1 < H - 12) {
    centerText(cv, y, t('Trois étapes : le coffre, la récupération, les réglages.'), C.dim);
    y += 2;
  }

  const bw = Math.min(64, W - 8);
  const bx = Math.floor((W - bw) / 2);
  // La boîte ne doit pas recouvrir la ligne de titre à 56×15.
  const by = Math.max(HEADER_ROWS, Math.min(y, H - 12));
  cv.box(bx, by, bw, 9, style(C.border), { round: true });
  cv.put(bx + 2, by, t(' démarrer '), style(C.accent));

  const options: Array<[string, string]> = [
    [t('Créer un coffre ici'), t('mot de passe, puis clé de secours')],
    [t('Se connecter à un coffre existant'), t('hôte SSH, puis code d’appairage')],
  ];

  options.forEach(([label, sub], index) => {
    const selected = state.onboardingSel === index;
    const hovered = state.hover?.action === 'folder' && state.hover.key === `onboard:${index}`;
    const rowY = by + 2 + index * 3;

    cv.zone({ action: 'folder', key: `onboard:${index}` }, bx + 1, rowY, bw - 2, 2);

    if (selected) {
      cv.fill(bx + 1, rowY, bw - 2, 2, style(0, C.bgSel));
      cv.put(bx + 1, rowY, '▎', style(C.accent, C.bgSel));
      cv.put(bx + 1, rowY + 1, '▎', style(C.accent, C.bgSel));
    } else if (hovered) {
      cv.fill(bx + 1, rowY, bw - 2, 2, style(0, C.bgBar));
    }
    const bg = selected ? C.bgSel : hovered ? C.bgBar : 0;
    cv.put(bx + 4, rowY, String(index + 1), style(selected ? C.accent : C.dim, bg, true));
    cv.put(bx + 7, rowY, truncate(label, bw - 9), style(selected || hovered ? C.bright : C.text, bg));
    cv.put(bx + 7, rowY + 1, truncate(sub, bw - 9), style(C.dim, bg));
  });

  drawKeys(cv, [
    ['↑↓', t('choisir')],
    ['↵', t('continuer')],
    ['?', t('aide')],
    ['q', t('quitter')],
  ]);
}

function drawSetupCreate(cv: Canvas, state: ViewState): void {
  drawChrome(cv, state, t('étape 1 · créer le coffre'));
  const setup = state.setup;
  const x = 4;
  const compact = cv.height < 24;
  let y = HEADER_ROWS + (compact ? 0 : 1);

  cv.put(x, y, t('Mot de passe maître'), style(C.bright, 0, true));
  y += compact ? 1 : 2;
  const intro = [
    t('Ce mot de passe ouvre le coffre. Il n’est jamais enregistré.'),
    t('Sans lui et sans la clé de secours, les secrets sont illisibles.'),
  ];
  if (cv.height >= 24) {
    for (const line of intro) {
      cv.put(x, y, truncate(line, cv.width - x - 3), style(C.dim));
      y += 1;
    }
    y += 1;
  }

  const rows: Array<[string, string, 0 | 1]> = [
    [t('Mot de passe'), setup.password, 0],
    [t('Confirmation'), setup.confirm, 1],
  ];
  for (const [label, value, index] of rows) {
    const focused = setup.focus === index;
    cv.put(x, y, label, style(focused ? C.bright : C.dim));
    y += 1;
    const fieldW = Math.min(48, cv.width - x - 4);
    const bullets = '•'.repeat(Math.min(value.length, fieldW - 4));
    if (compact) {
      // Deux champs encadrés ne tiennent pas avec la ligne de titre à 56×15 :
      // une ligne de saisie + un filet suffisent, et l'erreur reste visible.
      cv.put(x + 2, y, bullets, style(C.bright));
      if (focused) cv.put(x + 2 + width(bullets), y, '▌', style(C.accent));
      cv.hline(x, y + 1, fieldW, '─', style(focused ? C.accent : C.border));
      y += 2;
    } else {
      cv.box(x, y, fieldW, 3, style(focused ? C.accent : C.border));
      cv.put(x + 2, y + 1, bullets, style(C.bright));
      if (focused) cv.put(x + 2 + width(bullets), y + 1, '▌', style(C.accent));
      y += 4;
    }
  }

  if (setup.error) {
    cv.put(x, y, truncate(setup.error, cv.width - x - 3), style(setup.weak ? C.amber : C.red));
  } else if (state.busy) {
    cv.put(x, y, t('Création du coffre, quelques secondes…'), style(C.accent));
  } else {
    cv.put(x, y, t('12 caractères ou plus. Une phrase entière convient.'), style(C.dim));
  }

  drawKeys(cv, [
    ['↵', setup.focus === 0 ? t('suivant') : t('créer le coffre')],
    ['esc', t('retour')],
  ]);
}

function drawSetupConnect(cv: Canvas, state: ViewState): void {
  const setup = state.setup;
  const x = 4;
  let y = HEADER_ROWS + 1;

  if (setup.connectStep === 'fingerprint') {
    drawChrome(cv, state, t('étape 1 · vérifier le coffre'));
    cv.put(x, y, t('Empreinte du coffre distant'), style(C.bright, 0, true));
    y += 2;
    cv.put(x, y, setup.fingerprint || '—', style(C.accent, 0, true));
    y += 2;
    const lines = [
      t('Compare-la avec celle affichée sur la machine du coffre.'),
      t('Si elle diffère, reviens en arrière : ce n’est pas le bon coffre.'),
    ];
    for (const line of lines) {
      if (y >= cv.height - 3) break;
      cv.put(x, y, truncate(line, cv.width - x - 3), style(C.dim));
      y += 1;
    }
    if (setup.error) cv.put(x, y + 1, truncate(setup.error, cv.width - x - 3), style(C.red));
    drawKeys(cv, [
      ['↵', t('identique, continuer')],
      ['esc', t('retour')],
    ]);
    return;
  }

  const isHost = setup.connectStep === 'host';
  drawChrome(cv, state, isHost ? t('étape 1 · hôte du coffre') : t('étape 1 · code d’appairage'));
  cv.put(x, y, isHost ? t('Hôte SSH') : t('Code d’appairage'), style(C.bright, 0, true));
  y += 2;

  const help = isHost
    ? [
        t('Saisis l’adresse une seule fois. SSH doit déjà fonctionner :'),
        t('connecte-toi une fois à la main et vérifie la clé d’hôte.'),
        t('Sur le coffre, « hush invite » affiche 12 mots, 10 minutes.'),
      ]
    : [
        t('Les 12 mots donnés par « hush invite » sur le coffre.'),
        t('Usage unique. S’ils ont expiré, relance invite là-bas.'),
      ];
  if (cv.height >= 22) {
    for (const line of help) {
      cv.put(x, y, truncate(line, cv.width - x - 3), style(C.dim));
      y += 1;
    }
    y += 1;
  }

  const value = isHost ? setup.host : setup.code;
  const fieldW = Math.min(64, cv.width - x - 4);
  cv.box(x, y, fieldW, 3, style(C.accent));
  const typed = truncateStart(value, fieldW - 5);
  cv.put(x + 2, y + 1, typed, style(C.bright));
  cv.put(x + 2 + width(typed), y + 1, '▌', style(C.accent));
  y += 4;

  if (setup.error) cv.put(x, y, truncate(setup.error, cv.width - x - 3), style(C.red));
  else if (state.busy) cv.put(x, y, 'Connexion…', style(C.accent));
  else if (isHost) cv.put(x, y, 'ex. vps.example.com', style(C.dim));

  drawKeys(cv, [
    ['↵', isHost ? t('vérifier l’hôte') : t('appairer')],
    ['esc', t('retour')],
  ]);
}

/** Dernier écran du premier lancement : bienvenue, et un premier jeton à créer. */
function drawSetupAgent(cv: Canvas, state: ViewState): void {
  drawChrome(cv, state, t('bienvenue'));
  const x = 4;
  const compact = cv.height < 24;
  let y = HEADER_ROWS + 1;

  cv.put(x, y, t('Bienvenue dans Hush'), style(C.accent, 0, true));
  y += compact ? 1 : 2;
  cv.put(x, y, t('Ton coffre est prêt.'), style(C.bright, 0, true));
  y += compact ? 1 : 2;

  const paragraphs = [
    t('Un agent (Claude Code, OpenCode, Codex) n’a accès à rien par défaut.'),
    t('Un jeton lui ouvre certains secrets seulement, pour une durée et un nombre d’usages limités.'),
    t('Tu peux en créer un maintenant, ou plus tard dans Tokens (touche n).'),
  ];
  for (const paragraph of paragraphs) {
    const lines = wrap(paragraph, cv.width - x - 4);
    if (y + lines.length > cv.height - 2) break;
    for (const line of lines) {
      cv.put(x, y, truncate(line, cv.width - x - 4), style(C.dim));
      y += 1;
    }
    y += compact ? 0 : 1;
  }

  drawKeys(cv, [
    ['↵', t('créer un jeton')],
    ['esc', t('plus tard')],
    ['?', t('aide')],
  ]);
}

function drawSetupPrefs(cv: Canvas, state: ViewState): void {
  drawChrome(cv, state, t('étape 3 · réglages'));
  const setup = state.setup;
  const x = 4;
  let y = HEADER_ROWS + 1;

  cv.put(x, y, t('Réglages de ce poste'), style(C.bright, 0, true));
  y += 2;
  if (cv.height >= 22) {
    cv.put(x, y, t('Tu pourras les changer plus tard dans Réglages.'), style(C.dim));
    y += 2;
  }

  const rows: Array<[0 | 1 | 2, string, string, string]> = [
    [0, t('Verrouillage automatique'), formatAutoLock(setup.autoLockMinutes * 60), t('La session se ferme après ce délai sans activité.')],
    [1, t('Presse-papiers'), formatClipboard(setup.clipboardSeconds), t('Une valeur copiée est effacée après ce délai.')],
    [
      2,
      t('Langue'),
      setup.lang === 'en' ? 'English' : 'Français',
      t('La langue de l’interface. Le coffre, lui, ne change pas.'),
    ],
  ];

  for (const [index, label, value, hint] of rows) {
    const selected = setup.prefsSel === index;
    const key = index === 0 ? 'setup:autolock' : index === 1 ? 'setup:clipboard' : 'setup:lang';
    cv.zone({ action: 'button', key }, x - 1, y, cv.width - x - 2, cv.height >= 24 ? 2 : 1);
    if (selected) cv.fill(x - 1, y, cv.width - x - 2, 1, style(0, C.bgSel));
    const bg = selected ? C.bgSel : 0;
    cv.put(x, y, selected ? '▸' : ' ', style(C.accent, bg));
    cv.put(x + 2, y, padEnd(label, 28), style(selected ? C.bright : C.text, bg));
    cv.put(x + 32, y, value, style(C.accent, bg, true));
    y += 1;
    if (cv.height >= 24) {
      cv.put(x + 2, y, truncate(hint, cv.width - x - 6), style(C.dim));
      y += 2;
    }
  }

  y += 1;
  if (y < cv.height - 3) {
    const next = [
      ...wrap(t('Ensuite : n ajoute un secret, y le copie, ^l verrouille.'), cv.width - x - 3),
      t('La session se ferme seule après le délai choisi.'),
    ];
    for (const line of next) {
      if (y >= cv.height - 2) break;
      cv.put(x, y, truncate(line, cv.width - x - 3), style(C.dim));
      y += 1;
    }
  }

  drawKeys(cv, [
    ['←→', t('changer')],
    ['↑↓', t('choisir')],
    ['↵', t('terminer')],
  ]);
}

function drawSidebar(cv: Canvas, state: ViewState, sidebarW: number, folders: Folder[]): void {
  const top = HEADER_ROWS;
  cv.put(2, top, t('CONTEXTE'), style(C.dim));
  cv.put(2, top + 1, truncate(state.context, sidebarW - 3), style(C.bright, 0, true));
  if (state.remote) cv.put(2, top + 2, t('distant · ssh'), style(C.accent));

  const counts = new Map<Folder, number>();
  // Coffre ouvert mais pas encore lu : « 0 » passerait pour une perte de données.
  const known = !state.unlocked || state.list === 'ready' || state.items.length > 0;
  for (const folder of folders) {
    counts.set(
      folder,
      folder === 'all'
        ? state.items.length
        : folder === 'trash'
          ? state.trash.length
          : state.items.filter((item) => item.tags.includes(folder.slice(4))).length,
    );
  }

  // Pendant la frappe comme après validation, la sidebar rappelle le filtre en
  // cours. Le nombre de résultats reste dans la barre de recherche, seul
  // endroit assez large pour les deux (`filtre : gi …` ne dit rien).
  if (state.filter) {
    cv.put(
      2,
      top + (state.remote ? 3 : 2),
      truncate(`${t('filtre')} : ${state.filter}`, sidebarW - 3),
      style(C.accent),
    );
  }

  const startY = (state.remote ? 5 : 4) + HEADER_ROWS - 1;
  const view = Math.max(1, cv.height - 2 - startY + 1);
  const selectedIndex = Math.max(0, folders.indexOf(state.folder));
  const start = windowStart(folders.length, selectedIndex, view);
  // Le compteur porte sur les dossiers, donc il vit sur la bande des dossiers.
  // Posé sur la ligne `CONTEXTE`, il se lisait `CONTEXTE 1/10` et comptait
  // autre chose que ce que le mot désigne. Avec un filtre actif, cette bande
  // porte aussi `filtre : …` : on décale le compteur d'une ligne pour ne pas
  // l'écrire dessus (`filtre : g1/5`).
  const counter = `${selectedIndex + 1}/${folders.length}`;
  // La bande du filtre occupe une rangée de plus, que la saisie soit en cours
  // ou validée : sinon le compteur écrit dessus (`filtre : g1/5`).
  const filtered = Boolean(state.filter);
  cv.put(sidebarW - width(counter) - 1, startY - 1 + (filtered ? -1 : 0), counter, style(C.dim));

  folders.slice(start, start + view).forEach((folder, offset) => {
    const index = start + offset;
    const y = startY + offset;
    const selected = index === selectedIndex;
    const hovered = state.hover?.action === 'folder' && state.hover.key === folder;

    cv.zone({ action: 'folder', key: folder }, 1, y, sidebarW - 1, 1);

    if (selected) cv.fill(1, y, sidebarW - 1, 1, style(0, C.bgSel));
    else if (hovered) cv.fill(1, y, sidebarW - 1, 1, style(0, C.bgBar));

    const bg = selected ? C.bgSel : hovered ? C.bgBar : 0;
    const count = known ? String(counts.get(folder) ?? 0) : '';
    const labelW = Math.max(4, sidebarW - width(count) - 6);

    cv.put(2, y, selected ? '▸' : ' ', style(C.accent, bg));
    cv.put(4, y, truncate(folderLabel(folder), labelW), style(selected ? C.bright : C.text, bg));
    cv.put(sidebarW - 1 - width(count), y, count, style(C.dim, bg));
  });
}

function drawMain(cv: Canvas, state: ViewState): void {
  const W = cv.width;
  const H = cv.height;

  drawChrome(cv, state, state.unlocked ? state.context : t('coffre verrouillé'));

  const sidebarW = Math.min(22, Math.max(16, Math.floor(W * 0.2)));
  cv.vline(sidebarW, HEADER_ROWS, H - HEADER_ROWS - 1, '│', style(C.border));

  const folders: Folder[] = ['all', ...state.tags.map((tag) => `tag:${tag}`), 'trash'];
  drawSidebar(cv, state, sidebarW, folders);

  const listX = sidebarW + 2;
  const avail = W - listX - 2;
  const listEnd = H >= 24 ? H - 7 : H - 2;
  const window = listWindow(state, W, H);
  const visibleRows = window.rows;

  const nameX = listX;
  const modX = W - 16;
  const dateW = 12;
  const tagGap = Math.max(10, Math.min(15, Math.round(avail * 0.18)));
  // Les tags ne valent la place que s'ils peuvent montrer un mot d'au moins six
  // cellules. En dessous, ils se réduisaient à `ci…` sous un en-tête `TAGS` :
  // la date et le type sont plus utiles à cette largeur.
  const tagsFloor = 7;
  // Largeur du type pour un décalage donné du nom. Les tags, quand ils sont
  // dessinés, ferment la colonne du type ; sinon c'est la date.
  const typeWidthAt = (offset: number): number => {
    const start = listX + offset;
    const tags = start + tagGap;
    return Math.min(tags, modX) - start - 1;
  };
  // Place restante pour les tags avec un décalage donné du nom.
  const tagsRoomAt = (offset: number): number => modX - (listX + offset + tagGap) - 1;
  // Au plancher 56, la marge nominale du nom (12) ne laisse que 7 cellules au
  // type : `api_token` (9) débordait sur la date. On rend au type les cellules
  // surnuméraires du nom, une par une, jamais en dessous de 10 — et seulement
  // si les tags n'ont pas déjà la place de vivre.
  // Marge nominale du nom : c'est elle qu'on garde tant que rien ne déborde.
  const nominalOffset = Math.max(12, Math.min(28, Math.round(avail * 0.35)));
  // `api_token` et `crypto_seed` demandent 9 cellules : c'est le seuil à tenir.
  const TYPE_FLOOR = 9;
  let nameOffset = nominalOffset;
  // 1) Un réglage où type ET tags vivent ensemble. 2) Sinon, type seul : on
  // ne rogne le nom que des cellules strictement nécessaires au type.
  while (nameOffset > 12 && typeWidthAt(nameOffset) < TYPE_FLOOR && tagsRoomAt(nameOffset) >= tagsFloor) {
    nameOffset -= 1;
  }
  if (typeWidthAt(nameOffset) < TYPE_FLOOR) {
    nameOffset = nominalOffset;
    while (nameOffset > 10 && typeWidthAt(nameOffset) < TYPE_FLOOR) nameOffset -= 1;
  }
  const typeX = listX + nameOffset;
  const tagsX = typeX + tagGap;
  const showTags = tagsX < modX - 4 && tagsRoomAt(nameOffset) >= tagsFloor;
  const typeEnd = showTags ? tagsX : modX;
  const typeW = Math.max(4, typeEnd - typeX - 1);
  const nameW = typeX - nameX - 1;

  const head = HEADER_ROWS;
  cv.put(nameX, head, t('NOM'), style(C.dim));
  if (typeX < typeEnd - 4) cv.put(typeX, head, t('TYPE'), style(C.dim));
  if (showTags) cv.put(tagsX, head, t('TAGS'), style(C.dim));
  cv.put(modX, head, padStart(t('MODIFIÉ'), dateW), style(C.dim));
  cv.hline(listX, head + 1, W - listX - 3, '─', style(C.border));

  const items = visibleItems(state);
  const offset = window.offset;

  if (items.length === 0) {
    // Verrouillé, la liste est vide parce qu'on a effacé les données, pas
    // parce que le coffre l'est : dire « aucun secret dans ce coffre » au
    // moment où l'utilisateur vient de verrouiller est faux et inquiétant.
    // `status.items` garde le compte réel.
    const count = state.status?.items ?? null;
    const lockedButNotEmpty = !state.unlocked && count !== null && count > 0;
    const unread = state.unlocked && state.list !== 'ready' ? state.list : null;
    const empty = unread
      ? unread === 'pending'
        ? t('lecture du coffre…')
        : t('lecture du coffre impossible')
      : lockedButNotEmpty
      ? count === 1
        ? t('1 secret — déverrouille pour le voir')
        : t('{n} secrets — déverrouille pour les voir', { n: count })
      : state.folder === 'trash'
        ? t('corbeille vide')
        : state.filter
          ? t('aucun résultat pour « {filtre} »', { filtre: state.filter })
          : t('aucun secret dans ce coffre');
    const action = unread
      ? unread === 'failed'
        ? t('r pour réessayer')
        : ''
      : state.filter
      ? t('esc effacer le filtre')
      : state.unlocked
        ? t('n pour ajouter un secret')
        : t('↵ déverrouiller');
    const y = HEADER_ROWS + 3;
    cv.put(listX + 2, y, empty, style(C.dim));
    cv.put(listX + 2, y + 1, action, style(C.accent));
  }

  for (let row = 0; row < visibleRows; row += 1) {
    const index = offset + row;
    const item = items[index];
    if (!item) break;

    const y = HEADER_ROWS + 2 + row;
    const selected = index === state.sel;
    const hovered = state.hover?.action === 'item' && state.hover.key === item.name;

    cv.zone({ action: 'item', key: item.name }, listX - 1, y, W - listX - 1, 1);

    if (selected) {
      cv.fill(listX - 1, y, W - listX - 1, 1, style(0, C.bgSel));
      cv.put(listX - 1, y, '▎', style(C.accent, C.bgSel));
    } else if (hovered) cv.fill(listX - 1, y, W - listX - 1, 1, style(0, C.bgBar));

    const bg = selected ? C.bgSel : hovered ? C.bgBar : 0;

    cv.put(nameX, y, truncate(item.name, nameW, '·'), style(selected || hovered ? C.bright : C.text, bg));

    if (typeX < typeEnd - 4) {
      cv.put(typeX, y, truncate(item.type, typeW, '_'), style(C.dim, bg));
    }

    if (showTags) {
      const tags = item.tags.length ? item.tags.join(',') : '—';
      cv.put(tagsX, y, truncate(tags, Math.max(4, modX - tagsX - 1), ','), style(C.dim, bg));
    }

    cv.put(modX, y, padStart(relativeTime(item.updated_at), dateW), style(selected ? C.text : C.dim, bg));
  }

  // La flèche occupe la dernière cellule du filet : elle le remplace, elle ne
  // le chevauche pas, et elle reste à deux colonnes de la bordure droite.
  if (offset > 0) cv.put(W - 4, HEADER_ROWS + 1, '↑', style(C.accent));
  if (offset + visibleRows < items.length) cv.put(W - 3, listEnd - 1, '↓', style(C.accent));

  // Pendant la saisie, la barre de recherche occupe sa propre rangée, juste
  // au-dessus de la barre d'actions. L'aperçu est remonté d'une ligne pour la
  // laisser respirer : il était dessiné par-dessus, et le champ `/ gi▌`
  // n'apparaissait jamais à l'écran.
  const previewBottom = state.filtering ? H - 3 : H - 2;
  if (H >= 24 && state.unlocked && !state.filtering && items.length > 0) {
    const current = items[state.sel];
    const py = previewBottom - 4;
    cv.box(listX - 1, py, W - listX, 5, style(C.border), { round: true });
    cv.put(listX + 1, py, t(' aperçu '), style(C.dim));

    if (current) {
      const typeChip = current.type;
      let x = listX + 2;
      const renderedName = truncate(current.name, avail - 14);
      cv.put(x, py + 1, renderedName, style(C.bright, 0, true));
      x += width(renderedName) + 2;
      if (x + width(typeChip) + 6 < W - 2) cv.put(x, py + 1, typeChip, style(C.dim));
      cv.put(listX + 2, py + 2, truncate(current.tags.map((tag) => `#${tag}`).join('  ') || t('sans tag'), avail - 4), style(C.dim));
      // L'identifiant entier, tronqué à la largeur de la ligne : un préfixe de
      // 8 caractères ressemblait à un vrai nom.
      cv.put(
        listX + 2,
        py + 3,
        truncate(`${t('modifié {when}', { when: relativeTime(current.updated_at) })} · ${current.id}`, avail - 4),
        style(C.dim),
      );
    } else {
      cv.put(listX + 2, py + 2, t('sélectionne un secret'), style(C.dim));
    }
  }

  if (state.filtering) {
    if (H >= 24) {
      // Pendant la saisie, l'aperçu est posé sur un résultat réel : pas de
      // grand vide en bas de l'écran.
      if (items.length > 0 && state.sel < items.length) {
        const current = items[state.sel]!;
        const py = previewBottom - 4;
        cv.box(listX - 1, py, W - listX, 5, style(C.border), { round: true });
        cv.put(listX + 1, py, t(' aperçu '), style(C.dim));
        const x0 = listX + 2;
        cv.put(x0, py + 2, truncate(`${current.name} · ${current.type}`, W - listX - 4), style(C.dim));
      } else {
        cv.put(listX + 1, previewBottom - 2, t('aucun résultat'), style(C.dim));
      }
    }
    // La recherche est peinte en dernier : rien ne doit la recouvrir.
    drawSearchBar(cv, state, sidebarW + 1);
    drawActionBar(cv, state, [['search', t('valider')], ['back', t('effacer')]]);
  } else if (state.unlocked) {
    drawActionBar(cv, state, [
      // `verrouiller` d'abord : c'est la seule action de sécurité de la barre,
      // et elle doit survivre à la coupe à 56 colonnes.
      ['lock', t('verrouiller')],
      ['help', t('aide')],
      // `ouvrir`, `copier` et `corbeille` ont besoin d'une ligne sélectionnée.
      ...(items.length > 0
        ? ([
            ['open', t('ouvrir')],
            ['copy', t('copier')],
            ['trash', t('corbeille')],
          ] as Array<[TuiAction, string]>)
        : []),
      ['new', t('nouveau')],
      ['search', t('chercher')],
      ['tokens', t('jetons')],
      ['contexts', t('coffres')],
      ['settings', t('réglages')],
    ]);
  } else {
    drawActionBar(cv, state, [
      ['open', t('déverrouiller')],
      ['contexts', t('coffres')],
      ['help', t('aide')],
    ]);
  }
}

/**
 * Barre du bas : `touche  libellé` par action. La touche reste affichée même
 * pour ce qui se clique — sinon on ne sait plus quoi taper au clavier.
 */
function drawActionBar(cv: Canvas, state: ViewState, items: Array<[TuiAction, string]>): void {
  const y = cv.height - 1;
  cv.fill(1, y, cv.width - 2, 1, style(0, C.bgBar));
  cv.put(0, y, '└', style(C.border, C.bgBar));
  cv.put(cv.width - 1, y, '┘', style(C.border, C.bgBar));

  const quit = ` q  ${t('quitter')} `;
  const quitX = cv.width - 2 - width(quit);
  const limit = quitX - 1;

  // Mesurer d'abord : les actions qui ne tiennent pas sont comptées dans un
  // « … +n » au lieu de disparaître sans indice.
  // À 56, `verrouiller` ne tient pas avec ouvrir et l'aide : la touche reste,
  // le libellé complet est dans l'aide (le compteur y mène).
  const compact = cv.width < 80;
  const parts = items.map(([action, label]) => {
    const key = ACTION_KEYS[action];
    return {
      action,
      keyText: key ? ` ${key} ` : '',
      labelText: compact && action === 'lock' ? '' : ` ${label} `,
    };
  });
  const needOf = (part: (typeof parts)[number]): number =>
    width(part.keyText) + width(part.labelText) + 1;
  const gridOf = (part: (typeof parts)[number]): number =>
    Math.ceil(needOf(part) / 4) * 4;
  // Même grid de 4 colonnes en FR et en EN : le nombre d'actions visibles ne
  // dépend plus de la longueur des libellés (P2.26).
  const useGrid = cv.width >= 80;

  let visible = 0;
  let used = 0;
  for (let index = 0; index < parts.length; index += 1) {
    const hiddenAfter = parts.length - index - 1;
    const counter = hiddenAfter > 0 ? width(`… +${hiddenAfter}`) + 2 : 0;
    const need = useGrid ? gridOf(parts[index]!) : needOf(parts[index]!);
    if (2 + used + need + counter > limit) break;
    used += need;
    visible = index + 1;
  }

  let x = 2;
  for (const part of parts.slice(0, visible)) {
    const hot = state.hover?.action === 'button' && state.hover.key === part.action;
    const zoneWidth = width(part.keyText) + width(part.labelText);
    cv.zone({ action: 'button', key: part.action }, x, y, zoneWidth, 1);

    // La touche est mise en avant : c'est elle qu'on cherche du regard.
    cv.put(x, y, part.keyText, hot ? style(C.bright, C.bgSel, true) : style(C.text, C.bgBar, true));
    cv.put(x + width(part.keyText), y, part.labelText, hot ? style(C.text, C.bgSel) : style(C.dim, C.bgBar));

    x += useGrid ? gridOf(part) : zoneWidth + 1;
  }

  const hidden = parts.length - visible;
  if (hidden > 0) {
    const more = `… +${hidden}`;
    // Le compteur ouvre l'aide : les actions repliées restent atteignables à la souris.
    cv.zone({ action: 'button', key: 'help' }, x, y, width(more), 1);
    cv.put(x, y, more, style(C.accent, C.bgBar));
  }

  const quitKey = ' q ';
  const quitLabel = ` ${t('quitter')} `;
  cv.put(quitX, y, quitKey, style(C.bright, C.bgBar, true));
  cv.put(quitX + width(quitKey), y, quitLabel, style(C.dim, C.bgBar));
}

function drawSearchBar(cv: Canvas, state: ViewState, x: number): void {
  const y = cv.height - 2;
  cv.fill(x, y, cv.width - x - 2, 1, style(0, C.bgBar));
  const label = ' / ';
  cv.put(x, y, label, style(C.accent, C.bgBar, true));
  cv.put(x + width(label), y, truncate(state.filter, cv.width - x - width(label) - 3), style(C.bright, C.bgBar));
  cv.put(x + width(label) + width(state.filter), y, '▌', style(C.accent, C.bgBar));
  const count = visibleItems(state).length;
  const hint = count === 1 ? t('1 résultat') : t('{n} résultats', { n: count });
  cv.put(Math.max(x, cv.width - width(hint) - 3), y, hint, style(C.dim, C.bgBar));
}

function drawLockedPanel(cv: Canvas, state: ViewState): void {
  const w = Math.min(54, cv.width - 8);
  const h = 7;
  const x = Math.floor((cv.width - w) / 2);
  const y = Math.floor((cv.height - h) / 2);
  cv.dimBehind();
  // Le chrome est éteint, mais l'état reste lisible en haut à droite : le
  // panneau remplace les onglets, le badge ne disparaît pas avec eux.
  const badge = ` ${t('verrouillé')} `;
  cv.put(cv.width - width(badge) - 2, 1, badge, style(C.red, 0, true));
  cv.box(x, y, w, h, style(C.border), { bg: C.bgModal, round: true });
  // Le badge en haut à droite dit déjà `verrouillé` : le panneau ne le répète
  // pas, il donne les informations que le badge n'a pas (`local`, taille).
  const knownItems = state.status?.items ?? null;
  const sizeLabel =
    knownItems === null
      ? ''
      : knownItems === 1
        ? t(' · 1 secret')
        : t(' · {n} secrets', { n: knownItems });
  cv.put(x + 3, y + 2, `${state.context}${sizeLabel}`, style(C.bright, C.bgModal, true));
  const detail = state.remote
    ? t('coffre distant (ssh)')
    : t('la clé de session n’est plus en mémoire');
  cv.put(x + 3, y + 3, truncate(detail, w - 6), style(C.dim, C.bgModal));
  cv.put(x + 3, y + 5, t('↵ déverrouiller'), style(C.accent, C.bgModal, true));
  const hint = state.remote ? t('c coffres') : t('f clé de secours');
  cv.put(x + w - width(hint) - 3, y + 5, hint, style(C.dim, C.bgModal));
  drawKeys(cv, [
    ['↵', t('déverrouiller')],
    ['c', t('coffres')],
    ...(state.remote ? [] : [['f', t('clé de secours')] as [string, string]]),
    ['s', t('réglages')],
    ['q', t('quitter')],
  ]);
}

const DETAIL_LABEL = 13;

interface DetailLine {
  label: string;
  text: string;
  fg: number;
  bold?: boolean;
}

/**
 * Le corps de la fiche, ligne par ligne, et la fenêtre qui s'en voit. Le rendu
 * et le défilement passent par ici : la valeur et les notes se lisent en entier.
 */
export function detailBody(state: ViewState, cols: number, rows: number): { lines: DetailLine[]; view: number; offset: number; max: number } {
  const item = state.detail;
  const lines: DetailLine[] = [];
  // Sous le nom, le filet et les actions, jusqu'au-dessus de la barre.
  const view = Math.max(1, rows - HEADER_ROWS - 4);
  if (!item) return { lines, view, offset: 0, max: 0 };

  const span = Math.max(8, cols - DETAIL_LABEL - 7);
  const push = (label: string, texts: string[], fg: number, bold = false) =>
    texts.forEach((text, index) => lines.push({ label: index === 0 ? label : '', text, fg, bold }));

  const fields: Array<[string, string]> = [
    [t('Identifiant'), item.username ?? '—'],
    ['URL', item.url ?? '—'],
    ['Tags', item.tags.length ? item.tags.map((tag) => `#${tag}`).join('  ') : '—'],
    [t('Créé'), formatDate(item.created_at)],
    [t('Modifié'), `${formatDate(item.updated_at)}  (${relativeTime(item.updated_at)})`],
    ['ID', item.id],
  ];
  for (const [label, value] of fields) push(label, [truncate(value, span)], C.text);
  // À 56×15, pas de blanc avant la valeur, sinon elle sort de l'écran.
  if (rows >= 20) push('', [''], C.text);

  if (state.revealed) {
    const value = safeLines(item.value).split('\n').flatMap((line) => (line ? wrapHard(line, span) : ['']));
    push(t('Valeur'), value, C.bright, true);
  } else {
    // Longueur fixe : le masque ne doit rien dire de la valeur.
    push(t('Valeur'), ['•'.repeat(12)], C.text);
  }
  if (item.notes) {
    push('', [''], C.text);
    push(t('Notes'), wrap(item.notes, span), C.text);
  }

  const max = Math.max(0, lines.length - view);
  return { lines, view, offset: clamp(state.detailScroll, 0, max), max };
}

function drawDetail(cv: Canvas, state: ViewState): void {
  const item = state.detail;
  drawChrome(cv, state, item ? `${state.context} · ${item.name}` : state.context);

  if (!item) {
    cv.put(3, HEADER_ROWS, 'Chargement…', style(C.dim));
    drawKeys(cv, [['esc', t('retour')]]);
    return;
  }

  const W = cv.width;
  const x = 3;
  const labelW = 13;
  const top = HEADER_ROWS;

  // Nom et type groupés : plus de vide de 98 colonnes entre les deux.
  const typeText = item.type;
  const renderedName = truncate(item.name, Math.max(8, W - x - width(typeText) - 6));
  cv.put(x, top, renderedName, style(C.bright, 0, true));
  const typeX = x + width(renderedName) + 2;
  if (typeX + width(typeText) < W - 2) cv.put(typeX, top, typeText, style(C.dim));
  cv.hline(x, top + 1, W - x - 3, '─', style(C.border));

  const body = detailBody(state, W, cv.height);
  body.lines.slice(body.offset, body.offset + body.view).forEach((line, index) => {
    const y = top + 3 + index;
    if (line.label) cv.put(x, y, padEnd(line.label, labelW), style(C.dim));
    cv.put(x + labelW + 1, y, line.text, style(line.fg, 0, line.bold));
  });

  // Ce qui reste hors de l'écran est annoncé sur le filet du titre.
  const below = body.lines.length - body.offset - body.view;
  if (below > 0 || body.offset > 0) {
    const more = below === 1 ? t('… 1 ligne de plus') : t('… {n} lignes de plus', { n: below });
    const hint = below > 0 ? `${more} · ${body.offset > 0 ? 'PgUp/PgDn' : 'PgDn'}` : 'PgUp';
    cv.put(W - 5 - width(hint), top + 1, ` ${hint} `, style(C.amber));
  }

  if (state.unlocked) {
    drawDetailActions(cv, state);
    drawActionBar(cv, state, [['back', t('retour')]]);
  } else {
    drawActionBar(cv, state, [['open', t('déverrouiller')], ['contexts', t('coffres')], ['back', t('retour')]]);
  }
}

/** Actions secondaires de l'écran détail, en pastilles cliquables. */
function drawDetailActions(cv: Canvas, state: ViewState): void {
  if (!state.detail) return;
  const top = HEADER_ROWS;
  // Une seule rangée, touches comprises : plus de raccourcis répétés sous la
  // valeur. À gauche et dans l'ordre, pour ne jamais perdre révéler/copier.
  // Ordre de priorité quand la place manque : révéler et copier d'abord (ce
  // sont les gestes courants), puis l'historique, puis corbeille et édition.
  // Une action destructive masquée derrière `+n` vaut mieux qu'un `x corbeille`
  // coupé en plein mot, mais elle ne doit pas passer devant l'édition.
  const actions: Array<[string, string]> = [
    // Le libellé décrit l'action disponible maintenant : après `g`, la valeur
    // est visible et la touche la masque. Avant, il restait `g révélé`, qui ne
    // décrit ni l'état ni l'action.
    ['reveal', `g ${state.revealed ? t('masquer') : t('révéler')}`],
    ['copy', `y ${t('copier')}`],
    ['history', `h ${t('historique')}`],
    ['edit', `e ${t('modifier')}`],
    ['trash', `x ${t('corbeille')}`],
    ['back', `esc ${t('retour')}`],
  ];

  // `esc retour` est le seul moyen de sortir : il ne se coupe pas et se place
  // avant les autres. Sans ça, à 56 il mangeait la dernière cellule et
  // `x corbeille` disparaissait au milieu d'un mot, sans compteur lisible.
  const back = actions.find(([key]) => key === 'back');
  const others = actions.filter(([key]) => key !== 'back');

  let x = 3;
  let shown = 0;
  const room = cv.width - 3;

  // La place de `esc retour` est réservée d'abord, à droite de la rangée, et
  // celle du compteur `+n` ensuite : un libellé ne doit jamais finir sous l'un
  // des deux (`h historiqu+2`).
  const backText = back ? ` ${back[1]} ` : '';
  const backW = width(backText);
  const backAt = cv.width - 2 - backW;
  const moreRoom = 3;
  const limit = back ? Math.max(3, backAt - 2) : room;
  const fitLimit = limit - moreRoom;

  for (const [key, label] of others) {
    const text = ` ${label} `;
    if (x + width(text) > fitLimit) break;
    const hot = state.hover?.action === 'button' && state.hover.key === `detail:${key}`;
    cv.zone({ action: 'button', key: `detail:${key}` }, x, top + 2, width(text), 1);
    cv.put(x, top + 2, text, hot ? style(C.bright, C.bgSel) : style(C.text, C.bgBar));
    x += width(text) + 1;
    shown += 1;
  }

  const hidden = others.length - shown;
  if (hidden > 0) {
    // Un compteur explicite, cliquable, qui ouvre l'aide : `…` seul ne dit
    // ni combien d'actions manquent ni comment les trouver.
    const more = `+${hidden}`;
    const at = x;
    if (at + width(more) <= limit) {
      cv.zone({ action: 'button', key: 'help' }, at, top + 2, width(more), 1);
      cv.put(at, top + 2, more, style(C.accent, C.bgBar));
    }
  }

  if (back && backAt >= limit) {
    cv.zone({ action: 'button', key: 'detail:back' }, backAt, top + 2, backW, 1);
    cv.put(backAt, top + 2, backText, style(C.text, C.bgBar));
  }
}

function drawTokens(cv: Canvas, state: ViewState): void {
  const W = cv.width;
  const H = cv.height;
  drawChrome(cv, state, t('{contexte} · jetons d’agents', { contexte: state.context }));
  const x = 3;

  const head = HEADER_ROWS;
  // Colonnes calculées depuis W : à 56, seul le nom et l'état tiennent. Entre
  // 72 et 95, le périmètre et les usages passent sur une seconde rangée sous
  // chaque jeton, au lieu de disparaître silencieusement.
  const wide = W >= 96;
  const twoLine = !wide && W >= 72;
  const showExpire = W >= 72;
  const stateX = W - 12;
  // `USAGES` est aligné sur 7 et finissait exactement sur `ÉTAT` :
  // l'en-tête se lisait `USAGESÉTAT`. Une colonne de marge suffit.
  const usesX = W - 21;
  const expireX = wide ? W - 38 : W - 29;
  const nameW = wide ? 22 : Math.max(8, (showExpire ? expireX : stateX) - x - 3);
  const scopeX = wide ? x + 24 : -1;
  const scopeW = wide ? Math.max(6, expireX - scopeX - 2) : 0;

  cv.put(x, head, t('NOM'), style(C.dim));
  if (wide) cv.put(scopeX, head, t('PÉRIMÈTRE'), style(C.dim));
  if (showExpire) cv.put(expireX, head, t('EXPIRE'), style(C.dim));
  if (wide) cv.put(usesX, head, padStart(t('USAGES'), 7), style(C.dim));
  cv.put(stateX, head, t('ÉTAT'), style(C.dim));
  cv.hline(x, head + 1, W - x - 3, '─', style(C.border));

  if (state.tokens.length === 0) {
    cv.put(x, HEADER_ROWS + 3, t('aucun jeton'), style(C.dim));
    cv.put(x, HEADER_ROWS + 5, t('n pour créer un jeton'), style(C.dim));
  }

  const maxRows = Math.max(2, H - 14);
  const rowH = twoLine ? 2 : 1;
  const perPage = twoLine ? Math.max(1, Math.floor(maxRows / 2)) : maxRows;
  const offset = Math.max(0, Math.min(state.tokenSel - perPage + 1, state.tokens.length - perPage));
  const start = Math.max(0, Math.min(offset, state.tokenSel));

  state.tokens.slice(start, start + perPage).forEach((token, index) => {
    const absolute = start + index;
    const selected = absolute === state.tokenSel;
    const hovered = state.hover?.action === 'item' && state.hover.key === `token:${token.id}`;
    const y = head + 2 + index * rowH;

    cv.zone({ action: 'item', key: `token:${token.id}` }, 2, y, W - 4, rowH);

    if (selected) {
      cv.fill(2, y, W - 4, rowH, style(0, C.bgSel));
      cv.put(2, y, '▎', style(C.accent, C.bgSel));
    } else if (hovered) {
      cv.fill(2, y, W - 4, rowH, style(0, C.bgBar));
    }
    const bg = selected ? C.bgSel : hovered ? C.bgBar : 0;

    cv.put(x, y, truncate(token.name, nameW, '·'), style(selected || hovered ? C.bright : C.text, bg, selected));
    if (wide) cv.put(scopeX, y, truncate(tokenScope(token), scopeW, '·'), style(C.dim, bg));
    if (showExpire) cv.put(expireX, y, truncate(formatDate(token.expires_at), 16), style(C.dim, bg));
    if (wide) cv.put(usesX, y, padStart(token.uses_left === null ? '∞' : String(token.uses_left), 7), style(C.dim, bg));

    const color =
      token.status === 'actif' ? C.green : token.status === 'épuisé' ? C.amber : C.dim;
    cv.put(stateX, y, truncate(t(token.status), W - stateX - 4), style(color, bg));

    if (twoLine) {
      const subY = y + 1;
      const quota = token.uses_left === null ? '∞' : String(token.uses_left);
      cv.put(
        x + 2,
        subY,
        truncate(`${t('PÉRIMÈTRE')} ${tokenScope(token)}`, usesX - x - 16, '·'),
        style(C.dim, bg),
      );
      cv.put(usesX - 8, subY, t('USAGES'), style(C.dim, bg));
      cv.put(usesX, subY, padStart(quota, 7), style(C.dim, bg));
    }
  });

  // Flèches dans la gouttière réservée à droite (la colonne d'état s'arrête
  // deux colonnes avant la bordure).
  if (start > 0) cv.put(W - 3, head + 2, '↑', style(C.accent));
  if (start + perPage < state.tokens.length) {
    cv.put(W - 3, head + 2 + perPage * rowH - 1, '↓', style(C.accent));
  }

  const token = state.tokens[state.tokenSel];
  const panel = tokenPanel(W, H, state.tokens.length);
  const by = panel.by;
  const bh = panel.bh;

  if (token && bh >= 5) {
    cv.box(2, by, W - 4, bh, style(C.border), { round: true });
    cv.put(4, by, ` ${token.name} `, style(C.bright));

    const rows: Array<[string, string]> = [
      [t('Créé'), formatDate(token.created_at)],
      [t('Expire'), `${formatDate(token.expires_at)}  (${remaining(token.expires_at)})`],
      [t('Types autorisés'), token.types.length ? token.types.join(', ') : t('tous')],
      [t('Tags'), token.tags.length ? token.tags.map((tag) => `#${tag}`).join('  ') : '—'],
      [t('Items'), token.items.length ? token.items.join(', ') : '—'],
      [
        t('Dernier usage'),
        token.last_used_at ? `${formatDate(token.last_used_at)}  (${relativeTime(token.last_used_at)})` : t('jamais'),
      ],
      [
        t('Quota'),
        token.uses_left === null
          ? t('illimité')
          : token.uses_left === 1
            ? t('1 usage restant')
            : t('{n} usages restants', { n: token.uses_left }),
      ],
    ];

    const capacity = Math.max(1, panel.capacity);
    // Le panneau ne tient pas toujours à 56×15 : quatre champs restaient
    // annoncés par `… n de plus` sans aucun moyen de les atteindre. ↑↓ fait
    // défiler le panneau dès qu'il ne tient pas en entier.
    const scroll = rows.length > capacity;
    const maxOffset = Math.max(0, rows.length - capacity);
    const offset = scroll ? Math.min(Math.max(0, state.tokenOffset), maxOffset) : 0;
    const shown = rows.slice(offset, offset + capacity);
    shown.forEach(([label, value], index) => {
      const y = by + 1 + index;
      cv.put(4, y, padEnd(label, 16), style(C.dim));
      cv.put(22, y, truncate(value, W - 27), style(C.text));
    });
    if (scroll) {
      // Les flèches vivent dans la gouttière, jamais sur une valeur : `↑` en
      // haut quand on peut remonter, `↓` en bas quand on peut descendre.
      if (offset > 0) cv.put(W - 3, by + 1, '↑', style(C.accent));
      if (offset < maxOffset) cv.put(W - 3, by + bh - 2, '↓', style(C.accent));
    }
  }

  if (state.unlocked) {
    drawActionBar(cv, state, [
      ['new', t('nouveau')],
      ['back', t('retour')],
      // Une action sans cible ne s'annonce pas : `↵ révoquer` sur une liste
      // vide promettait une destruction que rien ne pouvait exécuter.
      ...(state.tokens.length > 0
        ? ([['rotate', t('renouveler')], ['open', t('révoquer')]] as Array<[TuiAction, string]>)
        : []),
      // Seulement s'il y a quelque chose à effacer.
      ...(state.tokens.some((token) => token.status !== 'actif')
        ? ([['clean', t('nettoyer')]] as Array<[TuiAction, string]>)
        : []),
    ]);
  } else {
    drawActionBar(cv, state, [['open', t('déverrouiller')], ['back', t('retour')]]);
  }
}

function drawContexts(cv: Canvas, state: ViewState): void {
  drawChrome(cv, state, t('coffres connus'));
  const W = cv.width;
  const x = 3;

  const head = HEADER_ROWS;
  cv.put(x + 2, head, t('NOM'), style(C.dim));
  cv.put(x + 16, head, t('CIBLE'), style(C.dim));
  cv.put(x + 42, head, t('EMPREINTE'), style(C.dim));
  cv.hline(x, head + 1, W - x - 3, '─', style(C.border));

  const first = head + 2;
  const view = Math.max(1, cv.height - 2 - first + 1);
  const start = windowStart(state.contexts.length, state.ctxSel, view);
  const end = Math.min(state.contexts.length, start + view);
  state.contexts.slice(start, end).forEach((entry, offset) => {
    const index = start + offset;
    const selected = index === state.ctxSel;
    const hovered = state.hover?.action === 'item' && state.hover.key === `ctx:${entry.name}`;
    const y = first + offset;

    cv.zone({ action: 'item', key: `ctx:${entry.name}` }, 2, y, W - 4, 1);

    if (selected) {
      cv.fill(2, y, W - 4, 1, style(0, C.bgSel));
      cv.put(2, y, '▎', style(C.accent, C.bgSel));
    } else if (hovered) {
      cv.fill(2, y, W - 4, 1, style(0, C.bgBar));
    }
    const bg = selected ? C.bgSel : hovered ? C.bgBar : 0;

    cv.put(x, y, `${entry.current ? '●' : entry.default ? '*' : ' '} ${truncate(entry.name, 13)}`, style(selected || hovered ? C.bright : C.text, bg, selected));
    cv.put(x + 16, y, truncate(entry.target, 24), style(entry.remote ? C.accent : C.dim, bg));
    cv.put(x + 42, y, truncate(entry.fingerprint, W - x - 44), style(C.dim, bg));
  });

  const entry = state.contexts[state.ctxSel];
  if (entry) {
    const y = first + (end - start);
    if (y < cv.height - 2) {
      cv.put(x, y, entry.remote ? t('coffre distant {target} — r pour renommer', { target: entry.target }) : t('coffre de cette machine'), style(C.dim));
    }
  }

  drawActionBar(cv, state, [
    ['open', t('utiliser')],
    ['clients', t('appareils')],
    ['back', t('retour')],
  ]);
}

function drawClients(cv: Canvas, state: ViewState): void {
  drawChrome(cv, state, t('{context} · appareils appairés', { context: state.context }));
  const W = cv.width;
  const x = 3;

  const head = HEADER_ROWS;
  // La date va jusqu'à la bordure : pas de colonnes vides entre le label et la
  // date. `ID` survit de 84 colonnes comme étiquette, puis sur une seconde
  // rangée au-delà de cette largeur.
  const pairedW = 16;
  const seenW = 12;
  const twoLine = W >= 84;
  const idH = twoLine ? 2 : 1;
  const seenX = W - seenW - 4;
  const pairedX = seenX - pairedW - 3;
  const showId = twoLine;
  const idX = x + 24;
  const idW = showId ? Math.max(13, pairedX - idX - 2) : 0;
  const labelW = showId ? 22 : Math.max(10, pairedX - x - 2);

  cv.put(x, head, t('APPAREIL'), style(C.dim));
  if (showId) cv.put(idX, head, t('ID'), style(C.dim));
  cv.put(pairedX, head, t('APPAIRÉ'), style(C.dim));
  cv.put(seenX, head, t('VU'), style(C.dim));
  cv.hline(x, head + 1, W - x - 3, '─', style(C.border));

  if (state.clients.length === 0) {
    cv.put(x, head + 2, t('aucun appareil appairé'), style(C.dim));
    // Une ligne par machine quand les deux ne tiennent pas côte à côte.
    const help = t('sur ce coffre : hush invite — sur l’autre machine : hush connect');
    const parts = width(help) <= W - x - 3 ? [help] : help.split(' — ').flatMap((part) => wrap(part, W - x - 3));
    parts.forEach((line, index) => cv.put(x, head + 4 + index, line, style(C.dim)));
  }

  const first = head + 2;
  const view = Math.max(1, cv.height - 2 - first + 1);
  const perPage = Math.max(1, twoLine ? Math.floor(view / 2) : view);
  const start = windowStart(state.clients.length, state.clientSel, perPage);
  const end = Math.min(state.clients.length, start + perPage);
  state.clients.slice(start, end).forEach((client, offset) => {
    const index = start + offset;
    const selected = index === state.clientSel;
    const hovered = state.hover?.action === 'item' && state.hover.key === `client:${client.id}`;
    const y = first + offset * Math.max(1, idH);

    cv.zone({ action: 'item', key: `client:${client.id}` }, 2, y, W - 4, Math.max(1, idH));

    if (selected) {
      cv.fill(2, y, W - 4, Math.max(1, idH), style(0, C.bgSel));
      cv.put(2, y, '▎', style(C.accent, C.bgSel));
    } else if (hovered) {
      cv.fill(2, y, W - 4, Math.max(1, idH), style(0, C.bgBar));
    }
    const bg = selected ? C.bgSel : hovered ? C.bgBar : 0;

    cv.put(x, y, truncate(client.label || '—', labelW), style(selected || hovered ? C.bright : C.text, bg));
    if (showId) cv.put(idX, y, truncate(client.id, idW), style(C.dim, bg));
    cv.put(pairedX, y, truncate(formatDate(client.paired_at), 16), style(C.dim, bg));
    cv.put(seenX, y, truncate(client.last_seen_at ? relativeTime(client.last_seen_at) : t('jamais'), seenW), style(C.dim, bg));
    if (idH === 2) {
      const subY = y + 1;
      cv.put(x + 2, subY, truncate(`${t('ID')} ${client.id}`, Math.max(8, W - x - 6)), style(C.dim, bg));
    }
  });

  drawActionBar(cv, state, [
    // Rien à révoquer sur une liste vide : l'action n'est pas annoncée.
    ...(state.clients.length > 0 ? ([['open', t('révoquer')]] as Array<[TuiAction, string]>) : []),
    ['back', t('retour')],
  ]);
}

const OUTCOME_TEXT: Record<AuditOutcome, string> = { ok: 'ok', denied: 'refusé', error: 'échec' };

/** Objet d'une action qui ne vise pas un secret, pour la colonne CIBLE. */
const TARGET_BY_ACTION: Record<string, string> = {
  unlock: 'coffre',
  lock: 'coffre',
  'auto-lock': 'réglages',
  'token.create': 'jeton',
  'token.rotate': 'jeton',
  'token.revoke': 'jeton',
  'audit.export': 'journal',
  'audit.prune': 'journal',
  backup: 'sauvegarde',
  restore: 'sauvegarde',
  invite: 'appairage',
  pair: 'appairage',
  unpair: 'appareil',
  passwd: 'coffre',
  recover: 'coffre',
  'recovery-key': 'coffre',
};

/**
 * Géométrie du panneau de détail des jetons, partagée par le rendu et les
 * touches : si les deux la recalculent séparément, le défilement se décale.
 */
export function tokenPanel(
  cols: number,
  rows: number,
  tokenCount: number,
): { by: number; bh: number; capacity: number } {
  const wide = cols >= 96;
  const twoLine = !wide && cols >= 72;
  const rowH = twoLine ? 2 : 1;
  const head = HEADER_ROWS;
  const maxRows = Math.max(2, rows - 14);
  const perPage = twoLine ? Math.max(1, Math.floor(maxRows / 2)) : maxRows;
  const visible = Math.min(perPage, tokenCount);
  const by = head + 2 + visible * rowH + 1;
  const bh = Math.min(11, rows - by - 1);
  return { by, bh, capacity: Math.max(1, bh - 2) };
}

function drawAudit(cv: Canvas, state: ViewState): void {
  drawChrome(cv, state, t('{contexte} · journal d’audit', { contexte: state.context }));
  const W = cv.width;
  const H = cv.height;
  const x = 3;
  const report = state.audit;

  // Ligne d'état de la chaîne, au-dessus du tableau.
  const narrow = W < 84;
  const head = HEADER_ROWS + 2;
  if (report) {
    const position = `${state.auditSel + 1}/${report.total}`;
    const room = W - x - 6 - width(position) - 2;
    // À 56, ` · refus et échecs seulement` était coupé en `refus…`, ce qui ne
    // dit plus ce qui est filtré. Le drapeau `d` de la barre le dit déjà.
    const filter = state.auditDenied ? (narrow ? t(' · refus') : t(' · refus et échecs seulement')) : '';
    if (report.state === 'altéré') {
      cv.put(
        x,
        HEADER_ROWS,
        truncate(t('✗ journal altéré · {v}', { v: report.problems[0] ?? '' }), room + 2),
        style(C.red, 0, true),
      );
    } else {
      const pending = report.unanchored
        ? report.unanchored === 1
          ? t(' · 1 récente pas encore ancrée')
          : t(' · {n} récentes pas encore ancrées', { n: report.unanchored })
        : '';
      const header =
        report.total === 1
          ? t('journal intègre · 1 entrée{pending}{filter}', { pending, filter })
          : t('journal intègre · {n} entrées{pending}{filter}', { n: report.total, pending, filter });
      cv.put(x, HEADER_ROWS, '✓', style(C.green, 0, true));
      cv.put(x + 2, HEADER_ROWS, truncate(header, room), style(C.dim));
    }
    cv.put(W - width(position) - 3, HEADER_ROWS, position, style(C.dim));
  }

  // Étroit : date courte, résultat réduit à une marque ; le détail est en dessous.
  const cols = narrow
    ? { date: x + 2, actor: x + 15, action: x + 31, target: x + 43, result: -1 }
    : { date: x, actor: x + 18, action: x + 38, target: x + 54, result: W - 13 };
  const widths = narrow
    ? { actor: 14, action: 10, target: Math.max(4, W - x - 48) }
    : { actor: 18, action: 15, target: Math.max(8, cols.result - cols.target - 4) };
  cv.put(cols.date, head, 'DATE', style(C.dim));
  cv.put(cols.actor, head, t('ACTEUR'), style(C.dim));
  cv.put(cols.action, head, 'ACTION', style(C.dim));
  cv.put(cols.target, head, truncate(t('CIBLE'), widths.target), style(C.dim));
  if (!narrow) cv.put(cols.result, head, t('RÉSULTAT'), style(C.dim));
  cv.hline(x, head + 1, W - x - 3, '─', style(C.border));

  const entries = report?.entries ?? [];
  if (report && entries.length === 0) {
    cv.put(x, head + 3, state.auditDenied ? t('aucun refus ni échec') : t('journal vide'), style(C.dim));
  }

  const top = head + 2;
  // Le détail sous la liste occupe une boîte de 3 à 5 rangées. À 56×15, lui
  // donner 5 rangées ne laissait qu'une seule entrée visible et le détail ne
  // s'affichait même pas (`bh >= 5` toujours faux). On réserve d'abord le
  // détail que l'écran peut afficher, puis on donne le reste à la liste.
  const wantsDetail = H >= 15;
  const detailH = H >= 20 ? 5 : 3;
  const maxRows = Math.max(1, H - top - (wantsDetail ? detailH + 2 : 2));
  const offset = clamp(state.auditSel - maxRows + 1, 0, Math.max(0, entries.length - maxRows));

  entries.slice(offset, offset + maxRows).forEach((entry, index) => {
    const absolute = offset + index;
    const selected = absolute === state.auditSel;
    const hovered = state.hover?.action === 'item' && state.hover.key === `audit:${entry.seq}`;
    const y = top + index;

    cv.zone({ action: 'item', key: `audit:${entry.seq}` }, 2, y, W - 4, 1);
    if (selected) {
      cv.fill(2, y, W - 4, 1, style(0, C.bgSel));
      cv.put(2, y, '▎', style(C.accent, C.bgSel));
    } else if (hovered) {
      cv.fill(2, y, W - 4, 1, style(0, C.bgBar));
    }
    const bg = selected ? C.bgSel : hovered ? C.bgBar : 0;
    const fg = selected || hovered ? C.bright : C.text;

    const color = entry.outcome === 'ok' ? C.green : C.red;
    if (narrow) {
      cv.put(
        x,
        y,
        entry.outcome === 'ok' ? '✓' : '✗',
        style(selected || hovered ? C.bright : color, bg, true),
      );
    }
    cv.put(cols.date, y, narrow ? formatDate(entry.ts).slice(5) : formatDate(entry.ts), style(C.dim, bg));
    cv.put(cols.actor, y, truncate(displayActor(entry), widths.actor), style(entry.actor.kind === 'token' ? C.accent : fg, bg));
    cv.put(cols.action, y, truncate(entry.action, widths.action), style(fg, bg));
    // Pour les actions qui ne visent pas un secret (`unlock`, `token.create`,
    // `auto-lock`), `—` laissait croire à une information manquante. On nomme
    // l'objet réel de l'action quand il n'y a pas d'item.
    const target = entry.item
      ? (entry.item.name ?? entry.item.id?.slice(0, 8) ?? '—')
      : t(TARGET_BY_ACTION[entry.action] ?? 'coffre');
    cv.put(cols.target, y, truncate(target, widths.target), style(fg, bg));
    if (!narrow) {
      // Glyphe + mot à toutes les largeurs où la colonne existe : la couleur
      // n'est jamais le seul porteur du sens. Sur la ligne sélectionnée, le
      // rouge sur `bgSel` tombe sous 4,5:1 : le glyphe et le mot suffisent.
      cv.put(
        cols.result,
        y,
        truncate(`${entry.outcome === 'ok' ? '✓' : '✗'} ${t(OUTCOME_TEXT[entry.outcome])}`, W - cols.result - 5),
        style(selected || hovered ? C.bright : color, bg),
      );
    }
  });

  // Gouttière de défilement : la colonne de résultat s'arrête avant W-3.
  if (offset > 0) cv.put(W - 3, top, '↑', style(C.accent));
  if (offset + maxRows < entries.length) {
    cv.put(W - 3, top + Math.min(maxRows, entries.length) - 1, '↓', style(C.accent));
  }

  // Détail de l'entrée choisie : le message complet ne tient pas dans le tableau.
  const entry = entries[state.auditSel];
  const listBottom = top + Math.min(maxRows, Math.max(entries.length, 1));
  const bh = Math.min(5, H - listBottom - 2);
  const by = Math.max(listBottom + 1, H - bh - 1);
  if (entry && detailH > 0 && bh >= 3) {
    cv.box(2, by, W - 4, bh, style(C.border), { round: true });
    cv.put(4, by, ` n°\u00A0${entry.seq} `, style(C.bright));
    // À 56×15 la boîte ne fait que trois rangées : une seule ligne de contenu.
    // On garde le résultat, qui porte le sens, plutôt que trois lignes tronquées.
    const compact = bh < 5;
    const rows: Array<[string, string]> = compact
      ? [[
          t('Résultat'),
          `${t(OUTCOME_TEXT[entry.outcome])}${entry.detail ? ` · ${entry.detail}` : entry.actor_label ? ` · ${displayActor(entry)}` : ''}`,
        ]]
      : [
          [t('Quand'), `${formatDate(entry.ts)}  (${relativeTime(entry.ts)})`],
          [t('Qui'), displayActor(entry)],
          [t('Résultat'), `${t(OUTCOME_TEXT[entry.outcome])}${entry.detail ? ` · ${entry.detail}` : ''}`],
        ];
    rows.forEach(([label, value], index) => {
      const y = by + 1 + index;
      if (y >= by + bh - 1) return;
      cv.put(4, y, padEnd(label, compact ? 10 : 10), style(C.dim));
      cv.put(compact ? 15 : 15, y, truncate(value, W - 20), style(entry.outcome !== 'ok' && label === t('Résultat') ? C.red : C.text));
    });
  }

  drawActionBar(cv, state, [
    ['denied', state.auditDenied ? t('tout afficher') : t('refus seulement')],
    ['export', t('exporter')],
    ['back', t('retour')],
  ]);
}

function drawHelp(cv: Canvas, state: ViewState): void {
  drawChrome(cv, state, t('aide'));
  const x = 3;
  // Deux colonnes seulement si toutes les sections tiennent : sinon une
  // colonne défilable, parce qu'à 56 × 15 l'ancien rendu était vide.
  const columns = cv.width >= 96 && cv.height >= 28 ? 2 : 1;
  const colWidth = Math.floor((cv.width - x * 2) / columns);

  const sections: Array<[string, Array<[string, string]>]> = [
    [
      t('Navigation'),
      [
        ['↑ ↓  j k', t('monter / descendre')],
        ['← →  h l', t('changer de dossier')],
        ['↵', t('ouvrir')],
        ['esc', t('retour / annuler')],
        ['/', t('chercher')],
        ['q', t('quitter')],
      ],
    ],
    [
      t('Souris'),
      [
        [t('clic'), t('onglet, dossier, secret')],
        [t('molette'), t('défiler la liste ou la fiche')],
        [t('survol'), t('les cibles s’allument')],
      ],
    ],
    [
      t('Secrets'),
      [
        ['n', t('nouveau secret')],
        ['g', t('révéler la valeur')],
        ['y', t('copier dans le presse-papiers')],
        ['e', t('modifier')],
        ['x', t('mettre à la corbeille / purger')],
        ['r', t('restaurer (dans la corbeille)')],
        ['h', t('historique et rollback')],
      ],
    ],
    [
      t('Coffre et agents'),
      [
        ['t', t('jetons d’agents')],
        ['n / o / x', t('créer, renouveler, révoquer')],
        ['C', t('effacer les jetons révoqués, expirés ou épuisés')],
        ['c', t('coffres connus')],
        ['n / i / a', t('appairer, inviter, créer ici')],
        ['r', t('renommer un coffre distant')],
        ['p', t('appareils appairés')],
        ['a', t('journal d’audit (d : refus seulement, e : exporter)')],
        ['v', t('demandes d’accès (o accorde, x refuse)')],
        ['s', t('réglages, mot de passe, diagnostic')],
        ['f', t('mot de passe oublié (coffre verrouillé)')],
        ['^l', t('verrouiller la session')],
      ],
    ],
    [
      t('Sécurité'),
      [
        ['session', t('la clé reste dans le démon')],
        [t('distant'), t('mot de passe en mémoire seulement')],
        [t('verrou'), t('auto-lock du démon de session')],
        [t('corbeille'), t('suppression réversible')],
        [t('purge'), t('suppression définitive')],
      ],
    ],
  ];

  const top = HEADER_ROWS + 1;
  // La barre d'actions occupe H-1 : la dernière rangée de contenu est H-2.
  const bottom = cv.height - 2;

  if (columns > 1) {
    let y = top;
    let column = 0;

    for (const [title, rows] of sections) {
      if (y + rows.length + 3 > bottom) {
        column += 1;
        y = top;
      }
      if (column >= columns) break;

      const cx = x + column * colWidth;
      cv.put(cx, y, title.toUpperCase(), style(C.dim, 0, true));
      y += 1;

      for (const [key, label] of rows) {
        cv.put(cx, y, padEnd(key, 10), style(C.bright, C.bgBar));
        cv.put(cx + 12, y, truncate(label, colWidth - 14), style(C.text));
        y += 1;
      }

      y += 1;
    }
  } else {
    const lines: Array<{ title?: string; key?: string; label?: string }> = [];
    for (const [title, rows] of sections) {
      lines.push({ title });
      for (const [key, label] of rows) lines.push({ key, label });
      lines.push({});
    }

    const view = Math.max(1, bottom - top + 1);
    const offset = clamp(state.helpOffset, 0, Math.max(0, lines.length - view));
    const position = `${Math.min(offset + 1, lines.length)}/${lines.length}`;
    cv.put(cv.width - 2 - width(position), HEADER_ROWS, position, style(C.dim));

    lines.slice(offset, offset + view).forEach((line, index) => {
      const y = top + index;
      if (line.title) {
        cv.put(x, y, line.title.toUpperCase(), style(C.dim, 0, true));
      } else if (line.key) {
        cv.put(x, y, padEnd(line.key, 10), style(C.bright, C.bgBar));
        cv.put(x + 12, y, truncate(line.label ?? '', cv.width - x - 14), style(C.text));
      }
    });

    if (offset > 0) cv.put(cv.width - 3, top, '↑', style(C.accent));
    if (offset + view < lines.length) cv.put(cv.width - 3, bottom, '↓', style(C.accent));
  }

  drawActionBar(cv, state, [['back', t('retour')], ['help', t('fermer')]]);
}

// ---------------------------------------------------------------- paramètres

function drawSettings(cv: Canvas, state: ViewState): void {
  drawChrome(cv, state, t('Réglages'));
  const W = cv.width;
  const x = 3;
  const labelW = Math.min(34, Math.max(18, W - x - 16));

  const top = HEADER_ROWS;
  const counter = `${state.settingsSel + 1}/${SETTINGS_ITEMS.length}`;

  // La ligne de titre du chrome porte déjà « Réglages » : pas de doublon.
  cv.put(W - width(counter) - 4, top, counter, style(C.dim));
  cv.hline(x, top + 1, W - x - 3, '─', style(C.border));

  const rows: Array<{ header?: string; item?: (typeof SETTINGS_ITEMS)[number] }> = [
    { header: t('SESSION') },
    { item: 'autolock' },
    { item: 'rotate-autolock' },
    { item: 'clipboard' },
    { header: t('AGENTS') },
    { item: 'request-popup' },
    { item: 'approval-window' },
    { header: t('INTERFACE') },
    { item: 'language' },
    { item: 'mouse' },
    { item: 'whats-new' },
    { item: 'news' },
    { header: t('COFFRE') },
    { item: 'passwd' },
    { item: 'recovery-key' },
    { item: 'recover' },
    { item: 'doctor' },
  ];

  const paintItem = (item: (typeof SETTINGS_ITEMS)[number], index: number, y: number): void => {
    const selected = state.settingsSel === index;
    const hovered = state.hover?.action === 'button' && state.hover.key === `settings:${item}`;
    cv.zone({ action: 'button', key: `settings:${item}` }, x - 1, y, W - x - 2, 1);
    if (selected) cv.fill(x - 1, y, W - x - 2, 1, style(0, C.bgSel));
    else if (hovered) cv.fill(x - 1, y, W - x - 2, 1, style(0, C.bgBar));
    const bg = selected ? C.bgSel : hovered ? C.bgBar : 0;
    const value =
      item === 'autolock'
        ? formatAutoLock(state.settings.autoLockSeconds * 60)
        : item === 'rotate-autolock'
          ? state.settings.pendingAutoLock === null
            ? t('à jour')
            : t('en attente')
          : item === 'language'
            ? state.settings.lang === 'en'
              ? 'English'
              : 'Français'
            : item === 'clipboard'
              ? formatClipboard(state.settings.preferences.clipboardClearSeconds)
              : isToggle(item)
                ? state.settings.preferences[TOGGLES[item]]
                  ? t('activé')
                  : t('désactivé')
                : '↵';
    cv.put(x, y, selected ? '▸' : ' ', style(C.accent, bg));
    cv.put(x + 2, y, padEnd(settingsLabel(item), labelW - 2), style(selected || hovered ? C.bright : C.text, bg));
    cv.put(x + labelW + 1, y, truncate(value, W - x - labelW - 4), style(selected ? C.accent : C.dim, bg, selected));
  };


  // Fenêtre autour de l'item sélectionné : à 56 × 15, un item hors écran ne
  // doit plus être pilotable à l'aveugle.
  const first = top + 2;
  const bottom = cv.height - 3;
  const available = Math.max(1, bottom - first + 1);
  const view = rows.length > available ? Math.max(1, available - 1) : available;
  const selectedRow = Math.max(0, rows.findIndex((row) => row.item === SETTINGS_ITEMS[state.settingsSel]));
  const start = windowStart(rows.length, selectedRow, view);
  const end = Math.min(rows.length, start + view);

  let y = first;
  for (let index = start; index < end; index += 1) {
    const row = rows[index]!;
    if (row.header) cv.put(x, y, row.header, style(C.dim, 0, true));
    else if (row.item) {
      const itemIndex = SETTINGS_ITEMS.indexOf(row.item);
      if (itemIndex >= 0) paintItem(row.item, itemIndex, y);
    }
    y += 1;
  }

  if (start > 0) cv.put(W - 3, first, '↑', style(C.accent));
  if (end < rows.length) cv.put(W - 3, bottom, '↓', style(C.accent));

  // Les infos du coffre ne prennent la place que si toute la liste tient.
  // À 56×15, la liste remplit le cadre et les infos restent dans le titre :
  // pas de 16 lignes vides sous une note (P2.25).
  if (end === rows.length) {
    const info = `${state.context} · ${state.settings.hostname || '—'} · ${state.settings.vaultPath || '—'}`;
    cv.put(x, top + 1, truncate(info, W - x - 4), style(C.dim));
  }

  // La sortie passe avant les réglages : à 56 colonnes, `esc` doit rester
  // annoncé même si `−`/`+` passent derrière le compteur.
  drawActionBar(cv, state, [
    ['back', t('retour')],
    ['help', t('aide')],
    ['settings-up', t('moins')],
    ['settings-down', t('plus')],
  ]);
}

// ---------------------------------------------------------------- modales

function modalBox(cv: Canvas, wanted: number, height: number): { x: number; y: number; w: number; h: number } {
  const w = Math.min(wanted, cv.width - 6);
  // La ligne de titre et la barre d'actions doivent rester hors de la boîte.
  const h = Math.min(height, cv.height - HEADER_ROWS - 1);
  const x = Math.floor((cv.width - w) / 2);
  // Ne jamais poser le haut de la boîte sur le filet de l'en-tête.
  const y = Math.max(HEADER_ROWS, Math.floor((cv.height - h) / 2));

  cv.dimBehind();
  cv.box(x, y, w, h, style(C.border), { bg: C.bgModal, round: true });

  return { x, y, w, h };
}

/** Rangées de contenu entre la première ligne (y+2) et la ligne d'aide (y+h-3). */
function modalRows(box: { h: number }): number {
  return Math.max(0, box.h - 4);
}

/** Première ligne d'une fenêtre de `size` rangées qui contient `sel`. */
function windowStart(total: number, sel: number, size: number): number {
  return clamp(sel - Math.floor(size / 2), 0, Math.max(0, total - size));
}

function modalTitle(
  cv: Canvas,
  box: { x: number; y: number },
  title: string,
  color: number = C.accent,
): void {
  cv.put(box.x + 2, box.y, ` ${title} `, style(color, C.bgModal, true));
}

function modalKeys(cv: Canvas, box: { x: number; y: number; w: number; h: number }, pairs: Array<[string, string]>): void {
  const y = box.y + box.h - 2;
  const esc = pairs.find(([key]) => key === 'esc');
  const rest = esc ? pairs.filter((pair) => pair !== esc) : pairs;
  let limit = box.x + box.w - 2;

  if (esc) {
    const text = `${esc[0]} ${esc[1]}`;
    const ex = box.x + box.w - 2 - width(text);
    cv.put(ex, y, esc[0], style(C.accent, C.bgModal, true));
    cv.put(ex + width(esc[0]) + 1, y, esc[1], style(C.dim, C.bgModal));
    limit = ex - 2;
  }

  let x = box.x + 3;
  let hidden = 0;
  for (const [key, label] of rest) {
    const text = `${key} ${label}`;
    if (x + width(text) > limit) {
      hidden += 1;
      continue;
    }
    cv.put(x, y, key, style(C.accent, C.bgModal, true));
    cv.put(x + width(key) + 1, y, label, style(C.dim, C.bgModal));
    x += width(text) + 3;
  }
  if (hidden > 0 && x + 1 <= limit) cv.put(x, y, '…', style(C.dim, C.bgModal));
}

function drawModal(cv: Canvas, state: ViewState, modal: Modal): void {
  switch (modal.kind) {
    case 'unlock':
      drawUnlock(cv, state, modal);
      break;
    case 'form':
      drawForm(cv, modal);
      break;
    case 'confirm':
      drawConfirm(cv, modal);
      break;
    case 'history':
      drawHistory(cv, modal);
      break;
    case 'token':
      drawToken(cv, modal);
      break;
    case 'invite':
      drawInvite(cv, modal.words, modal.expiresAt);
      break;
    case 'recovery':
      drawRecovery(cv, modal.words, modal.fingerprint);
      break;
    case 'init':
      drawInit(cv, modal);
      break;
    case 'connect':
      drawConnect(cv, modal);
      break;
    case 'notice':
      drawNotice(cv, modal.title, modal.lines);
      break;
    case 'news':
      drawNews(cv, state, modal);
      break;
    case 'rename':
      drawRename(cv, modal);
      break;
    case 'token-create':
      drawTokenCreate(cv, modal);
      break;
    case 'passwd':
      drawPasswd(cv, modal);
      break;
    case 'recover':
      drawRecover(cv, modal);
      break;
    case 'recovery-key':
      drawRecoveryKey(cv, modal);
      break;
    case 'proposal':
      drawProposal(cv, modal);
      break;
    case 'request':
      drawRequest(cv, modal);
      break;
    case 'doctor':
      drawDoctor(cv, modal);
      break;
  }
}

function drawUnlock(
  cv: Canvas,
  state: ViewState,
  modal: Extract<Modal, { kind: 'unlock' }>,
): void {
  const box = modalBox(cv, 58, 10);
  modalTitle(cv, box, t('déverrouiller'));

  cv.put(box.x + 3, box.y + 2, `${state.context}`, style(C.bright, C.bgModal, true));
  cv.put(
    box.x + 3,
    box.y + 3,
    state.remote ? t('mot de passe envoyé par SSH, gardé en mémoire') : t('mot de passe maître'),
    style(C.dim, C.bgModal),
  );

  cv.put(box.x + 3, box.y + 5, t('Mot de passe'), style(C.dim, C.bgModal));
  const fieldX = box.x + 17;
  const fieldW = box.w - 20;
  cv.box(fieldX, box.y + 4, fieldW, 3, style(C.accent), { bg: C.bgModal });
  const bullets = '•'.repeat(Math.min(modal.input.length, fieldW - 4));
  cv.put(fieldX + 2, box.y + 5, bullets, style(C.bright, C.bgModal));
  cv.put(fieldX + 2 + width(bullets), box.y + 5, '▌', style(C.accent, C.bgModal));

  if (modal.error) cv.put(box.x + 3, box.y + 7, truncate(modal.error, box.w - 6), style(C.red, C.bgModal));

  modalKeys(cv, box, [
    ['↵', t('ouvrir')],
    ['esc', t('annuler')],
    ['^c', t('quitter')],
  ]);
}

function drawForm(cv: Canvas, modal: Extract<Modal, { kind: 'form' }>): void {
  const box = modalBox(cv, 68, Math.max(11, FORM_LABELS.length + 5));
  modalTitle(cv, box, modal.mode === 'add' ? t('nouveau secret') : t('modifier {v}', { v: modal.original ?? '' }));

  const labels = FORM_LABELS;
  const labelX = box.x + 3;
  const fieldX = box.x + 17;
  const fieldW = box.w - 20;
  const fields = modal.fields;
  const values = [
    fields.name,
    fields.type,
    fields.value,
    fields.username,
    fields.url,
    fields.tags,
    fields.notes,
  ];

  // Une rangée par champ, en gardant la ligne d'aide : à 56 × 15 les sept
  // champs ne tiennent pas, donc la fenêtre suit le champ sélectionné.
  const room = Math.max(1, box.h - 5);
  const first = windowStart(labels.length, modal.focus, room);
  const last = Math.min(labels.length, first + room);

  labels.slice(first, last).forEach((label, offset) => {
    const index = first + offset;
    const y = box.y + 2 + offset;
    const focused = modal.focus === index;

    if (focused) {
      cv.fill(box.x + 1, y, box.w - 2, 1, style(0, C.bgSel));
      cv.put(box.x + 1, y, '▎', style(C.accent, C.bgSel));
    }

    const bg = focused ? C.bgSel : C.bgModal;
    cv.put(labelX, y, padEnd(t(label), 13), style(focused ? C.bright : C.dim, bg));

    let display = values[index] ?? '';
    // La valeur reste masquée, y compris pendant la saisie. Le nombre de lignes
    // dit qu'un collage (clé SSH, .env) est arrivé en entier.
    if (index === 2 && display) {
      const lines = display.split('\n').length;
      display = '•'.repeat(Math.min(24, width(display))) + (lines > 1 ? ` ${t('({n} lignes)', { n: lines })}` : '');
    }
    if (index === 1) display = `‹ ${display} ›`;
    if (!display) display = index === 1 ? '‹ password ›' : '—';

    // Saisie : on montre la fin (là où l'on tape) précédée de « … » ; au repos,
    // le début suivi de « … ». Dans les deux cas on voit que le texte continue.
    const typing = focused && index !== 1;
    const shown = typing ? truncateStart(display, fieldW - 3) : truncate(display, fieldW - 2);
    cv.put(fieldX, y, shown, style(focused ? C.bright : C.text, bg, focused));
    if (typing) cv.put(fieldX + width(shown), y, '▌', style(C.accent, bg));
  });

  const hint =
    modal.focus === labels.length - 1
      ? t('↵ enregistrer')
      : modal.focus === 5
        ? t('tab / ↑↓ champ · ←→ tags existants · « , » un autre')
        : t('tab / ↑↓ champ · ←→ type · ↵ suivant');
  const text = last - first < labels.length ? `${modal.focus + 1}/${labels.length} · ${hint}` : hint;

  if (modal.error) {
    cv.put(box.x + 3, box.y + box.h - 3, truncate(modal.error, box.w - 6), style(C.red, C.bgModal));
  } else {
    cv.put(box.x + 3, box.y + box.h - 3, truncate(text, box.w - 6), style(C.dim, C.bgModal));
  }

  modalKeys(cv, box, [
    ['↵', modal.focus === labels.length - 1 ? t('enregistrer') : t('suivant')],
    ['esc', t('annuler')],
  ]);
}

function drawConfirm(cv: Canvas, modal: Extract<Modal, { kind: 'confirm' }>): void {
  const lines = wrap(modal.message, 52);
  // Hauteur déduite du message : plus de lignes vides avant les touches.
  const box = modalBox(cv, 60, 4 + Math.min(lines.length, 7));
  modalTitle(cv, box, modal.title, C.amber);

  const room = Math.max(1, box.h - 4);
  const truncated = lines.length > room;
  const shown = lines.slice(0, truncated ? Math.max(1, room - 1) : room);
  shown.forEach((line, index) => {
    cv.put(box.x + 3, box.y + 2 + index, line, style(C.text, C.bgModal));
  });

  if (truncated) {
    cv.put(
      box.x + 3,
      box.y + 2 + shown.length,
      t('… {n} de plus', { n: lines.length - shown.length }),
      style(C.amber, C.bgModal),
    );
  }

  modalKeys(cv, box, [
    ['y', t('oui')],
    ['n', t('non')],
    ['esc', t('annuler')],
  ]);
}

function drawHistory(cv: Canvas, modal: Extract<Modal, { kind: 'history' }>): void {
  const box = modalBox(cv, 66, Math.min(18, 6 + modal.versions.length));
  modalTitle(cv, box, t('historique · {name}', { name: modal.name }));

  cv.put(box.x + 3, box.y + 2, 'V', style(C.dim, C.bgModal));
  cv.put(box.x + 7, box.y + 2, 'DATE', style(C.dim, C.bgModal));
  cv.put(box.x + 26, box.y + 2, t('CHANGEMENTS'), style(C.dim, C.bgModal));

  // Le plus récent en haut : le client renvoie l'historique du plus ancien au
  // plus récent, et `reverse()` le remettait dans cet ordre — la sélection
  // démarrait donc sur v1 alors que la version courante était en bas.
  const rows = modal.versions.slice().sort((a, b) => b.version - a.version);
  const room = Math.max(1, box.h - 5);
  const windowed = rows.length > room;
  const size = Math.max(1, windowed ? room - 1 : room);
  const first = windowStart(rows.length, modal.sel, size);
  const last = Math.min(rows.length, first + size);

  // `actuelle` occupe la fin de la rangée : les changements s'arrêtent avant,
  // sinon le mot était écrit par-dessus à 56 colonnes.
  const badgeW = width(` ${t('actuelle')} `);
  const showBadge = box.w >= 56;
  const changesW = showBadge ? box.w - 30 - badgeW : box.w - 30;

  rows.slice(first, last).forEach((version, offset) => {
    const index = first + offset;
    const y = box.y + 3 + offset;
    const selected = index === modal.sel;
    if (selected) {
      cv.fill(box.x + 1, y, box.w - 2, 1, style(0, C.bgSel));
      cv.put(box.x + 1, y, '▎', style(C.accent, C.bgSel));
    }
    const bg = selected ? C.bgSel : C.bgModal;
    cv.put(box.x + 3, y, padEnd(`v${version.version}`, 3), style(selected ? C.bright : C.text, bg));
    cv.put(box.x + 7, y, padEnd(formatDate(version.createdAt), 18), style(C.dim, bg));
    cv.put(
      box.x + 26,
      y,
      truncate(version.changes.map((change) => t(change)).join(', ') || '—', Math.max(4, changesW)),
      style(selected ? C.text : C.dim, bg),
    );
    if (version.current && showBadge) {
      cv.put(box.x + box.w - badgeW - 2, y, ` ${t('actuelle')} `, style(C.green, bg));
    }
  });

  if (windowed) {
    cv.put(
      box.x + 3,
      box.y + box.h - 3,
      t('… {n} de plus', { n: rows.length - (last - first) }),
      style(C.amber, C.bgModal),
    );
  }

  modalKeys(cv, box, [
    ['↑↓', t('version')],
    ['↵', t('revenir à cette version')],
    ['esc', t('fermer')],
  ]);
}

function drawToken(cv: Canvas, modal: Extract<Modal, { kind: 'token' }>): void {
  // Hauteur demandée : assez pour les six informations confortablement. La
  // boîte réelle peut être plus courte (plancher 56 × 15) ; toutes les rangées
  // se calculent alors depuis `box.h`, jamais en absolu.
  const wanted = modal.sensitive.length ? 11 : 10;
  const box = modalBox(cv, 66, wanted);
  modalTitle(cv, box, modal.title);

  const expires = formatDate(modal.expiresAt).slice(0, 10);
  const wrapped =
    modal.wrapped === 1
      ? t('1 clé d’items emballée · expire {date}', { date: expires })
      : t('{n} clés d’items emballées · expire {date}', { n: modal.wrapped, date: expires });

  // Rangées disponibles entre le titre et la barre de touches.
  const top = box.y + 2;
  const keysRow = box.y + box.h - 2;
  const lastRow = keysRow - 1;

  // L'avertissement est prioritaire : c'est la seule ligne qui dit quels
  // secrets sensibles sont partis avec le jeton. Il ne doit jamais tomber sur
  // la barre de touches ni être coupé par elle.
  const sensitiveLine = modal.sensitive.length
    ? modal.sensitiveCovered
      ? t('attention : {list}', { list: modal.sensitive.join(', ') })
      : t('non couverts (Sensibles : non) : {list}', { list: modal.sensitive.join(', ') })
    : null;

  if (box.h >= 11) {
    cv.put(box.x + 3, top, modal.name, style(C.bright, C.bgModal, true));
    cv.put(box.x + 3, top + 2, t('Jeton — affiché une seule fois :'), style(C.dim, C.bgModal));
    cv.put(box.x + 3, top + 3, truncate(modal.token, box.w - 6), style(C.bright, C.bgModal, true));
    cv.put(box.x + 3, top + 5, truncate(wrapped, box.w - 6), style(C.dim, C.bgModal));
    if (sensitiveLine && lastRow >= top + 6) {
      cv.put(box.x + 3, top + 6, truncate(sensitiveLine, box.w - 6), style(C.amber, C.bgModal));
    }
  } else {
    // Boîte courte : le nom, puis le libellé et le jeton, l'avertissement juste
    // avant les touches. La date cède la première quand il manque une rangée.
    cv.put(box.x + 3, top, modal.name, style(C.bright, C.bgModal, true));
    cv.put(box.x + 3, top + 1, truncate(t('Jeton — affiché une seule fois :'), box.w - 6), style(C.dim, C.bgModal));
    cv.put(box.x + 3, top + 2, truncate(modal.token, box.w - 6), style(C.bright, C.bgModal, true));
    const wrappedRow = top + 3;
    if (lastRow > wrappedRow + (sensitiveLine ? 1 : 0)) {
      cv.put(box.x + 3, wrappedRow, truncate(wrapped, box.w - 6), style(C.dim, C.bgModal));
    }
    if (sensitiveLine) {
      cv.put(box.x + 3, lastRow, truncate(sensitiveLine, box.w - 6), style(C.amber, C.bgModal));
    }
  }

  modalKeys(cv, box, [
    ['y', t('copier')],
    ['esc', t('fermer')],
  ]);
}

function drawInvite(cv: Canvas, words: string[], expiresAt: number): void {
  const box = modalBox(cv, 70, 13);
  modalTitle(cv, box, t('code d’appairage'));

  const texts = words.map((word, index) => `${String(index + 1).padStart(2)}. ${word}`);
  const slot = clamp(Math.max(...texts.map((text) => width(text))) + 2, 8, 16);
  const columns = Math.max(1, Math.floor((box.w - 6) / slot));

  cv.put(
    box.x + 3,
    box.y + 2,
    truncate(t('À saisir sur l’autre machine, une seule fois :'), box.w - 6),
    style(C.dim, C.bgModal),
  );

  const room = Math.max(1, box.h - 6);
  const shown = Math.min(words.length, room * columns);
  for (let index = 0; index < shown; index += 1) {
    const row = Math.floor(index / columns);
    const column = index % columns;
    cv.put(
      box.x + 3 + column * slot,
      box.y + 3 + row,
      padEnd(texts[index]!, slot),
      style(C.bright, C.bgModal),
    );
  }

  let status = t('expire {expiresAt}', { expiresAt: formatDate(expiresAt) });
  if (shown < words.length) {
    status += ` · ${t('… {n} de plus', { n: words.length - shown })}`;
  }
  cv.put(box.x + 3, box.y + box.h - 3, truncate(status, box.w - 6), style(C.amber, C.bgModal));
  modalKeys(cv, box, [['esc', t('fermer')]]);
}

function recoveryTexts(words: string[]): string[] {
  return words.map((word, index) => `${String(index + 1).padStart(2)}. ${word}`);
}

/** Colonnes et hauteur nécessaires pour montrer tous les mots sans les couper. */
function recoveryLayout(
  cols: number,
  words: string[],
): { texts: string[]; slot: number; columns: number; rows: number; needed: number } {
  const texts = recoveryTexts(words);
  const widest = texts.reduce((max, text) => Math.max(max, width(text)), 0);
  const slot = clamp(widest + 2, 8, 16);
  // Sous 70 colonnes, une seule colonne : ces mots sont recopiés à la main.
  const boxWidth = Math.min(70, cols - 6);
  const columns = cols < 70 ? 1 : Math.max(1, Math.min(4, Math.floor((boxWidth - 6) / slot)));
  const rows = Math.max(1, Math.ceil(words.length / columns));
  return { texts, slot, columns, rows, needed: rows + 9 };
}

/**
 * Vrai si la clé de secours peut être affichée en entier. Faux à 56 × 15 : la
 * modale refuse alors de montrer 24 mots tronqués et « n » ne doit pas les perdre.
 */
export function recoveryFits(cols: number, rows: number, words: string[]): boolean {
  if (cols < 56 || rows < 15 || words.length === 0) return false;
  return recoveryLayout(cols, words).needed <= rows - 4;
}

function drawRecovery(cv: Canvas, words: string[], fingerprint: string): void {
  const { texts, slot, columns, rows, needed } = recoveryLayout(cv.width, words);
  const fits = needed <= cv.height - 4;

  if (!fits) {
    const box = modalBox(cv, 70, 11);
    modalTitle(cv, box, t('clé de secours'), C.amber);
    const message = wrap(
      t('La fenêtre est trop petite pour afficher les {n} mots sans les couper.', { n: words.length }),
      box.w - 6,
    );
    message.slice(0, Math.max(1, box.h - 6)).forEach((line, index) => {
      cv.put(box.x + 3, box.y + 2 + index, line, style(C.amber, C.bgModal, true));
    });
    cv.put(
      box.x + 3,
      box.y + box.h - 2,
      truncate(t('Agrandis le terminal pour les voir.'), box.w - 6),
      style(C.dim, C.bgModal),
    );
    return;
  }

  const box = modalBox(cv, 70, needed);
  modalTitle(cv, box, t('clé de secours'), C.green);

  cv.put(box.x + 3, box.y + 2, t('{n} mots — affichés une seule fois.', { n: words.length }), style(C.bright, C.bgModal, true));
  cv.put(box.x + 3, box.y + 3, t('Garde-les hors de la machine.'), style(C.dim, C.bgModal));

  for (let index = 0; index < texts.length; index += 1) {
    const row = Math.floor(index / columns);
    const column = index % columns;
    cv.put(
      box.x + 3 + column * slot,
      box.y + 5 + row,
      padEnd(texts[index]!, slot),
      style(C.bright, C.bgModal),
    );
  }

  cv.put(
    box.x + 3,
    box.y + rows + 6,
    truncate(t('empreinte du coffre : {fingerprint}', { fingerprint }), box.w - 6),
    style(C.accent, C.bgModal),
  );
  modalKeys(cv, box, [['n', t("j’ai noté, continuer")]]);
}

function drawInit(cv: Canvas, modal: Extract<Modal, { kind: 'init' }>): void {
  const box = modalBox(cv, 56, 10);
  modalTitle(cv, box, t('créer un coffre'));

  const rows: Array<[string, string, number]> = [
    [t('Mot de passe'), modal.password, 0],
    [t('Confirmation'), modal.confirm, 1],
  ];

  rows.forEach(([label, value, index]) => {
    const focused = modal.focus === index;
    const y = box.y + 2 + index * 2;
    cv.put(box.x + 3, y, label, style(focused ? C.bright : C.dim, C.bgModal));
    cv.box(box.x + 3, y + 1, box.w - 6, 1, style(C.border), { bg: C.bgModal });
    const bullets = '•'.repeat(Math.min(value.length, box.w - 12));
    cv.put(box.x + 5, y + 1, bullets, style(C.bright, C.bgModal));
    if (focused) cv.put(box.x + 5 + width(bullets), y + 1, '▌', style(C.accent, C.bgModal));
  });

  if (modal.error) {
    cv.put(box.x + 3, box.y + 7, truncate(modal.error, box.w - 6), style(modal.weak ? C.amber : C.red, C.bgModal));
  } else {
    cv.put(box.x + 3, box.y + 7, t('12 caractères minimum recommandé'), style(C.dim, C.bgModal));
  }

  modalKeys(cv, box, [
    ['↵', modal.focus === 0 ? t('suivant') : t('créer')],
    ['esc', t('annuler')],
  ]);
}

function drawRename(cv: Canvas, modal: Extract<Modal, { kind: 'rename' }>): void {
  const box = modalBox(cv, 62, 11);
  modalTitle(cv, box, t('renommer un coffre'));

  cv.put(box.x + 3, box.y + 2, t('Nouveau nom pour « {name} »', { name: modal.from }), style(C.dim, C.bgModal));

  // Boîte rognée à 15 rangées : le champ remonte d'une pour laisser deux lignes d'aide.
  const top = box.y + (box.h < 11 ? 3 : 4);
  cv.box(box.x + 3, top, box.w - 6, 3, style(C.accent), { bg: C.bgModal });
  const typed = truncateStart(modal.input, box.w - 13);
  cv.put(box.x + 5, top + 1, typed, style(C.bright, C.bgModal));
  cv.put(box.x + 5 + width(typed), top + 1, '▌', style(C.accent, C.bgModal));

  if (modal.error) {
    cv.put(box.x + 3, top + 3, truncate(modal.error, box.w - 6), style(C.red, C.bgModal));
  } else {
    wrap(t('Seul ce poste le voit : le coffre distant ne change pas.'), box.w - 6)
      .slice(0, 2)
      .forEach((line, index) => cv.put(box.x + 3, top + 3 + index, line, style(C.dim, C.bgModal)));
  }

  modalKeys(cv, box, [
    ['↵', t('renommer')],
    ['esc', t('annuler')],
  ]);
}

function drawConnect(cv: Canvas, modal: Extract<Modal, { kind: 'connect' }>): void {
  const box = modalBox(cv, 62, 10);
  modalTitle(cv, box, t('appairer un coffre distant'));

  if (modal.step === 'fingerprint') {
    cv.put(box.x + 3, box.y + 2, t('Empreinte du coffre distant :'), style(C.dim, C.bgModal));
    cv.put(box.x + 3, box.y + 4, modal.fingerprint ?? '—', style(C.bright, C.bgModal, true));
    cv.put(box.x + 3, box.y + 6, t('Compare-la avec l’écran du coffre.'), style(C.amber, C.bgModal));
    modalKeys(cv, box, [
      ['↵', t('identique, continuer')],
      ['esc', t('annuler')],
    ]);
    return;
  }

  const isHost = modal.step === 'host';
  cv.put(box.x + 3, box.y + 2, isHost ? t('Hôte SSH du coffre') : t('Code d’appairage (12 mots)'), style(C.dim, C.bgModal));

  const value = isHost ? modal.host : modal.code;
  cv.box(box.x + 3, box.y + 4, box.w - 6, 3, style(C.accent), { bg: C.bgModal });
  const typed = truncateStart(value, box.w - 13);
  cv.put(box.x + 5, box.y + 5, typed, style(C.bright, C.bgModal));
  cv.put(box.x + 5 + width(typed), box.y + 5, '▌', style(C.accent, C.bgModal));

  if (modal.error) {
    cv.put(box.x + 3, box.y + 7, truncate(modal.error, box.w - 6), style(C.red, C.bgModal));
  } else if (isHost) {
    cv.put(box.x + 3, box.y + 7, 'ex. vps.example.com', style(C.dim, C.bgModal));
  }

  modalKeys(cv, box, [
    ['↵', isHost ? t('vérifier') : t('appairer')],
    ['esc', t('annuler')],
  ]);
}

/**
 * Champ de mot de passe. Avec la place, un vrai cadre de 3 lignes (comme
 * `drawUnlock`) ; sinon une ligne + un filet, plutôt qu'un cadre invisible.
 */
function secretField(
  cv: Canvas,
  x: number,
  y: number,
  w: number,
  label: string,
  value: string,
  focused: boolean,
  framed = true,
): void {
  const labelW = 14;
  const fieldX = x + labelW;
  const fieldW = Math.max(1, w - labelW - 3);
  const bullets = '•'.repeat(Math.min(value.length, fieldW));

  if (framed) {
    cv.box(x, y, w, 3, style(focused ? C.accent : C.border), { bg: C.bgModal });
    cv.put(x + 2, y + 1, padEnd(label, labelW - 2), style(focused ? C.bright : C.dim, C.bgModal));
    cv.put(fieldX, y + 1, bullets, style(C.bright, C.bgModal));
    if (focused) cv.put(fieldX + width(bullets), y + 1, '▌', style(C.accent, C.bgModal));
    return;
  }

  cv.put(x, y, padEnd(label, labelW), style(focused ? C.bright : C.dim, C.bgModal));
  cv.put(fieldX, y, bullets, style(C.bright, C.bgModal));
  if (focused) cv.put(fieldX + width(bullets), y, '▌', style(C.accent, C.bgModal));
  cv.hline(x, y + 1, w, '─', style(focused ? C.accent : C.border, C.bgModal));
}

function drawTokenCreate(cv: Canvas, modal: Extract<Modal, { kind: 'token-create' }>): void {
  const box = modalBox(cv, 68, Math.max(11, TOKEN_FIELD_COUNT + 5));
  modalTitle(cv, box, t('nouveau jeton'));
  const values = [
    modal.fields.name,
    modal.fields.tags,
    modal.fields.items,
    modal.fields.types,
    modal.fields.ttl,
    modal.fields.uses,
    modal.fields.sensitive === 'oui' ? t('oui') : t('non'),
  ];
  const fields = tokenFields();
  // Comme le formulaire de secret : sur un terminal bas, la fenêtre suit le champ.
  const room = Math.max(1, box.h - 5);
  const first = windowStart(fields.length, modal.focus, room);
  fields.slice(first, first + room).forEach((label, offset) => {
    const index = first + offset;
    const y = box.y + 2 + offset;
    const focused = modal.focus === index;
    const selector = (TOKEN_SELECTS as readonly number[]).includes(index);
    if (focused) {
      cv.fill(box.x + 1, y, box.w - 2, 1, style(0, C.bgSel));
      cv.put(box.x + 1, y, '▎', style(C.accent, C.bgSel));
    }
    const bg = focused ? C.bgSel : C.bgModal;
    cv.put(box.x + 3, y, padEnd(label, 10), style(focused ? C.bright : C.dim, bg));
    const raw = values[index] || (index === 3 ? t('tous') : '—');
    const display = selector ? `‹ ${raw} ›` : raw;
    const typing = focused && !selector;
    const shown = typing ? truncateStart(display, box.w - 19) : truncate(display, box.w - 18);
    cv.put(box.x + 14, y, shown, style(focused ? C.bright : C.text, bg, focused));
    if (typing) cv.put(box.x + 14 + width(shown), y, '▌', style(C.accent, bg));
  });
  const hint =
    modal.error ??
    (modal.focus === 1
      ? t('← → tags existants · « , » pour en ajouter un autre')
      : modal.focus === 2
        ? t('← → items existants · « , » pour en ajouter un autre')
        : modal.focus === 6
          ? t('oui : couvre aussi mots de passe, clés et jetons d’API tagués')
          : (TOKEN_SELECTS as readonly number[]).includes(modal.focus)
            ? t('← → pour choisir')
            : t('au moins un tag ou un item'));
  const text = !modal.error && room < fields.length ? `${modal.focus + 1}/${fields.length} · ${hint}` : hint;
  cv.put(box.x + 3, box.y + box.h - 3, truncate(text, box.w - 6), style(modal.error ? C.red : C.dim, C.bgModal));
  modalKeys(cv, box, [
    ['←→', t('choisir')],
    ['↵', modal.focus === TOKEN_FIELD_COUNT - 1 ? t('créer') : t('suivant')],
    ['esc', t('annuler')],
  ]);
}

function drawPasswd(cv: Canvas, modal: Extract<Modal, { kind: 'passwd' }>): void {
  // La hauteur ne tient pas sous le titre à 56×15 : les cadres passent en
  // ligne + filet plutôt que d'être coupés par la hauteur réduite.
  const framed = cv.height >= 24;
  const box = modalBox(cv, 56, framed ? 14 : 11);
  modalTitle(cv, box, modal.forced ? t('choisis ton mot de passe') : t('changer le mot de passe'));
  const rows: Array<[string, string, number]> = [
    [t('Actuel'), modal.current, 0],
    [t('Nouveau'), modal.next, 1],
    [t('Confirmation'), modal.confirm, 2],
  ];
  const step = framed ? 3 : 2;
  rows.forEach(([label, value, index]) => {
    secretField(cv, box.x + 3, box.y + 2 + index * step, box.w - 6, label, value, modal.focus === index, framed);
  });
  if (modal.error) cv.put(box.x + 3, box.y + box.h - 3, truncate(modal.error, box.w - 6), style(C.red, C.bgModal));
  modalKeys(cv, box, [
    ['↵', modal.focus < 2 ? t('suivant') : t('changer')],
    ...(modal.forced ? [] : ([['esc', t('annuler')]] as Array<[string, string]>)),
  ]);
}

function drawRecover(cv: Canvas, modal: Extract<Modal, { kind: 'recover' }>): void {
  const box = modalBox(cv, 68, 16);
  modalTitle(cv, box, t('mot de passe oublié'));
  const rows: Array<[string, string, boolean]> = [
    [t('24 mots'), modal.phrase, false],
    [t('Nouveau mot de passe'), '•'.repeat(Math.min(modal.next.length, 24)), true],
    [t('Confirmation'), '•'.repeat(Math.min(modal.confirm.length, 24)), true],
    [t('Nouvelle clé de secours'), modal.replace ? t('oui') : t('non'), true],
  ];
  const step = box.h >= 12 ? 2 : 1;
  rows.forEach(([label, value, masked], index) => {
    const y = box.y + 2 + index * step;
    const focused = modal.focus === index;
    if (focused) cv.fill(box.x + 1, y, box.w - 2, 1, style(0, C.bgSel));
    const bg = focused ? C.bgSel : C.bgModal;
    cv.put(box.x + 3, y, padEnd(label, 24), style(focused ? C.bright : C.dim, bg));
    const shown = masked ? value : value || '—';
    cv.put(box.x + 28, y, truncate(shown, box.w - 32), style(C.bright, bg));
    if (focused && index !== 3) cv.put(box.x + 28 + width(truncate(shown, box.w - 33)), y, '▌', style(C.accent, bg));
  });
  if (modal.error) cv.put(box.x + 3, box.y + box.h - 3, truncate(modal.error, box.w - 6), style(C.red, C.bgModal));
  modalKeys(cv, box, [
    ['↵', modal.focus < 3 ? t('suivant') : t('récupérer')],
    ['←→', t('clé')],
    ['esc', t('annuler')],
  ]);
}

function drawRecoveryKey(cv: Canvas, modal: Extract<Modal, { kind: 'recovery-key' }>): void {
  const box = modalBox(cv, 62, 11);
  modalTitle(cv, box, t('nouvelle clé de secours'), C.amber);
  cv.put(box.x + 3, box.y + 2, t('Les 24 anciens mots ne fonctionneront plus.'), style(C.text, C.bgModal));
  secretField(cv, box.x + 3, box.y + 4, box.w - 6, t('Mot de passe actuel'), modal.password, true, false);
  if (modal.error) cv.put(box.x + 3, box.y + 8, truncate(modal.error, box.w - 6), style(C.red, C.bgModal));
  modalKeys(cv, box, [
    ['↵', t('générer')],
    ['esc', t('annuler')],
  ]);
}

/** Texte de l'avertissement de périmètre, ou null s'il n'y a rien à signaler. */
function requestWarning(request: Extract<Modal, { kind: 'request' }>['request']): string | null {
  const sensitive = request.sensitive.length > 0;
  const broad = request.kind === 'tag' && (request.matches ?? 0) > 1;
  if (!sensitive && !broad) return null;

  if (sensitive) {
    const list = request.sensitive.join(', ');
    return `⚠ ${
      request.sensitive.length === 1
        ? t('inclut 1 secret sensible : {list}', { list })
        : t('inclut {n} secrets sensibles : {list}', { n: request.sensitive.length, list })
    }`;
  }
  return `⚠ ${t('ouvre {n} secrets d’un coup', { n: request.matches ?? 0 })}`;
}

/**
 * Vrai si l'avertissement tient en entier dans la modale. Sinon `o` doit être
 * refusé : on n'accorde pas des secrets sensibles dont la liste a été coupée.
 */
export function requestWarningFits(
  cols: number,
  request: Extract<Modal, { kind: 'request' }>['request'],
): boolean {
  const text = requestWarning(request);
  if (text === null) return true;
  return width(text) <= Math.min(66, cols - 6) - 6;
}

function drawProposal(cv: Canvas, modal: Extract<Modal, { kind: 'proposal' }>): void {
  const inner = Math.min(66, cv.width - 6) - 6;
  const body = proposalLines(modal.proposal, modal.value, inner);
  const box = modalBox(cv, 66, body.length + 6);
  modalTitle(cv, box, `${t('secret proposé')} · ${modal.proposal.id}`, C.amber);
  const tones = { text: C.text, bright: C.bright, dim: C.dim, amber: C.amber };
  // La dernière rangée est à l'erreur ; ce qui ne tient pas est annoncé.
  const room = Math.max(1, modalRows(box) - (modal.error ? 1 : 0));
  const shown = body.length > room ? body.slice(0, room - 1) : body;
  if (modal.value === null && shown.length === body.length) modal.seen = true;
  shown.forEach((line, index) => {
    const y = box.y + 2 + index;
    cv.put(box.x + 3, y, line.label, style(C.dim, C.bgModal));
    cv.put(box.x + 3 + line.indent, y, line.text, style(tones[line.tone], C.bgModal, line.tone === 'bright'));
  });
  if (shown.length < body.length) {
    cv.put(box.x + 3, box.y + 2 + shown.length, truncate(t('… {n} de plus, dans « hush review »', { n: body.length - shown.length }), inner), style(C.amber, C.bgModal));
  }
  if (modal.error) cv.put(box.x + 3, box.y + box.h - 3, truncate(modal.error, inner), style(C.red, C.bgModal));
  modalKeys(cv, box, [
    ['o', t('ajouter')],
    ['x', t('refuser')],
    ['g', modal.value === null ? t('voir') : t('masquer')],
    ['esc', t('plus tard')],
  ]);
}

function drawRequest(cv: Canvas, modal: Extract<Modal, { kind: 'request' }>): void {
  const request = modal.request;
  const lines = wrap(request.reason || t('(aucune raison donnée)'), 49);
  const warning = requestWarning(request);
  const warn = warning !== null;
  // L'usage annoncé passe avant la raison : c'est lui qui dit où ira le secret.
  const claim = describeClaim(request);
  const claimed = claim ? wrap(claim, 49) : [];
  const claimRows = claim ? Math.min(claimed.length, 4) + 1 /* mise en garde */ : 0;
  const box = modalBox(cv, 66, 12 + claimRows + Math.min(lines.length, 7) + (warn ? 1 : 0) + (request.matches === 0 ? 1 : 0));
  modalTitle(cv, box, `${t('demande d’accès')} · ${request.id}`, C.amber);
  const x = box.x + 3;
  let y = box.y + 2;

  const duration = `${t('Durée')} ‹ ${formatGrantTtl(GRANT_TTL_CHOICES[modal.ttlSel])} ›`;
  const uses = `${t('Usages')} ‹ ${formatGrantUses(GRANT_USES_CHOICES[modal.usesSel])} ›`;
  const oneRow = width(duration) + 3 + width(uses) <= box.w - 6;

  // Tout ce qui doit rester visible est réservé d'abord : la raison est coupée
  // en dernier recours, jamais les choix ni l'avertissement.
  const content = Math.max(1, modalRows(box));
  const top = 2 + (request.matches === 0 ? 1 : 0);
  const bottom = (oneRow ? 1 : 2) + (warn ? 1 : 0) + (modal.error ? 1 : 0);
  const free = content - top - bottom;
  // Sur un petit écran, l'annonce cède d'abord sa mise en garde, puis garde une ligne.
  const noted = claim !== '' && free >= 3;
  const commandRows = claim ? Math.max(1, Math.min(claimed.length, 4, free - (noted ? 1 : 0) - 1)) : 0;
  const command = claimed.slice(0, commandRows);
  // Coupée : la dernière ligne finit par « … » et passe en ambre.
  const commandCut = claimed.length > commandRows;
  if (commandCut) command[commandRows - 1] = truncate(claimed.slice(commandRows - 1).join(' '), box.w - 17);
  const claimUsed = command.length + (noted ? 1 : 0);
  const room = Math.max(claim ? 0 : 1, free - claimUsed);
  const truncated = lines.length > room;
  // Une seule ligne pour la raison : elle finit par « … » au lieu d'en prendre deux.
  const reason =
    truncated && room === 1
      ? [truncate(lines.join(' '), box.w - 17)]
      : lines.slice(0, truncated ? Math.max(0, room - 1) : room);
  const moreShown = truncated && room > 1;
  const reasonRows = reason.length + (moreShown ? 1 : 0);
  const showDemande = free - claimUsed - reasonRows >= 1;

  const row = (label: string, value: string, fg = C.text) => {
    cv.put(x, y, padEnd(label, 11), style(C.dim, C.bgModal));
    cv.put(x + 12, y, truncate(value, box.w - 17), style(fg, C.bgModal, fg === C.bright));
    y += 1;
  };
  row(t('Agent'), request.requester, C.bright);
  row(
    t('Veut lire'),
    request.kind === 'tag'
      ? `#${request.target} · ${
          request.matches === 1 ? t('1 secret') : t('{n} secrets', { n: request.matches ?? '?' })
        }`
      : request.target,
    C.bright,
  );
  if (request.matches === 0) {
    cv.put(x + 12, y, t('aucun secret ne correspond'), style(C.amber, C.bgModal));
    y += 1;
  }
  if (showDemande) {
    // L'horizon de « esc plus tard » : la demande expire d'elle-même.
    row(
      t('Demande'),
      `${request.id} · ${t('expire dans {when}', { when: remaining(request.expires_at) })}`,
    );
  }

  if (claim) {
    cv.put(x, y, t('Annonce'), style(C.dim, C.bgModal));
    command.forEach((line, i) => {
      const cut = commandCut && i === command.length - 1;
      cv.put(x + 12, y, truncate(line, box.w - 17), style(cut ? C.amber : C.bright, C.bgModal));
      y += 1;
    });
    if (noted) {
      cv.put(x + 12, y, truncate(t('non vérifiée : l’accès ne s’y limite pas'), box.w - 17), style(C.dim, C.bgModal));
      y += 1;
    }
  }

  if (reason.length) cv.put(x, y, t('Raison'), style(C.dim, C.bgModal));
  for (const line of reason) {
    cv.put(x + 12, y, truncate(line, box.w - 17), style(C.text, C.bgModal));
    y += 1;
  }
  if (moreShown) {
    cv.put(x + 12, y, t('… {n} de plus', { n: lines.length - reason.length }), style(C.amber, C.bgModal));
    y += 1;
  }

  if (warning) {
    cv.put(x, y, truncate(warning, box.w - 6), style(C.amber, C.bgModal, true));
    y += 1;
  }

  const choice = (index: 0 | 1, label: string, value: string, at: number): void => {
    const active = modal.focus === index;
    const text = `${label} ‹ ${value} ›`;
    cv.put(at, y, text, style(active ? C.accent : C.text, active ? C.bgSel : C.bgModal, active));
  };
  if (oneRow) {
    choice(0, t('Durée'), formatGrantTtl(GRANT_TTL_CHOICES[modal.ttlSel]), x);
    choice(1, t('Usages'), formatGrantUses(GRANT_USES_CHOICES[modal.usesSel]), x + width(duration) + 3);
    y += 1;
  } else {
    choice(0, t('Durée'), formatGrantTtl(GRANT_TTL_CHOICES[modal.ttlSel]), x);
    y += 1;
    choice(1, t('Usages'), formatGrantUses(GRANT_USES_CHOICES[modal.usesSel]), x);
    y += 1;
  }

  if (modal.error) {
    cv.put(x, y, truncate(modal.error, box.w - 6), style(C.red, C.bgModal));
  }

  modalKeys(cv, box, [
    ['o', t('accorder')],
    ['x', t('refuser')],
    ['← →', t('régler')],
    ['esc', t('plus tard')],
  ]);
}

function drawDoctor(cv: Canvas, modal: Extract<Modal, { kind: 'doctor' }>): void {
  if (!modal.report) {
    const box = modalBox(cv, 56, 10);
    modalTitle(cv, box, t('diagnostic'));
    cv.put(box.x + 3, box.y + 2, t('Le mot de passe maître ouvre le coffre pour le lire.'), style(C.dim, C.bgModal));
    secretField(cv, box.x + 3, box.y + 4, box.w - 6, t('Mot de passe'), modal.password, true, false);
    if (modal.error) cv.put(box.x + 3, box.y + 7, truncate(modal.error, box.w - 6), style(C.red, C.bgModal));
    modalKeys(cv, box, [
      ['↵', t('examiner')],
      ['esc', t('annuler')],
    ]);
    return;
  }

  const lines = doctorLines(modal.report);
  const box = modalBox(cv, 70, Math.max(10, 5 + lines.length));
  // Le titre prend la couleur du pire niveau : un coffre altéré doit se
  // reconnaître d'un coup d'œil, pas seulement en lisant cinq lignes grises.
  const worst = lines.some((line) => line.level === 'bad')
    ? 'bad'
    : lines.some((line) => line.level === 'warn')
      ? 'warn'
      : 'ok';
  modalTitle(cv, box, t('diagnostic'), worst === 'bad' ? C.red : worst === 'warn' ? C.amber : C.green);
  const room = Math.max(1, modalRows(box));
  const hidden = lines.length > room;
  const shown = lines.slice(0, hidden ? Math.max(1, room - 1) : room);
  shown.forEach((line, index) => {
    const color = line.level === 'bad' ? C.red : line.level === 'warn' ? C.amber : C.text;
    cv.put(box.x + 3, box.y + 2 + index, truncate(line.text, box.w - 6), style(color, C.bgModal));
  });
  if (hidden) {
    cv.put(
      box.x + 3,
      box.y + box.h - 3,
      t('… {n} de plus', { n: lines.length - shown.length }),
      style(C.amber, C.bgModal),
    );
  }
  modalKeys(cv, box, [
    ['esc', t('fermer')],
    ...(modal.report.integrity === 'ok' ? [] : [['s', t('resceller')] as [string, string]]),
  ]);
}

function drawNotice(cv: Canvas, title: string, lines: string[]): void {
  const box = modalBox(cv, 64, Math.max(6, 4 + Math.min(lines.length, 4)));
  modalTitle(cv, box, title, C.amber);
  const room = Math.max(1, modalRows(box));
  const hidden = lines.length > room;
  const shown = lines.slice(0, hidden ? Math.max(1, room - 1) : room);
  shown.forEach((line, index) => {
    const y = box.y + 2 + index;
    cv.put(box.x + 3, y, truncate(line, box.w - 6), style(C.text, C.bgModal));
    if (index === shown.length - 1 && y + 1 < box.y + box.h - 2) {
      // Une ligne vide sépare le contenu de la rangée de touches.
      cv.fill(box.x + 1, y + 1, box.w - 2, 1, style(0, C.bgModal));
    }
  });
  if (hidden) {
    cv.put(
      box.x + 3,
      box.y + box.h - 3,
      t('… {n} de plus', { n: lines.length - shown.length }),
      style(C.amber, C.bgModal),
    );
  }
  modalKeys(cv, box, [['esc', t('fermer')]]);
}

/** L'essentiel de la version, et deux boutons vers le changelog complet. */
function drawNews(cv: Canvas, state: ViewState, modal: Extract<Modal, { kind: 'news' }>): void {
  const inner = Math.min(68, cv.width - 6) - 6;
  const body: Array<{ text: string; fg: number }> = modal.failed
    ? [
        { text: t('Le navigateur ne s’est pas ouvert. L’adresse :'), fg: C.amber },
        ...wrapHard(newsUrl(modal.failed, modal.news.version), inner).map((text) => ({ text, fg: C.bright })),
      ]
    : modal.news.lines.flatMap((line) =>
        wrap(line, inner - 2).map((text, index) => ({ text: `${index ? ' ' : '•'} ${text}`, fg: C.text })),
      );
  const box = modalBox(cv, 68, body.length + 7);
  modalTitle(cv, box, t('nouveautés · {version}', { version: modal.news.version }));

  // Les deux dernières rangées avant l'aide : un blanc, puis les boutons.
  const room = Math.max(1, modalRows(box) - 2);
  const shown = body.length > room ? [...body.slice(0, room - 1), { text: '…', fg: C.dim }] : body;
  shown.forEach((line, index) => cv.put(box.x + 3, box.y + 2 + index, line.text, style(line.fg, C.bgModal)));

  const y = box.y + box.h - 4;
  let x = box.x + 3;
  for (const [key, id, label] of [['s', 'site', t('Voir sur le site')], ['g', 'github', t('Voir sur GitHub')]] as const) {
    const text = ` ${key}  ${label} `;
    const hovered = state.hover?.key === `news:${id}`;
    cv.zone({ action: 'button', key: `news:${id}` }, x, y, width(text), 1);
    cv.put(x, y, text, style(hovered ? C.bright : C.accent, C.bgSel, true));
    x += width(text) + 2;
  }
  modalKeys(cv, box, [['esc', t('fermer')]]);
}

function drawToast(cv: Canvas, state: ViewState): void {
  if (!state.toast || Date.now() > state.toast.until) return;

  const maxWidth = Math.min(58, cv.width - 8);
  const lines = wrap(state.toast.text, maxWidth - 4).slice(0, 4);
  const w = Math.max(...lines.map((line) => width(line))) + 4;
  const h = lines.length + 2;
  const x = cv.width - w - 2;

  // Au-dessus de l'aperçu (ou de la barre d'action à faible hauteur), encadré :
  // un toast ne doit ni recouvrir la bordure de l'aperçu ni passer inaperçu.
  const contentBottom = cv.height >= 24 ? cv.height - 6 : cv.height - 2;
  const y = Math.max(HEADER_ROWS + 2, contentBottom - h - 1);

  const fg = state.toast.kind === 'err' ? C.red : state.toast.kind === 'ok' ? C.green : C.accent;
  cv.box(x, y, w, h, style(fg, C.bgBar), { bg: C.bgBar });
  lines.forEach((line, index) => cv.put(x + 2, y + 1 + index, line, style(C.bright, C.bgBar)));
}
