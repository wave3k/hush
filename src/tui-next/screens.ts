// SPDX-License-Identifier: AGPL-3.0-or-later
/** Les écrans de la nouvelle TUI. Chaque fonction peint une image à l'instant `now`. */
import { t } from '../i18n.ts';
import { relativeTime, formatDate } from '../output.ts';
import { safeLines, safeText } from '../text.ts';
import { padEnd, truncate, width, wrap } from '../tui/canvas.ts';
import { MIN_COLS, MIN_ROWS } from '../tui/screens.ts';
import { dealt, slideIn, windowStart, wrapHard, takeWidth, type Zone } from './layout.ts';
import { drawModal } from './modals.ts';
import { folders, inTrash, PAGES, visible, type Detail, type Page, type State } from './model.ts';
import { audit, devices, settings, tokens } from './pages.ts';

export type { Zone };
import { DURATION, mix, progress, running, spinner } from './motion.ts';
import type { Color, Painter } from './painter.ts';
import { sheet, stamp, type Line } from './request.ts';

const ICONS: Record<string, string> = {
  password: '•',
  api_token: '◆',
  note: '≡',
  link: '↗',
  totp: '◷',
  crypto_seed: '◇',
  recovery_code: '+',
  ssh_key: '»',
  env: '$',
};
export const icon = (type: string): string => ICONS[type] ?? '·';

/** Le logo « barre noire » : le mot se découvre à l'ouverture, se caviarde au verrouillage. */
export function logo(p: Painter, x: number, y: number, state: State, now: number): number {
  const letters = state.locked ? 0 : Math.floor(progress(state.unlockedAt, DURATION.logo, now) * 4);
  let at = p.put(x, y, '▐', 'accent');
  at = p.put(at, y, 'hush'.slice(0, letters), 'bright', { bold: true });
  at = p.put(at, y, '█'.repeat(4 - letters), 'accent');
  return p.put(at, y, '▌', 'accent');
}

const PAGE_LABEL: Record<Page, () => string> = {
  secrets: () => t('Secrets'),
  tokens: () => t('Jetons'),
  audit: () => t('Journal'),
  devices: () => t('Appareils'),
  settings: () => t('Réglages'),
};

function header(p: Painter, state: State, now: number, zones: Zone[]): void {
  const gap = p.cols >= 80 ? 3 : 1;
  let x = logo(p, 1, 0, state, now) + gap;
  const spans: Record<string, [number, number]> = {};
  PAGES.forEach((page, index) => {
    const label = PAGE_LABEL[page]();
    spans[page] = [x, width(label)];
    zones.push({ x, y: 0, w: width(label), kind: 'page', index });
    x = p.put(x, 0, label, page === state.page ? 'bright' : 'dim', { bold: page === state.page }) + gap;
  });

  const seconds = state.expiresInSeconds;
  const clock = seconds === null ? '' : `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')}`;
  const count = state.waiting || state.later.size;
  const waiting = count ? `● ${t('{n} en attente · v', { n: count })}  ` : '';
  const right = `${waiting}${safeText(state.context)}  ${clock}`;
  if (x + width(right) + 1 < p.cols) p.put(p.cols - width(right) - 1, 0, right, count ? 'amber' : 'dim');

  // Le trait sous l'onglet actif glisse d'une page à l'autre.
  p.put(0, 1, '─'.repeat(p.cols), 'border');
  const slide = progress(state.pageAt, DURATION.tab, now);
  const [fromX, fromW] = spans[state.previousPage]!;
  const [toX, toW] = spans[state.page]!;
  p.put(mix(fromX, toX, slide), 1, '━'.repeat(Math.max(1, mix(fromW, toW, slide))), 'accent');
}

function footer(p: Painter, keys: Array<[string, string]>): void {
  const y = p.rows - 1;
  p.fill(0, y, p.cols, 1, 'panel');
  let x = 1;
  for (const [key, label] of keys) {
    if (x + width(key) + width(label) + 3 > p.cols) break;
    x = p.put(x, y, key, 'accent', { bg: 'panel', bold: true });
    x = p.put(x + 1, y, label, 'dim', { bg: 'panel' }) + 3;
  }
}

