// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * L'état de la nouvelle TUI et ce que fait chaque touche. Rien ici ne dessine ni
 * ne parle au coffre : `handleKey` modifie l'état et dit quoi demander ensuite.
 */
import { MIN_COLS, MIN_ROWS } from '../tui/screens.ts';
import type { AuditReport } from '../audit.ts';
import type { ClientInfo } from '../broker/protocol.ts';
import type { ItemFull, ItemSummary } from '../ops.ts';
import type { TokenSummary } from '../tokens.ts';
import { CLIPBOARD_CHOICES, nextAutoLock, REQUEST_ARM_MS } from '../tui/state.ts';
import type { VersionInfo } from '../vault.ts';
import type { Proposal } from '../proposals.ts';
import { latestNews, type News, type NewsLink } from '../news.ts';
import { t } from '../i18n.ts';
import { detailSheet } from './layout.ts';
import { doctorForm, itemForm, passwordForm, tokenForm, type Form } from './forms.ts';
import { press, sheet, type RequestView } from './request.ts';

export const PAGES = ['secrets', 'tokens', 'audit', 'devices', 'settings'] as const;
export type Page = (typeof PAGES)[number];

export const SETTINGS = [
  'autolock',
  'clipboard',
  'requestPopup',
  'approvalWindow',
  'language',
  'animations',
  'mouse',
  'whatsNew',
  'news',
  'passwd',
  'doctor',
] as const;
export type Setting = (typeof SETTINGS)[number];

/** Les réglages à deux positions : le nom est celui de la préférence. */
export const TOGGLES = ['requestPopup', 'approvalWindow', 'animations', 'mouse', 'whatsNew'] as const;
export type Toggle = (typeof TOGGLES)[number];
export const isToggle = (id: Setting): id is Toggle => (TOGGLES as readonly string[]).includes(id);

export interface Detail {
  summary: ItemSummary;
  /** `null` tant que le coffre n'a pas répondu : la page s'affiche sans attendre. */
  full: ItemFull | null;
  revealedAt: number | null;
  /** Première rangée visible, quand la fiche ne tient pas. */
  scroll?: number;
}

export interface Toast {
  text: string;
  tone: 'green' | 'red' | 'dim';
  at: number;
  until: number;
}

/** Ce qui est confirmé par « o » avant d'être fait. */
export type Act =
  | { type: 'trash' | 'restore' | 'purge'; name: string }
  | { type: 'rollback'; name: string; version: number }
  | { type: 'revoke'; id: string; name: string }
  | { type: 'rotate'; id: string; name: string }
  | { type: 'unpair'; id: string; name: string };

export type Modal =
  | Form
  | { kind: 'confirm'; title: string; message: string; act: Act; openedAt: number }
  | { kind: 'notice'; title: string; lines: Array<{ text: string; tone: 'text' | 'bright' | 'dim' | 'amber' | 'red' | 'green' }>; copy: string | null }
  /** Une clé de secours neuve : affichée une seule fois, elle ne se ferme pas par mégarde. */
  | { kind: 'recovery'; words: string[]; openedAt: number }
  | { kind: 'history'; name: string; versions: VersionInfo[] | null; sel: number }
  /** Nouveautés de la version. `failed` : le navigateur ne s'est pas ouvert, on montre l'adresse. */
  | { kind: 'news'; news: News; failed: NewsLink | null }
  /**
   * Secret proposé par un agent. `value` : sa valeur, une fois demandée.
   * `seen` : la fiche a été affichée en entier au moins une fois ; sinon, elle ne s'accepte pas.
   */
  | { kind: 'proposal'; proposal: Proposal; value: string | null; openedAt: number; busy: boolean; error: string | null; seen?: boolean }
  | { kind: 'help' };

