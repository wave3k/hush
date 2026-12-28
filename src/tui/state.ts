// SPDX-License-Identifier: AGPL-3.0-or-later
import { getLocale, t, type Locale } from '../i18n.ts';
import type { ClientInfo, StatusPayload } from '../broker/protocol.ts';
import type { DoctorReport } from '../doctor.ts';
import type { AuditReport } from '../audit.ts';
import type { AccessRequest } from '../requests.ts';
import type { Proposal } from '../proposals.ts';
import type { ItemFull, ItemSummary } from '../ops.ts';
import type { TokenSummary } from '../tokens.ts';
import type { ItemType, VersionInfo } from '../vault.ts';
import type { NewsLink, News } from '../news.ts';
import { DEFAULT_PREFERENCES, type Preferences } from '../config.ts';
import type { ContextView } from './client.ts';

export type SetupStep =
  | 'welcome'
  | 'intro'
  | 'safety'
  | 'create'
  | 'connect'
  | 'recovery'
  | 'prefs'
  | 'agent';

export interface SetupState {
  step: SetupStep;
  password: string;
  confirm: string;
  focus: 0 | 1;
  host: string;
  code: string;
  fingerprint: string;
  connectStep: 'host' | 'fingerprint' | 'code';
  error?: string;
  /** Mot de passe court déjà signalé : le prochain ↵ l'accepte. */
  weak?: boolean;
  /** Minutes. 0 = jamais. */
  autoLockMinutes: number;
  /** Secondes. 0 = jamais. */
  clipboardSeconds: number;
  /** Langue choisie pendant le setup : `fr` ou `en`. */
  lang: string;
  prefsSel: 0 | 1 | 2;
}

export const initialSetup = (): SetupState => ({
  step: 'welcome',
  password: '',
  confirm: '',
  focus: 0,
  host: '',
  code: '',
  fingerprint: '',
  connectStep: 'host',
  autoLockMinutes: 15,
  clipboardSeconds: 30,
  // La langue déjà active (HUSH_LANG, préférences) : le premier lancement ne
  // doit pas repasser en français quand l'utilisateur a demandé l'anglais.
  lang: getLocale(),
  prefsSel: 0,
});

export const CLIPBOARD_CHOICES = [0, 15, 30, 60] as const;

export const formatClipboard = (seconds: number): string => (seconds <= 0 ? t('jamais') : `${seconds} s`);

export type Screen =
  | 'onboarding'
  | 'home'
  | 'main'
  | 'detail'
  | 'tokens'
  | 'contexts'
  | 'clients'
  | 'audit'
  | 'help'
  | 'settings';

export type Folder = 'all' | 'trash' | string;

export interface FormFields {
  name: string;
  type: ItemType;
  value: string;
  username: string;
  url: string;
  tags: string;
  notes: string;
}

export const FORM_LABELS = [
  'Nom',
  'Type',
  'Valeur',
  'Identifiant',
  'URL',
  'Tags',
  'Notes',
] as const;

export const emptyFields = (): FormFields => ({
  name: '',
  type: 'password',
  value: '',
  username: '',
  url: '',
  tags: '',
  notes: '',
});

export type PendingAction =
  | { kind: 'rm'; name: string }
  | { kind: 'purge'; name: string }
  | { kind: 'restore'; name: string }
  | { kind: 'revoke-token'; id: string; name: string }
  | { kind: 'rotate-token'; id: string; name: string }
  | { kind: 'purge-tokens' }
  | { kind: 'unpair'; id: string; label: string }
  | { kind: 'disconnect'; name: string }
  | { kind: 'rollback'; name: string; version: number }
  | { kind: 'reseal'; password: string };