function secrets(p: Painter, state: State, now: number, zones: Zone[]): void {
  const top = 2;
  const bottom = p.rows - 1;
  const side = p.cols >= 70 ? 18 : 0;
  const preview = p.cols >= 100 ? Math.min(34, Math.floor(p.cols * 0.3)) : 0;
  const list = visible(state);
  const shift = slideIn(state, now);

  if (side) {
    const all = folders(state);
    const room = bottom - top - 1;
    const first = windowStart(all.length, state.folder, room);
    all.slice(first, first + room).forEach((entry, row) => {
      const index = first + row;
      const active = index === state.folder;
      const y = top + 1 + row;
      const bg: Color = active ? 'sel' : 'bg';
      p.fill(0, y, side - 1, 1, bg);
      p.put(0, y, active ? '▎' : ' ', 'accent', { bg });
      const label = entry.trash ? t('Corbeille') : entry.tag === null ? t('Tous') : `#${safeText(entry.tag)}`;
      p.put(2, y, label, active ? 'bright' : 'dim', { bg, max: side - 8 });
      p.put(side - 2 - width(String(entry.count)), y, String(entry.count), 'dim', { bg });
      zones.push({ x: 0, y, w: side - 1, kind: 'folder', index });
    });
    for (let y = top; y < bottom; y += 1) p.put(side - 1, y, '│', 'border');
  }

  const left = side + 1 + shift;
  const right = p.cols - (preview ? preview + 1 : 1);
  let y = top;
  if (state.searching || state.query) {
    const at = p.put(left, y, '/ ', 'accent');
    p.put(at, y, `${state.query}${state.searching ? '▌' : ''}`, 'bright', { max: right - at - 12 });
    const found = list.length === 1 ? t('1 résultat') : t('{n} résultats', { n: list.length });
    p.put(right - width(found), y, found, 'dim');
  }
  y += 1;

  const rows = bottom - y;
  if (state.loading && list.length === 0) {
    p.put(left, y + 1, `${spinner(now)} ${t('lecture du coffre…')}`, 'dim');
  } else if (list.length === 0) {
    p.put(left, y + 1, state.query ? t('aucun résultat pour « {query} »', { query: state.query }) : t('aucun secret dans ce coffre'), 'text', { max: right - left });
    p.put(left, y + 2, state.query ? t('esc effacer le filtre') : t('n pour ajouter un secret'), 'dim', { max: right - left });
  }

  const first = windowStart(list.length, state.sel, rows);
  const drawn = dealt(state, rows, now);
  const nameWidth = Math.max(12, Math.min(32, Math.floor((right - left) * 0.5)));
  list.slice(first, first + Math.min(rows, drawn)).forEach((item, row) => {
    const index = first + row;
    const active = index === state.sel;
    const line = y + row;
    const bg: Color = active ? 'sel' : 'bg';
    p.fill(side, line, right - side, 1, bg);
    if (active) p.put(side, line, '▎', 'accent', { bg });
    p.put(left, line, icon(item.type), active ? 'accent' : 'dim', { bg });
    p.put(left + 2, line, safeText(item.name), active ? 'bright' : 'text', { bg, bold: active, max: nameWidth });
    const age = relativeTime(item.updated_at);
    const tags = item.tags.map((tag) => `#${safeText(tag)}`).join(' ');
    p.put(left + 3 + nameWidth, line, tags, 'dim', { bg, max: right - left - nameWidth - width(age) - 5 });
    if (right - width(age) - 1 > left + nameWidth) p.put(right - width(age) - 1, line, age, 'dim', { bg });
    zones.push({ x: side, y: line, w: right - side, kind: 'item', index });
  });

  const selected = list[state.sel];
  if (preview && selected) {
    const x = p.cols - preview;
    p.box(x, top + 1, preview - 1, 9);
    const inner = preview - 5;
    p.put(x + 2, top + 2, icon(selected.type), 'accent', { bg: 'panel' });
    p.put(x + 4, top + 2, safeText(selected.name), 'bright', { bg: 'panel', bold: true, max: inner - 2 });
    p.put(x + 2, top + 3, safeText(selected.type), 'dim', { bg: 'panel', max: inner });
    p.put(x + 2, top + 5, selected.tags.map((tag) => `#${safeText(tag)}`).join(' ') || '—', 'text', { bg: 'panel', max: inner });
    p.put(x + 2, top + 6, t('modifié {quand}', { quand: relativeTime(selected.updated_at) }), 'dim', { bg: 'panel', max: inner });
    p.put(x + 2, top + 8, '████████████', 'border', { bg: 'panel' });
  }
}