export interface State {
  context: string;
  locked: boolean;
  password: string;
  unlockingAt: number | null;
  unlockedAt: number | null;
  error: string | null;
  page: Page;
  previousPage: Page;
  pageAt: number | null;
  items: ItemSummary[];
  trash: ItemSummary[];
  tokens: TokenSummary[] | null;
  audit: AuditReport | null;
  auditDenied: boolean;
  clients: ClientInfo[] | null;
  loading: boolean;
  folder: number;
  /** La ligne choisie, par page. */
  sel: number;
  rows: Record<Exclude<Page, 'secrets'>, number>;
  query: string;
  searching: boolean;
  detail: Detail | null;
  modal: Modal | null;
  modalAt: number | null;
  /** Clé de secours neuve effacée par un verrouillage avant d'avoir été notée : à dire au retour. */
  recoveryLost: boolean;
  request: { view: RequestView; decision: 'approve' | 'deny' | null; decidedAt: number | null } | null;
  /** Demandes repoussées (« plus tard »). */
  later: Set<string>;
  /** Demandes qui attendent qu'une saisie ou une fenêtre soit fermée. */
  waiting: number;
  toast: Toast | null;
  /** Valeur copiée : le compte à rebours avant effacement du presse-papiers. */
  copied: { name: string; at: number; seconds: number } | null;
  expiresInSeconds: number | null;
  /** « v » : montrer les demandes même quand elles ne s'ouvrent pas d'elles-mêmes. */
  reviewing: boolean;
  settings: { autoLockMinutes: number; clipboardSeconds: number } & Record<Toggle, boolean>;
}

export const initialState = (context = 'local'): State => ({
  context,
  locked: true,
  password: '',
  unlockingAt: null,
  unlockedAt: null,
  error: null,
  recoveryLost: false,
  page: 'secrets',
  previousPage: 'secrets',
  pageAt: null,
  items: [],
  trash: [],
  tokens: null,
  audit: null,
  auditDenied: false,
  clients: null,
  loading: false,
  folder: 0,
  sel: 0,
  rows: { tokens: 0, audit: 0, devices: 0, settings: 0 },
  query: '',
  searching: false,
  detail: null,
  modal: null,
  modalAt: null,
  request: null,
  later: new Set(),
  waiting: 0,
  toast: null,
  copied: null,
  expiresInSeconds: null,
  reviewing: false,
  settings: {
    autoLockMinutes: 15,
    clipboardSeconds: 30,
    requestPopup: true,
    approvalWindow: false,
    animations: true,
    mouse: true,
    whatsNew: true,
  },
});

/** Tout ce qui venait du coffre quitte la mémoire de l'écran. */
export function forget(state: State): void {
  const { context, later, settings, modal } = state;
  // Les 24 mots ouvrent le coffre : ils partent avec le reste. Pas encore notés,
  // ils sont perdus, mais le mot de passe permet d'en refaire : on le dit.
  const recoveryLost = state.recoveryLost || modal?.kind === 'recovery';
  if (modal?.kind === 'recovery') modal.words.fill('');
  Object.assign(state, initialState(context), { later, settings, toast: null, recoveryLost });
}

export interface Folder {
  tag: string | null;
  count: number;
  trash?: boolean;
}

export function folders(state: Pick<State, 'items' | 'trash'>): Folder[] {
  const counts = new Map<string, number>();
  for (const item of state.items) for (const tag of item.tags) counts.set(tag, (counts.get(tag) ?? 0) + 1);
  return [
    { tag: null, count: state.items.length },
    ...[...counts].sort(([a], [b]) => a.localeCompare(b)).map(([tag, count]) => ({ tag, count })),
    ...(state.trash.length ? [{ tag: null, count: state.trash.length, trash: true }] : []),
  ];
}

export const inTrash = (state: State): boolean => folders(state)[state.folder]?.trash === true;

export function visible(state: State): ItemSummary[] {
  const folder = folders(state)[state.folder];
  const source = folder?.trash ? state.trash : state.items;
  const tag = folder?.tag ?? null;
  const query = state.query.trim().toLowerCase();
  return source.filter(
    (item) =>
      (tag === null || item.tags.includes(tag)) &&
      (!query || [item.name, item.type, ...item.tags].some((field) => field.toLowerCase().includes(query))),
  );
}