export type Modal =
  | { kind: 'unlock'; input: string; error?: string }
  | {
      kind: 'form';
      mode: 'add' | 'edit';
      original?: string;
      fields: FormFields;
      focus: number;
      error?: string;
    }
  | { kind: 'confirm'; title: string; message: string; action: PendingAction }
  | { kind: 'history'; name: string; versions: VersionInfo[]; sel: number }
  | {
      kind: 'token';
      title: string;
      name: string;
      token: string;
      expiresAt: number;
      wrapped: number;
      sensitive: string[];
      /** Vrai : le jeton couvre ces secrets sensibles. Faux : laissés de côté. */
      sensitiveCovered?: boolean;
    }
  | { kind: 'invite'; words: string[]; expiresAt: number }
  | { kind: 'recovery'; words: string[]; fingerprint: string; openedAt: number }
  | { kind: 'init'; password: string; confirm: string; focus: 0 | 1; error?: string; weak?: boolean }
  | {
      kind: 'connect';
      step: 'host' | 'fingerprint' | 'code';
      host: string;
      code: string;
      fingerprint?: string;
      error?: string;
    }
  | { kind: 'notice'; title: string; lines: string[] }
  /** Nouveautés de la version. `failed` : le navigateur ne s'est pas ouvert, on montre l'adresse. */
  | { kind: 'news'; news: News; failed: NewsLink | null }
  | { kind: 'rename'; from: string; input: string; error?: string }
  | { kind: 'token-create'; fields: TokenDraft; focus: number; error?: string }
  | { kind: 'passwd'; current: string; next: string; confirm: string; focus: 0 | 1 | 2; error?: string; forced?: boolean }
  | {
      kind: 'recover';
      phrase: string;
      next: string;
      confirm: string;
      replace: boolean;
      focus: 0 | 1 | 2 | 3;
      error?: string;
    }
  | { kind: 'recovery-key'; password: string; error?: string }
  | { kind: 'doctor'; password: string; report: DoctorReport | null; error?: string }
  /**
   * Secret proposé par un agent. `value` : sa valeur, une fois demandée.
   * `seen` : la fiche a été affichée en entier au moins une fois ; sinon, elle ne s'accepte pas.
   */
  | { kind: 'proposal'; proposal: Proposal; value: string | null; openedAt: number; error?: string; seen?: boolean }
  /** Demande d'accès d'un agent, ouverte d'elle-même quand elle arrive. */
  | {
      kind: 'request';
      request: AccessRequest;
      ttlSel: number;
      usesSel: number;
      focus: 0 | 1;
      /** Ouverture : les touches tapées dans la foulée sont ignorées. */
      openedAt: number;
      error?: string;
    };

/**
 * Une modale qui agit avec la session n'a rien à faire sur un coffre
 * verrouillé. Celles qui demandent leur propre secret, ou ne touchent pas au
 * contenu du coffre, s'ouvrent justement dans cet état : elles sont dessinées
 * et reçoivent la frappe. Tout nouveau genre de modale en a besoin par défaut.
 */
export function needsSession(modal: Modal): boolean {
  switch (modal.kind) {
    case 'unlock':
    case 'recover':
    case 'recovery':
    case 'recovery-key':
    case 'passwd':
    case 'doctor':
    case 'connect':
    case 'init':
    case 'rename':
    case 'news':
      return false;
    case 'confirm':
      return modal.action.kind !== 'disconnect' && modal.action.kind !== 'reseal';
    default:
      return true;
  }
}

export interface Toast {
  text: string;
  kind: 'ok' | 'err' | 'info';
  until: number;
}

export type SettingsItem =
  | 'autolock'
  | 'rotate-autolock'
  | 'clipboard'
  | 'request-popup'
  | 'approval-window'
  | 'language'
  | 'mouse'
  | 'whats-new'
  | 'news'
  | 'passwd'
  | 'recovery-key'
  | 'recover'
  | 'doctor';

/**
 * Libellés des réglages, traduits à l'appel et non au chargement du module :
 * `initLocale()` lit la langue plus tard, donc un `t()` au niveau module
 * figerait le français avant que l'anglais soit connu.
 */
export function settingsLabel(item: SettingsItem): string {
  return t(SETTINGS_SOURCE[item]);
}