/** La fiche d'un secret : la valeur reste sous une barre jusqu'à « g ». */
function detail(p: Painter, state: State, entry: Detail, now: number): void {
  const w = Math.min(76, p.cols - 4);
  const x = Math.floor((p.cols - w) / 2) + slideIn(state, now);
  const inner = w - 6;
  const { summary, full } = entry;
  const span = inner - 13;
  const lines = full && entry.revealedAt !== null
    ? safeLines(full.value).split('\n').flatMap((line) => (line ? wrapHard(line, span) : ['']))
    : [''];
  const shownFields = [full?.username, full?.url, summary.tags.length, true, full?.notes].filter(Boolean).length;
  // La fiche prend la hauteur de ce qu'elle contient.
  const h = Math.min(p.rows - 4, 5 + shownFields + lines.length + 1);
  p.box(x, 2, w, h);
  const put = (dx: number, dy: number, text: string, tone: Color, bold = false): number =>
    p.put(x + 3 + dx, 2 + dy, text, tone, { bg: 'panel', bold, max: inner - dx });

  put(0, 1, icon(summary.type), 'accent');
  put(2, 1, safeText(summary.name), 'bright', true);
  put(Math.max(0, inner - width(summary.type)), 1, safeText(summary.type), 'dim');
  put(0, 2, '─'.repeat(inner), 'border');

  const fields: Array<[string, string]> = [
    [t('Identifiant'), full?.username ?? ''],
    ['URL', full?.url ?? ''],
    [t('Tags'), summary.tags.map((tag) => `#${tag}`).join(' ')],
    [t('Modifié'), `${formatDate(summary.updated_at)} · ${relativeTime(summary.updated_at)}`],
    [t('Notes'), full?.notes ?? ''],
  ];
  let y = 3;
  for (const [label, value] of fields) {
    if (!value) continue;
    put(0, y, label, 'dim');
    put(13, y, safeText(value), 'text');
    y += 1;
  }

  y += 1;
  put(0, y, t('Valeur'), 'dim');
  const room = Math.max(1, h - y - 2);
  if (!full) {
    put(13, y, `${spinner(now)} ${t('lecture du coffre…')}`, 'dim');
    return;
  }
  if (entry.revealedAt === null) {
    // Longueur fixe : la barre ne dit rien de la valeur.
    put(13, y, '█'.repeat(Math.min(24, span)), 'accent');
    return;
  }
  const lift = progress(entry.revealedAt, DURATION.reveal, now);
  lines.slice(0, room).forEach((line, row) => {
    const shown = Math.round(lift * span);
    const clear = takeWidth(line, shown);
    const end = put(13, y + row, clear, 'bright', true);
    const rest = Math.min(Math.max(0, width(line) - width(clear)), x + 3 + inner - end);
    if (rest > 0) p.put(end, 2 + y + row, '█'.repeat(rest), 'accent', { bg: 'panel' });
  });
  if (lines.length > room) put(13, y + room, t('… {n} de plus', { n: lines.length - room }), 'amber');
}