const clamp = (n: number, max: number): number => Math.max(0, Math.min(max, n));

export const rowCount = (state: State, page: Exclude<Page, 'secrets'>): number =>
  page === 'tokens'
    ? (state.tokens?.length ?? 0)
    : page === 'audit'
      ? (state.audit?.entries.length ?? 0)
      : page === 'devices'
        ? (state.clients?.length ?? 0)
        : SETTINGS.length;

export function clampSelection(state: State): void {
  state.folder = clamp(state.folder, folders(state).length - 1);
  state.sel = clamp(state.sel, Math.max(0, visible(state).length - 1));
  for (const page of ['tokens', 'audit', 'devices', 'settings'] as const) {
    state.rows[page] = clamp(state.rows[page], Math.max(0, rowCount(state, page) - 1));
  }
}

export function goTo(state: State, page: Page, now: number): void {
  if (page === state.page && !state.detail) return;
  state.previousPage = state.page;
  state.page = page;
  state.detail = null;
  state.searching = false;
  state.pageAt = now;
}

export function open(state: State, modal: Modal, now = Date.now()): void {
  state.modal = modal;
  state.modalAt = now;
}

export type Command =
  | { kind: 'none' }
  | { kind: 'redraw' }
  | { kind: 'quit' }
  | { kind: 'lock' }
  | { kind: 'refresh' }
  | { kind: 'load'; page: Page }
  | { kind: 'unlock'; password: string }
  | { kind: 'open'; name: string }
  | { kind: 'edit'; name: string }
  | { kind: 'history'; name: string }
  | { kind: 'copy'; name: string }
  | { kind: 'copy-text'; text: string }
  | { kind: 'invite' }
  | { kind: 'submit' }
  | { kind: 'act'; act: Act }
  | { kind: 'setting'; id: 'autolock' | 'clipboard' | 'language' | Toggle }
  | { kind: 'news'; link: NewsLink }
  | { kind: 'proposal'; action: 'accept' | 'reject' | 'reveal' }
  | { kind: 'decide'; decision: 'approve' | 'deny' };

export interface Key {
  name: string;
  sequence: string;
  ctrl?: boolean;
  meta?: boolean;
  shift?: boolean;
}

const NONE: Command = { kind: 'none' };
const REDRAW: Command = { kind: 'redraw' };
const typed = (key: Key): string | null =>
  !key.ctrl && !key.meta && [...key.sequence].length === 1 && key.sequence >= ' ' && key.sequence !== '\x7f' ? key.sequence : null;
const erase = (text: string): string => [...text].slice(0, -1).join('');
const isEnter = (name: string): boolean => name === 'return' || name === 'enter' || name === 'kpenter';
/** Délai avant qu'une confirmation accepte « o » : une touche déjà en route ne détruit rien. */
export const CONFIRM_ARM_MS = 350;

const cycle = <T,>(list: readonly T[], current: T, step: number): T =>
  list[(Math.max(0, list.indexOf(current)) + step + list.length) % list.length]!;

function formKey(state: State, form: Form, key: Key): Command {
  if (form.busy) return NONE;
  if (key.name === 'escape') {
    if (form.forced) state.toast = { text: t('choisis ton mot de passe pour continuer'), tone: 'dim', at: Date.now(), until: Date.now() + 3000 };
    else state.modal = null;
    return REDRAW;
  }
  const field = form.fields[form.focus]!;
  const move = (step: number) => {
    form.focus = (form.focus + step + form.fields.length) % form.fields.length;
    return REDRAW;
  };
  if (key.ctrl && key.name === 's') return { kind: 'submit' };
  if (key.name === 'down' || (key.name === 'tab' && !key.shift)) return move(1);
  if (key.name === 'up' || key.name === 'tab') return move(-1);
  if (isEnter(key.name)) return form.focus === form.fields.length - 1 ? { kind: 'submit' } : move(1);

  form.error = null;
  if (field.kind === 'choice') {
    if (key.name === 'left' || key.name === 'right') field.value = cycle(field.choices!, field.value, key.name === 'left' ? -1 : 1);
    return REDRAW;
  }
  if (key.name === 'backspace') field.value = erase(field.value);
  else if (key.ctrl && key.name === 'u') field.value = '';
  else field.value += typed(key) ?? '';
  return REDRAW;
}

