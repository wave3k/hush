// SPDX-License-Identifier: AGPL-3.0-or-later
/** Jetons, journal, appareils et réglages. */
import { displayActor, type AuditEntry } from '../audit.ts';
import { getLocale, t } from '../i18n.ts';
import { formatDate, relativeTime } from '../output.ts';
import { safeText } from '../text.ts';
import type { TokenSummary } from '../tokens.ts';
import { width } from '../tui/canvas.ts';
import { dealt, gauge, slideIn, windowStart, type Zone } from './layout.ts';
import { isToggle, SETTINGS, type Setting, type State } from './model.ts';
import { spinner } from './motion.ts';
import type { Color, Painter } from './painter.ts';

function title(p: Painter, state: State, now: number, text: string, hint = ''): void {
  const x = 2 + slideIn(state, now);
  p.put(x, 2, text, 'bright', { bold: true, max: p.cols - x - 2 });
  if (hint && width(text) + width(hint) + 8 < p.cols) p.put(p.cols - width(hint) - 2, 2, hint, 'dim');
}

const waiting = (p: Painter, state: State, now: number): void => {
  p.put(2 + slideIn(state, now), 4, `${spinner(now)} ${t('lecture du coffre…')}`, 'dim');
};

const empty = (p: Painter, state: State, now: number, text: string, hint: string): void => {
  const x = 2 + slideIn(state, now);
  p.put(x, 4, text, 'text', { max: p.cols - x - 2 });
  p.put(x, 5, hint, 'dim', { max: p.cols - x - 2 });
};

/** Une rangée sélectionnable sur toute la largeur. */
function row(p: Painter, zones: Zone[], y: number, index: number, active: boolean): Color {
  const bg: Color = active ? 'sel' : 'bg';
  p.fill(0, y, p.cols, 1, bg);
  if (active) p.put(0, y, '▎', 'accent', { bg });
  zones.push({ x: 0, y, w: p.cols, kind: 'row', index });
  return bg;
}

const duration = (ms: number): string => {
  const minutes = Math.max(0, Math.floor(ms / 60_000));
  if (minutes < 60) return `${minutes} min`;
  if (minutes < 48 * 60) return `${Math.floor(minutes / 60)} h`;
  return `${Math.floor(minutes / 1440)} ${t('j')}`;
};

const scope = (token: TokenSummary): string =>
  [...token.tags.map((tag) => `#${tag}`), ...token.items, ...token.types.map((type) => `${t('type')} ${type}`)].map(safeText).join(' ') || '—';

export function tokens(p: Painter, state: State, now: number, zones: Zone[]): void {
  title(p, state, now, t('Jetons d’agents'), t('n pour en créer un'));
  const list = state.tokens;
  if (!list) return waiting(p, state, now);
  if (!list.length) return empty(p, state, now, t('aucun jeton'), t('n pour en créer un'));

  const selected = state.rows.tokens;
  const detail = p.rows >= 20 ? 6 : 0;
  const rows = p.rows - 5 - detail;
  const first = windowStart(list.length, selected, rows);
  const wide = p.cols >= 90;
  const shift = slideIn(state, now);
  list.slice(first, first + Math.min(rows, dealt(state, rows, now))).forEach((token, offset) => {
    const index = first + offset;
    const y = 4 + offset;
    const bg = row(p, zones, y, index, index === selected);
    const alive = token.status === 'actif';
    p.put(2 + shift, y, alive ? '●' : '○', alive ? 'green' : 'dim', { bg });
    // La jauge commence à « cols - 34 » : le nom s'arrête une colonne avant.
    p.put(4 + shift, y, safeText(token.name), alive ? 'bright' : 'dim', { bg, max: Math.min(20, p.cols - 39 - shift) });
    if (wide) p.put(26, y, scope(token), 'dim', { bg, max: p.cols - 26 - 36 });
    // Temps restant : la jauge fond jusqu'à l'échéance.
    const total = Math.max(1, token.expires_at - token.created_at);
    const left = Math.max(0, token.expires_at - now);
    const x = p.cols - 34;
    if (alive) {
      const [full, rest] = gauge(left / total, 10);
      const at = p.put(x, y, full, left / total < 0.2 ? 'amber' : 'accent', { bg });
      p.put(at, y, rest, 'border', { bg });
      p.put(x + 11, y, duration(left), 'text', { bg, max: 8 });
    } else p.put(x, y, t(token.status), 'dim', { bg, max: 18 });
    p.put(p.cols - 14, y, token.uses_left === null ? '∞' : `${token.uses_left} ${t('usages')}`, 'dim', { bg, max: 12 });
  });

  const token = list[selected];
  if (!detail || !token) return;
  const y = p.rows - detail - 1;
  p.box(1, y, p.cols - 2, detail);
  const put = (dy: number, label: string, value: string, tone: Color = 'text') => {
    p.put(3, y + dy, label, 'dim', { bg: 'panel' });
    p.put(19, y + dy, value, tone, { bg: 'panel', max: p.cols - 23 });
  };
  put(1, t('Périmètre'), scope(token));
  put(2, t('Expire'), `${formatDate(token.expires_at)} · ${t(token.status)}`);
  put(3, t('Créé'), relativeTime(token.created_at));
  put(4, t('Dernier usage'), token.last_used_at ? relativeTime(token.last_used_at) : t('jamais'));
}