/** Le cadenas : l'anse se soulève à l'ouverture. */
function locked(p: Painter, state: State, now: number): void {
  const mid = Math.floor(p.cols / 2);
  const top = Math.max(1, Math.floor((p.rows - 12) / 2));
  const opening = state.unlockingAt !== null;
  const lift = opening && progress(state.unlockingAt, DURATION.shackle, now) > 0.5 ? 1 : 0;
  const at = (dy: number, text: string, tone: Color, bold = false) =>
    p.put(mid - Math.floor(width(text) / 2), top + dy, text, tone, { bold });

  logo(p, 1, 0, state, now);
  at(1 - lift, '╭─────╮', 'text');
  at(2 - lift, '│     │', 'text');
  if (lift) p.put(mid + 3, top + 2, ' ', 'text');
  at(3, '▄█████████▄', 'accent');
  at(4, '████ ● ████', 'accent');
  at(5, '▀████▌████▀', 'accent');

  at(7, `${safeText(state.context)} · ${t('coffre verrouillé')}`, 'bright', true);
  if (opening) {
    at(9, `${spinner(now)} ${t('ouverture…')}`, 'accent');
  } else {
    const field = Math.min(36, p.cols - 4);
    const x = mid - Math.floor(field / 2);
    p.fill(x, top + 9, field, 1, 'sel');
    const dots = '•'.repeat(Math.min([...state.password].length, field - 3));
    const end = p.put(x + 1, top + 9, dots, 'bright', { bg: 'sel' });
    p.put(end, top + 9, '▌', 'accent', { bg: 'sel' });
    if (!state.password) p.put(end + 2, top + 9, t('mot de passe maître'), 'dim', { bg: 'sel', max: field - 5 });
  }
  if (state.error) {
    wrap(safeText(state.error), Math.min(60, p.cols - 4))
      .slice(0, 2)
      .forEach((line, i) => at(11 + i, line, 'red'));
  }
  footer(p, [
    ['↵', t('déverrouiller')],
    ['esc', t('quitter')],
  ]);
}

/** La fiche d'une demande d'accès, posée par-dessus la page, avec son tampon. */
export function requestOverlay(p: Painter, state: State, now: number): void {
  const request = state.request;
  if (!request) return;
  const screen = sheet(request.view, p.cols, p.rows, now);
  const h = screen.lines.length + 2;
  const x = Math.max(0, Math.floor((p.cols - screen.width) / 2));
  const y = Math.max(0, Math.floor((p.rows - h) / 2));
  p.box(x, y, screen.width, h, 'accent');
  screen.lines.forEach((line: Line, row) => {
    let at = x + 2;
    for (const part of line) {
      const bg: Color = part.selected ? 'sel' : 'panel';
      // La barre qui cache la valeur est noire quel que soit le thème.
      if (part.bar) p.put(at, y + 1 + row, '█'.repeat(width(part.text)), 'bg', { bg: 'panel' });
      else p.put(at, y + 1 + row, part.text, part.tone, { bg, bold: part.selected || part.tone === 'bright', max: x + screen.width - 1 - at });
      at += width(part.text);
    }
  });

  if (request.decision) {
    // Le tampon tombe : grand d'abord, puis ajusté.
    const mark = stamp(request.decision);
    const grow = mix(6, 0, progress(request.decidedAt, DURATION.stamp, now));
    const w = width(mark.text) + 8 + grow;
    const sx = Math.max(x + 1, x + screen.width - w - 3);
    const sy = y + Math.max(1, Math.floor(h / 2) - 1);
    p.box(sx, sy, w, 3, mark.tone);
    p.put(sx + Math.floor((w - width(mark.text)) / 2), sy + 1, mark.text, mark.tone, { bg: 'panel', bold: true });
  }
}

function toast(p: Painter, state: State, now: number): void {
  const entry = state.toast;
  if (entry && now < entry.until) {
    const text = truncate(entry.text, p.cols - 8);
    const w = width(text) + 4;
    const x = p.cols - w - 1 + mix(6, 0, progress(entry.at, DURATION.toast, now));
    p.box(x, p.rows - 4, w, 3, entry.tone === 'dim' ? 'border' : entry.tone);
    p.put(x + 2, p.rows - 3, text, 'bright', { bg: 'panel' });
  }
  // Le presse-papiers se vide : la jauge fond avec le temps qui reste.
  const copied = state.copied;
  if (copied && copied.seconds > 0) {
    const left = 1 - (now - copied.at) / (copied.seconds * 1000);
    if (left <= 0) return;
    const label = t('presse-papiers vidé dans {n} s', { n: Math.ceil(left * copied.seconds) });
    const x = Math.max(1, p.cols - width(label) - 14);
    p.put(x, p.rows - 1, padEnd('━'.repeat(Math.ceil(left * 10)), 10), 'accent', { bg: 'panel' });
    p.put(x + 11, p.rows - 1, label, 'dim', { bg: 'panel' });
  }
}