const SETTINGS_SOURCE: Record<SettingsItem, string> = {
  autolock: 'Verrouillage automatique',
  'rotate-autolock': 'Appliquer maintenant',
  clipboard: 'Effacement du presse-papiers',
  'request-popup': 'Ouverture auto des demandes',
  'approval-window': 'Fenêtre d’approbation',
  language: 'Langue',
  mouse: 'Souris',
  'whats-new': 'Nouveautés après mise à jour',
  news: 'Voir les nouveautés',
  passwd: 'Changer le mot de passe',
  'recovery-key': 'Nouvelle clé de secours',
  recover: 'Mot de passe oublié',
  doctor: 'Diagnostic',
};

export interface SettingsView {
  autoLockSeconds: number;
  /** Valeur choisie, appliquée au prochain déverrouillage. */
  pendingAutoLock: number | null;
  hostname: string;
  vaultPath: string;
  /** Langue de l'interface, appliquée à chaud. */
  lang: Locale;
  /** Réglages enregistrés sur ce poste. */
  preferences: Preferences;
}

/** Les réglages à deux positions, et la préférence qu'ils changent. */
export const TOGGLES = {
  'request-popup': 'requestPopup',
  'approval-window': 'approvalWindow',
  mouse: 'mouse',
  'whats-new': 'whatsNew',
} as const satisfies Partial<Record<SettingsItem, keyof Preferences>>;

export const isToggle = (item: SettingsItem): item is keyof typeof TOGGLES => item in TOGGLES;

export interface Hit {
  action: 'item' | 'folder' | 'tab' | 'button';
  key: string;
}

export interface Mouse {
  x: number;
  y: number;
  hit: Hit | null;
  scroll: -1 | 0 | 1;
}

export interface ViewState {
  screen: Screen;
  context: string;
  remote: boolean;
  unlocked: boolean;
  status: StatusPayload | null;
  items: ItemSummary[];
  trash: ItemSummary[];
  tags: string[];
  folder: Folder;
  sel: number;
  listOffset: number;
  filter: string;
  filtering: boolean;
  detail: ItemFull | null;
  revealed: boolean;
  tokens: TokenSummary[];
  tokenSel: number;
  /** Défilement du panneau de détail d'un jeton, quand il ne tient pas. */
  tokenOffset: number;
  clients: ClientInfo[];
  clientSel: number;
  /** Journal d'audit : dernières entrées, plus récentes d'abord. */
  audit: AuditReport | null;
  auditSel: number;
  /** Seulement les refus et les échecs. */
  auditDenied: boolean;
  contexts: ContextView[];
  ctxSel: number;
  onboardingSel: number;
  /** Défilement de l'aide quand elle ne tient pas en deux colonnes. */
  helpOffset: number;
  setup: SetupState;
  settings: SettingsView;
  settingsSel: number;
  hover: Hit | null;
  modal: Modal | null;
  toast: Toast | null;
  busy: boolean;
  /** La liste du coffre ouvert : vide tant qu'elle n'est pas lue, ce n'est pas « aucun secret ». */
  list: 'pending' | 'ready' | 'failed';
  /** Première rangée visible de la fiche d'un secret, quand elle ne tient pas. */
  detailScroll: number;
  spinner: number;
  quit: boolean;
}

export const initialViewState = (): ViewState => ({
  screen: 'main',
  context: 'local',
  remote: false,
  unlocked: false,
  status: null,
  items: [],
  trash: [],
  tags: [],
  folder: 'all',
  sel: 0,
  listOffset: 0,
  filter: '',
  filtering: false,
  detail: null,
  revealed: false,
  tokens: [],
  tokenSel: 0,
  tokenOffset: 0,
  clients: [],
  clientSel: 0,
  audit: null,
  auditSel: 0,
  auditDenied: false,
  contexts: [],
  ctxSel: 0,
  onboardingSel: 0,
  helpOffset: 0,
  setup: initialSetup(),
  settings: {
    autoLockSeconds: 0,
    pendingAutoLock: null,
    hostname: '',
    vaultPath: '',
    lang: 'fr',
    preferences: { ...DEFAULT_PREFERENCES },
  },
  settingsSel: 0,
  hover: null,
  modal: null,
  toast: null,
  busy: false,
  list: 'pending',
  detailScroll: 0,
  spinner: 0,
  quit: false,
});