function modalKey(state: State, modal: Modal, key: Key, size: { cols: number; rows: number }, now: number): Command {
  if (modal.kind === 'form') return formKey(state, modal, key);
  const close = (): Command => {
    state.modal = null;
    return REDRAW;
  };
  if (modal.kind === 'recovery') {
    // « n » (noté) seulement, après un délai, et jamais quand l'écran est trop petit pour les montrer.
    if (key.name !== 'n' || now - modal.openedAt < CONFIRM_ARM_MS) return NONE;
    return close();
  }
  if (modal.kind === 'confirm') {
    if (key.name === 'escape' || key.name === 'n') return close();
    // « o » (oui) ou « y » (yes), dans les deux langues. Entrée ne détruit rien.
    if ((key.name !== 'o' && key.name !== 'y') || now - modal.openedAt < CONFIRM_ARM_MS) return NONE;
    state.modal = null;
    return { kind: 'act', act: modal.act };
  }
  if (modal.kind === 'history') {
    if (key.name === 'escape' || key.name === 'q') return close();
    const count = modal.versions?.length ?? 0;
    if (key.name === 'up' || key.name === 'k') modal.sel = clamp(modal.sel - 1, Math.max(0, count - 1));
    else if (key.name === 'down' || key.name === 'j') modal.sel = clamp(modal.sel + 1, Math.max(0, count - 1));
    else if (isEnter(key.name)) {
      const version = modal.versions?.[modal.sel];
      if (!version || version.current) return NONE;
      open(
        state,
        {
          kind: 'confirm',
          title: t('revenir à une version'),
          message: t('Revenir à la version {version} de « {name} » ? Une nouvelle version sera créée.', { version: version.version, name: modal.name }),
          act: { type: 'rollback', name: modal.name, version: version.version },
          openedAt: now,
        },
        now,
      );
    }
    return REDRAW;
  }
  if (modal.kind === 'proposal') {
    if (modal.busy) return NONE;
    if (key.name === 'escape') {
      state.later.add(modal.proposal.id);
      state.toast = { text: t('demande repoussée — v pour la rouvrir'), tone: 'dim', at: now, until: now + 3000 };
      return close();
    }
    if (now - modal.openedAt < REQUEST_ARM_MS) return NONE;
    modal.error = null;
    if (key.name === 'x' || key.name === 'n') return { kind: 'proposal', action: 'reject' };
    if (key.name === 'g') {
      if (modal.value === null) return { kind: 'proposal', action: 'reveal' };
      modal.value = null;
    } else if (key.name === 'o') {
      if (!modal.seen) modal.error = t('fiche incomplète à l’écran : agrandis le terminal ou passe par « hush review »');
      else if (!modal.proposal.exists) return { kind: 'proposal', action: 'accept' };
      else modal.error = t('ce nom est déjà pris (corbeille comprise) : impossible à ajouter');
    } else modal.error = t('o pour ajouter, x pour refuser');
    return REDRAW;
  }
  if (modal.kind === 'news') {
    if (key.name === 's') return { kind: 'news', link: 'site' };
    if (key.name === 'g') return { kind: 'news', link: 'github' };
    return key.name === 'escape' || isEnter(key.name) ? close() : NONE;
  }
  if (modal.kind === 'notice' && modal.copy !== null && key.name === 'y') return { kind: 'copy-text', text: modal.copy };
  // Une valeur affichée une seule fois ne se ferme que par échappement.
  if (key.name === 'escape' || (modal.kind === 'help' && (key.name === 'q' || key.sequence === '?'))) return close();
  return NONE;
}