function footerKeys(state: State): Array<[string, string]> {
  const end: Array<[string, string]> = [['?', t('aide')], ['^l', t('verrouiller')], ['q', t('quitter')]];
  if (state.detail) {
    return [['g', state.detail.revealedAt === null ? t('révéler') : t('masquer')], ['y', t('copier')], ['e', t('modifier')], ['h', t('historique')], ['x', t('corbeille')], ['esc', t('retour')], ...end];
  }
  if (state.searching) return [['↵', t('valider')], ['esc', t('effacer')]];
  switch (state.page) {
    case 'secrets':
      return inTrash(state)
        ? [['r', t('restaurer')], ['x', t('purger')], ['←→', t('dossier')], ...end]
        : [['↵', t('ouvrir')], ['/', t('chercher')], ['n', t('nouveau')], ['y', t('copier')], ['e', t('modifier')], ['x', t('corbeille')], ...end];
    case 'tokens':
      return [['n', t('nouveau')], ['↵', t('révoquer')], ['o', t('renouveler')], ['esc', t('retour')], ...end];
    case 'audit':
      return [['d', state.auditDenied ? t('tout afficher') : t('refus seulement')], ['r', t('relire')], ['esc', t('retour')], ...end];
    case 'devices':
      return [['i', t('inviter')], ['↵', t('révoquer')], ['esc', t('retour')], ...end];
    case 'settings':
      return [['←→', t('changer')], ['↵', t('ouvrir')], ['esc', t('retour')], ...end];
  }
}

/** L'image complète. Renvoie les zones cliquables. */
export function paint(p: Painter, state: State, now = Date.now()): Zone[] {
  const zones: Zone[] = [];
  p.clear();
  if (p.cols < MIN_COLS || p.rows < MIN_ROWS) {
    p.put(1, 1, t('Terminal trop petit.'), 'amber', { max: p.cols - 2 });
    p.put(1, 2, t('Minimum {c} × {r}.', { c: MIN_COLS, r: MIN_ROWS }), 'dim', { max: p.cols - 2 });
    return zones;
  }
  if (state.locked) {
    locked(p, state, now);
    return zones;
  }

  header(p, state, now, zones);
  if (state.detail) detail(p, state, state.detail, now);
  else if (state.page === 'secrets') secrets(p, state, now, zones);
  else if (state.page === 'tokens') tokens(p, state, now, zones);
  else if (state.page === 'audit') audit(p, state, now, zones);
  else if (state.page === 'devices') devices(p, state, now, zones);
  else settings(p, state, now, zones);

  footer(p, footerKeys(state));
  drawModal(p, state, now);
  // Un message ne doit cacher aucun des 24 mots d'une clé de secours.
  if (state.modal?.kind !== 'recovery') toast(p, state, now);
  requestOverlay(p, state, now);
  // Une fenêtre couvre la page : rien dessous n'est cliquable.
  return state.request || state.modal ? [] : zones;
}

/** Vrai tant qu'une image suivante diffère sans que rien ne soit tapé. */
export function animating(state: State, now: number): boolean {
  return (
    state.unlockingAt !== null ||
    state.loading ||
    (state.detail !== null && state.detail.full === null) ||
    running(state.unlockedAt, DURATION.logo, now) ||
    running(state.pageAt, Math.max(DURATION.rows, DURATION.tab, DURATION.page), now) ||
    running(state.detail?.revealedAt ?? null, DURATION.reveal, now) ||
    running(state.request?.decidedAt ?? null, DURATION.stamp, now) ||
    running(state.toast?.at ?? null, DURATION.toast, now) ||
    running(state.modalAt, DURATION.toast, now) ||
    // En attente d'une réponse du coffre : le témoin tourne.
    (state.modal?.kind === 'form' && state.modal.busy) ||
    (state.modal?.kind === 'history' && state.modal.versions === null) ||
    (!state.locked && !state.detail && ((state.page === 'tokens' && !state.tokens) || (state.page === 'audit' && !state.audit) || (state.page === 'devices' && !state.clients)))
  );
}