const day = (ts: number, now: number): string => {
  const date = formatDate(ts).slice(0, 10);
  if (date === formatDate(now).slice(0, 10)) return t('aujourd’hui');
  if (date === formatDate(now - 86_400_000).slice(0, 10)) return t('hier');
  return date;
};

/** Le journal, en frise : une ligne par jour, les refus en rouge. */
export function audit(p: Painter, state: State, now: number, zones: Zone[]): void {
  const report = state.audit;
  const head = !report ? t('Journal') : report.state === 'altéré' ? `✗ ${t('journal altéré')}` : `✓ ${t('journal intègre')}`;
  title(p, state, now, head, state.auditDenied ? t('refus seulement · d pour tout') : t('d pour les refus seuls'));
  if (!report) return waiting(p, state, now);
  if (!report.entries.length) return empty(p, state, now, t('aucune entrée'), '');

  const lines: Array<{ day: string } | { entry: AuditEntry; index: number }> = [];
  let current = '';
  report.entries.forEach((entry, index) => {
    const label = day(entry.ts, now);
    if (label !== current) lines.push({ day: (current = label) });
    lines.push({ entry, index });
  });
  const selected = state.rows.audit;
  const detail = p.rows >= 18 ? 4 : 0;
  const rows = p.rows - 5 - detail;
  const at = lines.findIndex((line) => 'index' in line && line.index === selected);
  const first = windowStart(lines.length, at, rows);
  const shift = slideIn(state, now);

  lines.slice(first, first + Math.min(rows, dealt(state, rows, now))).forEach((line, offset) => {
    const y = 4 + offset;
    if ('day' in line) {
      const end = p.put(2 + shift, y, line.day, 'accent', { bold: true });
      p.put(end + 1, y, '─'.repeat(Math.max(0, p.cols - end - 3)), 'border');
      return;
    }
    const { entry, index } = line;
    const bg = row(p, zones, y, index, index === selected);
    const bad = entry.outcome !== 'ok';
    p.put(2 + shift, y, formatDate(entry.ts).slice(11), 'dim', { bg });
    p.put(9 + shift, y, bad ? '✗' : '│', bad ? 'red' : 'border', { bg, bold: bad });
    p.put(11 + shift, y, safeText(displayActor(entry)), entry.actor.kind === 'token' ? 'accent' : 'text', { bg, max: 20 });
    p.put(33, y, entry.action, bad ? 'red' : 'text', { bg, max: 14 });
    if (p.cols >= 70) p.put(49, y, safeText(entry.item?.name ?? '—'), 'bright', { bg, max: p.cols - 51 });
  });

  const entry = report.entries[selected];
  if (!detail || !entry) return;
  const y = p.rows - detail - 1;
  p.box(1, y, p.cols - 2, detail);
  const outcome = entry.outcome === 'ok' ? 'ok' : entry.outcome === 'denied' ? t('refusé') : t('échec');
  p.put(3, y + 1, `n° ${entry.seq} · ${formatDate(entry.ts)} · ${safeText(displayActor(entry))}`, 'dim', { bg: 'panel', max: p.cols - 6 });
  p.put(3, y + 2, `${outcome}${entry.detail ? ` · ${safeText(entry.detail)}` : ''}`, entry.outcome === 'ok' ? 'text' : 'red', { bg: 'panel', max: p.cols - 6 });
}