const confirm = (state: State, title: string, message: string, act: Act, now: number): Command => {
  open(state, { kind: 'confirm', title, message, act, openedAt: now }, now);
  return REDRAW;
};

function listKey(state: State, key: Key, size: { rows: number }, now: number): Command {
  const list = visible(state);
  const page = Math.max(1, size.rows - 8);
  const move = (to: number): Command => {
    state.sel = clamp(to, Math.max(0, list.length - 1));
    return REDRAW;
  };
  const folder = (step: number): Command => {
    state.folder = clamp(state.folder + step, folders(state).length - 1);
    state.sel = 0;
    state.pageAt = now;
    return REDRAW;
  };
  const selected = list[state.sel];
  const trash = inTrash(state);
  switch (key.name) {
    case 'up':
    case 'k':
      return move(state.sel - 1);
    case 'down':
    case 'j':
      return move(state.sel + 1);
    case 'pageup':
      return move(state.sel - page);
    case 'pagedown':
      return move(state.sel + page);
    case 'home':
      return move(0);
    case 'end':
      return move(list.length - 1);
    case 'left':
    case 'h':
      return folder(-1);
    case 'right':
    case 'l':
      return folder(1);
    case 'r':
      return trash && selected ? { kind: 'act', act: { type: 'restore', name: selected.name } } : { kind: 'refresh' };
    case 'n':
      open(state, itemForm(), now);
      return REDRAW;
    case 'escape':
      if (!state.query) return NONE;
      state.query = '';
      state.sel = 0;
      return REDRAW;
  }
  if (key.sequence === '/') {
    state.searching = true;
    return REDRAW;
  }
  if (!selected) return NONE;
  if (key.name === 'x') {
    return trash
      ? confirm(state, t('suppression définitive'), t('Supprimer définitivement « {name} » et tout son historique ?', { name: selected.name }), { type: 'purge', name: selected.name }, now)
      : confirm(state, t('corbeille'), t('Déplacer « {name} » dans la corbeille ? Il restera restaurable.', { name: selected.name }), { type: 'trash', name: selected.name }, now);
  }
  if (trash) return NONE;
  if (key.name === 'y') return { kind: 'copy', name: selected.name };
  if (key.name === 'e') return { kind: 'edit', name: selected.name };
  if (isEnter(key.name)) return { kind: 'open', name: selected.name };
  return NONE;
}