export const clamp = (value: number, low: number, high: number): number =>
  Math.max(low, Math.min(high, value));

/**
 * Ferme la modale et remet à zéro ce qu'elle portait de secret. Le but n'est
 * pas seulement de la détacher : au verrouillage, une valeur en clair ne doit
 * pas survivre dans l'objet (formulaire, jeton, mots de secours, mot de passe).
 */
export function closeModal(state: ViewState): void {
  const modal = state.modal;
  if (!modal) return;

  switch (modal.kind) {
    case 'unlock':
      modal.input = '';
      break;
    case 'form':
      modal.fields.value = '';
      break;
    case 'token':
      modal.token = '';
      break;
    case 'invite':
    case 'recovery':
      modal.words = [];
      break;
    case 'init':
      modal.password = '';
      modal.confirm = '';
      break;
    case 'connect':
      modal.code = '';
      break;
    case 'token-create':
      modal.fields.name = '';
      modal.fields.tags = '';
      modal.fields.items = '';
      modal.fields.types = '';
      modal.fields.ttl = '';
      modal.fields.uses = '';
      break;
    case 'passwd':
      modal.current = '';
      modal.next = '';
      modal.confirm = '';
      break;
    case 'recover':
      modal.phrase = '';
      modal.next = '';
      modal.confirm = '';
      break;
    case 'recovery-key':
    case 'doctor':
      modal.password = '';
      break;
    case 'confirm':
      if (modal.action.kind === 'reseal') modal.action.password = '';
      break;
    case 'proposal':
      modal.value = null;
      break;
    case 'history':
    case 'notice':
    case 'news':
    case 'request':
      break;
  }

  state.modal = null;
}

export const parseTags = (text: string): string[] =>
  text
    .split(',')
    .map((tag) => tag.trim())
    .filter(Boolean);

export const mouseAt = (x: number, y: number, hit: Hit | null = null, scroll: -1 | 0 | 1 = 0): Mouse => ({
  x,
  y,
  hit,
  scroll,
});

export const SETTINGS_ITEMS: SettingsItem[] = [
  'autolock',
  'rotate-autolock',
  'clipboard',
  'request-popup',
  'approval-window',
  'language',
  'mouse',
  'whats-new',
  'news',
  'passwd',
  'recovery-key',
  'recover',
  'doctor',
];

export interface TokenDraft {
  name: string;
  tags: string;
  items: string;
  types: string;
  ttl: string;
  uses: string;
  /** « oui » : le jeton couvre aussi les secrets sensibles tagués (SENSITIVE_TYPES). */
  sensitive: string;
}

export const emptyTokenDraft = (): TokenDraft => ({
  name: '',
  tags: '',
  items: '',
  types: '',
  ttl: '1h',
  uses: '200',
  sensitive: '',
});

const TOKEN_FIELD_SOURCE = ['Agent', 'Tags', 'Items', 'Types', 'Durée', 'Usages', 'Sensibles'] as const;
/** Traduits à l'appel : voir `settingsLabel`. */
export const tokenFields = (): readonly string[] => TOKEN_FIELD_SOURCE.map((field) => t(field));
export const TOKEN_FIELD_COUNT = TOKEN_FIELD_SOURCE.length;

/** Champs du jeton parcourus avec ← →, pas saisis au clavier. */
export const TOKEN_SELECTS = [3, 4, 5, 6] as const;

/** Rangées de liste de noms : ← → y propose les tags (ou items) existants. */
export const TOKEN_PICKS = [1, 2] as const;