/** Les appareils appairés, en cartes. */
export function devices(p: Painter, state: State, now: number, zones: Zone[]): void {
  title(p, state, now, t('Appareils appairés'), t('i pour inviter'));
  const list = state.clients;
  if (!list) return waiting(p, state, now);
  if (!list.length) return empty(p, state, now, t('aucun appareil'), t('i pour inviter une autre machine'));

  const columns = Math.max(1, Math.floor((p.cols - 2) / 38));
  const w = Math.floor((p.cols - 2) / columns);
  const rows = Math.max(1, Math.floor((p.rows - 5) / 5));
  const selected = state.rows.devices;
  const first = windowStart(Math.ceil(list.length / columns), Math.floor(selected / columns), rows) * columns;
  list.slice(first, first + Math.min(rows * columns, dealt(state, rows * columns, now))).forEach((client, offset) => {
    const index = first + offset;
    const x = 1 + (offset % columns) * w + slideIn(state, now);
    const y = 4 + Math.floor(offset / columns) * 5;
    const active = index === selected;
    p.box(x, y, w - 1, 4, active ? 'accent' : 'border');
    p.put(x + 2, y, ' ▣ ', active ? 'accent' : 'dim', { bg: 'panel' });
    p.put(x + 2, y + 1, safeText(client.label), 'bright', { bg: 'panel', bold: true, max: w - 5 });
    const seen = client.last_seen_at ? t('vu {quand}', { quand: relativeTime(client.last_seen_at) }) : t('jamais vu');
    p.put(x + 2, y + 2, seen, 'dim', { bg: 'panel', max: w - 5 });
    for (let line = y; line < y + 4; line += 1) zones.push({ x, y: line, w: w - 1, kind: 'row', index });
  });
}

const SETTING_LABEL: Record<Setting, () => string> = {
  autolock: () => t('Verrouillage automatique'),
  clipboard: () => t('Effacement du presse-papiers'),
  requestPopup: () => t('Ouverture auto des demandes'),
  approvalWindow: () => t('Fenêtre d’approbation'),
  language: () => t('Langue'),
  animations: () => t('Animations'),
  mouse: () => t('Souris'),
  whatsNew: () => t('Nouveautés après mise à jour'),
  news: () => t('Voir les nouveautés'),
  passwd: () => t('Changer le mot de passe'),
  doctor: () => t('Diagnostic'),
};

const SECTIONS: Partial<Record<Setting, () => string>> = {
  autolock: () => t('Session'),
  requestPopup: () => t('Agents'),
  language: () => t('Interface'),
  passwd: () => t('Coffre'),
};

export function settings(p: Painter, state: State, now: number, zones: Zone[]): void {
  title(p, state, now, t('Réglages'), t('←→ changer · ↵ ouvrir'));
  const value = (id: Setting): string => {
    if (id === 'autolock') return state.settings.autoLockMinutes ? `‹ ${state.settings.autoLockMinutes} min ›` : `‹ ${t('jamais')} ›`;
    if (id === 'clipboard') return state.settings.clipboardSeconds ? `‹ ${state.settings.clipboardSeconds} s ›` : `‹ ${t('jamais')} ›`;
    if (id === 'language') return `‹ ${getLocale() === 'fr' ? 'Français' : 'English'} ›`;
    if (isToggle(id)) return `‹ ${state.settings[id] ? t('activé') : t('désactivé')} ›`;
    return '↵';
  };

  type Line = { section: string } | { id: Setting; index: number } | null;
  const list = (compact: boolean): Line[] =>
    SETTINGS.flatMap((id, index): Line[] => {
      const section = SECTIONS[id];
      return [...(section ? [...(index && !compact ? [null] : []), { section: section() }] : []), { id, index }];
    });
  const room = p.rows - 5;
  const lines = list(false).length > room ? list(true) : list(false);
  // Le réglage choisi reste à l'écran : la liste défile s'il le faut.
  const chosen = lines.findIndex((line) => line && 'id' in line && line.index === state.rows.settings);
  const first = windowStart(lines.length, chosen, room);
  const shift = slideIn(state, now);
  lines.slice(first, first + Math.min(room, dealt(state, room, now))).forEach((line, offset) => {
    if (!line) return;
    const y = 3 + offset;
    if ('section' in line) {
      p.put(2 + shift, y, line.section, 'accent');
      return;
    }
    const active = line.index === state.rows.settings;
    const bg = row(p, zones, y, line.index, active);
    p.put(4 + shift, y, SETTING_LABEL[line.id](), active ? 'bright' : 'text', { bg, max: 34 });
    p.put(40, y, value(line.id), active ? 'accent' : 'dim', { bg });
  });
  if (first > 0) p.put(p.cols - 2, 3, '↑', 'accent');
  if (first + room < lines.length) p.put(p.cols - 2, 2 + room, '↓', 'accent');
}