function pageKey(state: State, page: Exclude<Page, 'secrets'>, key: Key, size: { rows: number }, now: number): Command {
  const last = Math.max(0, rowCount(state, page) - 1);
  const move = (to: number): Command => {
    state.rows[page] = clamp(to, last);
    return REDRAW;
  };
  const step = Math.max(1, size.rows - 10);
  switch (key.name) {
    case 'up':
    case 'k':
      return move(state.rows[page] - 1);
    case 'down':
    case 'j':
      return move(state.rows[page] + 1);
    case 'pageup':
      return move(state.rows[page] - step);
    case 'pagedown':
      return move(state.rows[page] + step);
    case 'home':
      return move(0);
    case 'end':
      return move(last);
    case 'r':
      return { kind: 'load', page };
    case 'escape':
      goTo(state, 'secrets', now);
      return REDRAW;
  }

  if (page === 'tokens') {
    if (key.name === 'n') {
      open(state, tokenForm(), now);
      return REDRAW;
    }
    const token = state.tokens?.[state.rows.tokens];
    if (!token || token.status === 'révoqué') return NONE;
    if (isEnter(key.name) || key.name === 'x') {
      return confirm(state, t('révoquer un jeton'), t('Révoquer « {name} » ? Ses clés emballées seront détruites immédiatement.', { name: token.name }), { type: 'revoke', id: token.id, name: token.name }, now);
    }
    if (key.name === 'o') {
      return confirm(state, t('nouveau jeton'), t('Créer un nouveau jeton pour « {name} » et révoquer l’ancien ?', { name: token.name }), { type: 'rotate', id: token.id, name: token.name }, now);
    }
    return NONE;
  }

  if (page === 'audit') {
    if (key.name !== 'd') return NONE;
    state.auditDenied = !state.auditDenied;
    state.rows.audit = 0;
    state.pageAt = now;
    return { kind: 'load', page };
  }

  if (page === 'devices') {
    if (key.name === 'i') return { kind: 'invite' };
    const client = state.clients?.[state.rows.devices];
    if (!client || !(isEnter(key.name) || key.name === 'x')) return NONE;
    return confirm(state, t('révoquer un appareil'), t('Révoquer « {label} » ? Il ne pourra plus parler à ce coffre.', { label: client.label }), { type: 'unpair', id: client.id, name: client.label }, now);
  }

  const setting = SETTINGS[state.rows.settings]!;
  const side = key.name === 'left' || key.name === 'h' ? -1 : key.name === 'right' || key.name === 'l' || isEnter(key.name) ? 1 : 0;
  if (setting === 'passwd' || setting === 'doctor') {
    if (!isEnter(key.name)) return NONE;
    open(state, setting === 'passwd' ? passwordForm() : doctorForm(), now);
    return REDRAW;
  }
  if (setting === 'news') {
    const news = latestNews();
    if (!isEnter(key.name) || !news) return NONE;
    open(state, { kind: 'news', news, failed: null }, now);
    return REDRAW;
  }
  if (!side) return NONE;
  if (isToggle(setting)) state.settings[setting] = !state.settings[setting];
  if (setting === 'autolock') state.settings.autoLockMinutes = nextAutoLock(state.settings.autoLockMinutes, side);
  if (setting === 'clipboard') state.settings.clipboardSeconds = cycle<number>(CLIPBOARD_CHOICES, state.settings.clipboardSeconds, side);
  return { kind: 'setting', id: setting };
}

const SHORTCUTS: Record<string, Page> = { t: 'tokens', a: 'audit', p: 'devices', s: 'settings' };

const tooSmall = (size: { cols: number; rows: number }): boolean => size.cols < MIN_COLS || size.rows < MIN_ROWS;