export const TOKEN_TTL_CHOICES = ['30m', '1h', '12h', '1d', '7d', '30d', '90d', '365d'] as const;

/** « illimité » est traduit à l'appel ; les autres crans sont des valeurs. */
export const tokenUseChoices = (): readonly string[] => ['1', '10', '50', '200', '1000', t('illimité')];

/**
 * Champ « liste séparée par des virgules » parcouru avec ← →. Le dernier mot,
 * celui qu'on est en train d'écrire, prend tour à tour : ce qui est tapé (ou
 * rien, pour en écrire un nouveau), puis chaque valeur déjà connue qui n'est
 * pas encore dans la liste. Taper « , » passe au mot suivant.
 */
export function cycleList(text: string, known: readonly string[], delta: number): string {
  const parts = text.split(',');
  const partial = (parts.pop() ?? '').trim();
  const kept = parts.map((part) => part.trim()).filter(Boolean);
  const free = [...new Set(known)].filter((value) => !kept.includes(value));
  const slots = [...new Set([partial === '' || free.includes(partial) ? '' : partial, ...free])];
  const index = slots.indexOf(partial);
  const next = slots[((index >= 0 ? index : 0) + delta + slots.length) % slots.length]!;
  return kept.length ? `${kept.join(', ')}, ${next}` : next;
}

/** Fait défiler une liste fermée. Une valeur inconnue repart du premier cran. */
export function cycleChoice<T extends string>(list: readonly T[], current: string, delta: number): T {
  const index = list.indexOf(current as T);
  const start = index >= 0 ? index : 0;
  return list[(start + delta + list.length) % list.length]!;
}

/** Choix de verrouillage auto, en minutes : `0` désactive le minuteur. */
export const AUTOLOCK_CHOICES = [0, 5, 15, 30, 60] as const;

export function nextAutoLock(current: number, delta: number): number {
  const list = AUTOLOCK_CHOICES as readonly number[];
  const exact = list.indexOf(current);
  if (exact >= 0) {
    const next = exact + delta;
    return list[Math.max(0, Math.min(list.length - 1, next))]!;
  }

  // Valeur imposée par l'environnement (ex. HUSH_AUTO_LOCK=900) : au lieu de
  // tomber sur le premier choix, on rejoint le cran voisin dans la direction demandée.
  if (delta > 0) return list.find((value) => value > current) ?? list[list.length - 1]!;
  const below = list.filter((value) => value < current);
  return below.length > 0 ? below[below.length - 1]! : list[0]!;
}

/** Durées et usages proposés pour un accès accordé. */
export const GRANT_TTL_CHOICES = [5 * 60, 10 * 60, 3600, 8 * 3600, 86400] as const;
export const GRANT_USES_CHOICES = [1, 5, 20, null] as const;

export const formatGrantTtl = (seconds: number): string =>
  seconds < 3600 ? `${seconds / 60} min` : seconds < 86400 ? `${seconds / 3600} h` : `${seconds / 86400} j`;
export const formatGrantUses = (uses: number | null): string =>
  uses === null ? t('illimités') : uses === 1 ? t('1 usage') : t('{uses} usages', { uses });

/** Défauts : 10 minutes et un seul usage, y compris pour un tag. */
export const requestModal = (request: AccessRequest): Extract<Modal, { kind: 'request' }> => ({
  kind: 'request',
  request,
  ttlSel: 1,
  usesSel: 0,
  focus: 0,
  openedAt: Date.now(),
});

/**
 * Une demande s'ouvre d'elle-même : pendant ce délai, rien de ce qui était en
 * train d'être tapé ne compte. Et seul « o » accorde — jamais Entrée.
 */
export const REQUEST_ARM_MS = 1500;

/** La clé de secours ne se ferme qu’avec « n », et pas avant ce délai. */
export const RECOVERY_ARM_MS = 500;

/**
 * Deux vues de la même demande montrent-elles le même périmètre ? `matches` et
 * `sensitive` sont recalculés à chaque lecture : un secret ajouté entre
 * l'affichage et `o` doit forcer une relecture, pas être accordé à l'aveugle.
 */
export function sameRequestView(shown: AccessRequest, fresh: AccessRequest): boolean {
  // Contenu et clé du demandeur : la raison et le nom affichés comptent aussi.
  if (shown.digest !== fresh.digest) return false;
  if (shown.kind !== fresh.kind || shown.target !== fresh.target) return false;
  if (shown.matches !== fresh.matches) return false;
  if (shown.sensitive.length !== fresh.sensitive.length) return false;

  const a = [...shown.sensitive].sort();
  const b = [...fresh.sensitive].sort();
  return a.every((name, index) => name === b[index]);
}

export const formatAutoLock = (seconds: number): string =>
  seconds <= 0 ? t('jamais') : seconds < 60 ? `${seconds} s` : `${Math.round(seconds / 60)} min`;

export const matchesFilter = (item: ItemSummary, filter: string): boolean => {
  const query = filter.trim().toLowerCase();
  if (!query) return true;

  return (
    item.name.toLowerCase().includes(query) ||
    item.type.toLowerCase().includes(query) ||
    item.tags.some((tag) => tag.toLowerCase().includes(query))
  );
};

/** `list(trash: true)` renvoie tout le coffre : ne garder que les supprimés. */
export const onlyDeleted = (items: ItemSummary[]): ItemSummary[] =>
  items.filter((item) => item.deleted_at !== null);

export function visibleItems(state: ViewState): ItemSummary[] {
  const base =
    state.folder === 'trash'
      ? state.trash
      : state.folder.startsWith('tag:')
        ? state.items.filter((item) => item.tags.includes(state.folder.slice(4)))
        : state.items;

  return base.filter((item) => matchesFilter(item, state.filter));
}

export function folderKeys(state: ViewState): Folder[] {
  return ['all', ...state.tags.map((tag) => `tag:${tag}`), 'trash'];
}

export function cycleFolder(state: ViewState, delta: number): Folder {
  const keys = folderKeys(state);
  const index = Math.max(0, keys.indexOf(state.folder));
  return keys[(index + delta + keys.length) % keys.length]!;
}

export const folderLabel = (folder: Folder): string =>
  folder === 'all' ? t('Tous') : folder === 'trash' ? t('Corbeille') : folder.slice(4);

export const tokenScope = (token: TokenSummary): string => {
  const parts = [
    ...token.tags.map((tag) => `tag:${tag}`),
    ...token.items.map((item) => `item:${item}`),
    ...(token.types.length ? [`types:${token.types.join(',')}`] : []),
  ];
  return parts.join(' · ') || '—';
};

/** Étiquette courte d'un délai restant. */
export function remaining(expiresAt: number, now = Date.now()): string {
  const seconds = Math.round((expiresAt - now) / 1000);
  if (seconds <= 0) return t('expiré');

  const days = Math.floor(seconds / 86_400);
  const hours = Math.floor((seconds % 86_400) / 3600);
  const minutes = Math.floor((seconds % 3600) / 60);

  // Unit suffixes are translated once, so "6 j 23 h" never leaks into English.
  const d = t('j');
  const h = t('h');
  const m = t('min');
  const s = t('s');
  if (days > 0) return `${days} ${d} ${hours} ${h}`;
  if (hours > 0) return `${hours} ${h} ${minutes} ${m}`;
  if (minutes > 0) return `${minutes} ${m}`;
  return `${seconds} ${s}`;
}

/** `mm:ss` pour le compte à rebours de session. */
export function clock(seconds: number | null): string {
  if (seconds === null) return '—';
  const safe = Math.max(0, seconds);
  const minutes = String(Math.floor(safe / 60)).padStart(2, '0');
  const secs = String(Math.floor(safe % 60)).padStart(2, '0');
  return `${minutes}:${secs}`;
}