export function handleKey(state: State, key: Key, size: { cols: number; rows: number }, now = Date.now()): Command {
  // Trop petit, l'écran ne montre que « Terminal trop petit » : on ne peut que
  // verrouiller ou quitter.
  if (tooSmall(size)) {
    if (state.locked) return key.name === 'escape' ? { kind: 'quit' } : NONE;
    if (key.ctrl && key.name === 'l') return { kind: 'lock' };
    return key.name === 'q' && !key.ctrl ? { kind: 'quit' } : NONE;
  }
  if (state.locked) {
    if (key.name === 'escape') return { kind: 'quit' };
    if (state.unlockingAt !== null) return NONE;
    if (isEnter(key.name)) {
      const password = state.password;
      if (!password) return NONE;
      state.password = '';
      state.error = null;
      state.unlockingAt = now;
      return { kind: 'unlock', password };
    }
    if (key.name === 'backspace') state.password = erase(state.password);
    else state.password += typed(key) ?? '';
    state.error = null;
    return REDRAW;
  }

  // Verrouiller passe avant tout : demande, formulaire ou secret affiché.
  if (key.ctrl && key.name === 'l') return { kind: 'lock' };

  const request = state.request;
  if (request) {
    if (request.decision) return NONE;
    const action = press(request.view, key.name, sheet(request.view, size.cols, size.rows, now), now);
    if (action === 'approve' || action === 'deny') return { kind: 'decide', decision: action };
    if (action === 'later') {
      state.later.add(request.view.request.id);
      state.request = null;
      state.toast = { text: t('demande repoussée — v pour la rouvrir'), tone: 'dim', at: now, until: now + 3000 };
    }
    return REDRAW;
  }

  if (state.modal) return modalKey(state, state.modal, key, size, now);

  if (state.searching) {
    if (key.name === 'escape') {
      state.searching = false;
      state.query = '';
    } else if (isEnter(key.name)) state.searching = false;
    else if (key.name === 'up') state.sel -= 1;
    else if (key.name === 'down') state.sel += 1;
    else if (key.name === 'backspace') state.query = erase(state.query);
    else state.query += typed(key) ?? '';
    if (key.name !== 'up' && key.name !== 'down') state.sel = 0;
    clampSelection(state);
    return REDRAW;
  }

  if (key.name === 'q') return { kind: 'quit' };
  if (key.sequence === '?') {
    open(state, { kind: 'help' }, now);
    return REDRAW;
  }
  if (key.name === 'v') {
    state.later.clear();
    state.reviewing = true;
    return { kind: 'refresh' };
  }
  const switchTo = (page: Page): Command => {
    goTo(state, page, now);
    return { kind: 'load', page };
  };
  const index = ['1', '2', '3', '4', '5'].indexOf(key.sequence);
  if (index >= 0) return switchTo(PAGES[index]!);
  if (key.name === 'tab') return switchTo(PAGES[(PAGES.indexOf(state.page) + (key.shift ? PAGES.length - 1 : 1)) % PAGES.length]!);
  const shortcut = SHORTCUTS[key.name];
  if (shortcut && !state.detail && shortcut !== state.page) return switchTo(shortcut);

  if (state.detail) {
    const { summary, full } = state.detail;
    if (key.name === 'escape' || key.name === 'backspace') {
      state.detail = null;
      state.pageAt = now;
      return REDRAW;
    }
    if (key.name === 'g' && full) {
      state.detail.revealedAt = state.detail.revealedAt === null ? now : null;
      return REDRAW;
    }
    if (key.name === 'y') return { kind: 'copy', name: summary.name };
    if (key.name === 'e') return { kind: 'edit', name: summary.name };
    if (key.name === 'h') return { kind: 'history', name: summary.name };
    const step = key.name === 'up' ? -1 : key.name === 'down' ? 1 : 0;
    const page = key.name === 'pageup' ? -1 : key.name === 'pagedown' ? 1 : 0;
    if (step || page) {
      const body = detailSheet(state.detail, size.cols, size.rows);
      state.detail.scroll = clamp(body.offset + step + page * Math.max(1, body.view - 1), body.max);
      return REDRAW;
    }
    if (key.name === 'x') {
      return confirm(state, t('corbeille'), t('Déplacer « {name} » dans la corbeille ? Il restera restaurable.', { name: summary.name }), { type: 'trash', name: summary.name }, now);
    }
    return NONE;
  }

  return state.page === 'secrets' ? listKey(state, key, size, now) : pageKey(state, state.page, key, size, now);
}

/** Texte collé : dans le mot de passe, le champ ouvert ou la recherche. */
export function paste(state: State, text: string, size = { cols: MIN_COLS, rows: MIN_ROWS }): boolean {
  if (tooSmall(size)) return false;
  const flat = text.replace(/[\r\n]+$/, '');
  if (state.locked) {
    if (state.unlockingAt !== null) return false;
    state.password += flat;
    return true;
  }
  if (state.request) return false;
  const modal = state.modal;
  if (modal?.kind === 'form') {
    const field = modal.fields[modal.focus]!;
    if (field.kind === 'choice' || modal.busy) return false;
    // Seule la valeur d'un secret garde ses sauts de ligne (clé SSH, fichier .env).
    field.value += field.id === 'value' ? flat : flat.replace(/[\r\n]+/g, ' ');
    return true;
  }
  if (!modal && state.searching) {
    state.query += flat.replace(/[\r\n]+/g, ' ');
    state.sel = 0;
    return true;
  }
  return false;
}
