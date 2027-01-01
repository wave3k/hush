// SPDX-License-Identifier: AGPL-3.0-or-later
import { t } from './i18n.ts';
import { chmodSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import { configPath, ensureHome } from './paths.ts';
import { HushError } from './errors.ts';
import { cleanName } from './limits.ts';

export interface ContextEntry {
  name: string;
  /** `local` ou `ssh://hôte` */
  target: string;
  clientId: string;
  label: string;
  fingerprint: string;
}

/** Réglages du poste, hors du coffre : ils survivent au verrouillage. */
export interface Preferences {
  /** Secondes avant verrouillage de la session. 0 désactive. */
  autoLockSeconds: number;
  /** Secondes avant effacement du presse-papiers. 0 désactive. */
  clipboardClearSeconds: number;
  /** Langue de l'interface : `fr` ou `en`. Vide = français. `HUSH_LANG` l'emporte. */
  lang: string;
  /** Ouvrir une fenêtre quand un agent local demande un accès (« hush window on »). */
  approvalWindow: boolean;
  /** Ouvrir une demande d'accès dès qu'elle arrive, dans les TUI. Sinon, « v ». */
  requestPopup: boolean;
  /** Clics et molette dans les TUI. Sans eux, le terminal sélectionne du texte. */
  mouse: boolean;
  /** Animations de la nouvelle TUI. `HUSH_MOTION` l'emporte. */
  animations: boolean;
  /** Montrer les nouveautés après une mise à jour. */
  whatsNew: boolean;
  /** Dernière version ouverte sur ce poste. Vide : jamais notée. */
  lastVersion: string;
}

export const DEFAULT_PREFERENCES: Preferences = {
  autoLockSeconds: 900,
  clipboardClearSeconds: 30,
  lang: '',
  approvalWindow: false,
  requestPopup: true,
  mouse: true,
  animations: true,
  whatsNew: true,
  lastVersion: '',
};

export interface Config {
  default: string;
  vaults: Record<string, ContextEntry>;
  preferences: Preferences;
}

/** Sans prototype : « constructor » ou « __proto__ » n'y désignent rien tant que personne ne les a enregistrés. */
const emptyVaults = <T>(): Record<string, T> => Object.create(null) as Record<string, T>;

export const emptyConfig = (): Config => ({
  default: 'local',
  vaults: emptyVaults(),
  preferences: { ...DEFAULT_PREFERENCES },
});

function preferenceNumber(value: unknown, fallback: number, max: number): number {
  const parsed = typeof value === 'number' ? value : Number(value);
  if (!Number.isFinite(parsed) || parsed < 0 || parsed > max) return fallback;
  return Math.floor(parsed);
}

export function loadConfig(home: string): Config {
  const path = configPath(home);
  if (!existsSync(path)) return emptyConfig();

  const raw = readFileSync(path, 'utf8');
  let parsed: Record<string, unknown>;
  try {
    parsed = Bun.TOML.parse(raw) as Record<string, unknown>;
  } catch (error) {
    throw new HushError(t('config illisible ({path}) : {v}', { path, v: (error as Error).message }));
  }

  const vaults = emptyVaults<ContextEntry>();
  const table = (parsed.vaults ?? {}) as Record<string, Record<string, unknown>>;

  for (const [rawName, value] of Object.entries(table)) {
    // Un config.toml hostile ne peut pas exécuter, mais il peut nommer un
    // contexte avec des invisibles : on applique la même règle que les items.
    const name = cleanName(rawName, t('le nom du contexte'), 64);
    vaults[name] = {
      name,
      target: String(value.target ?? 'local'),
      clientId: String(value.client_id ?? ''),
      label: String(value.label ?? ''),
      fingerprint: String(value.fingerprint ?? ''),
    };
  }

  const rawPrefs = (parsed.preferences ?? {}) as Record<string, unknown>;
  const preferences: Preferences = {
    autoLockSeconds: preferenceNumber(rawPrefs.auto_lock_seconds, DEFAULT_PREFERENCES.autoLockSeconds, 86_400),
    clipboardClearSeconds: preferenceNumber(
      rawPrefs.clipboard_clear_seconds,
      DEFAULT_PREFERENCES.clipboardClearSeconds,
      3_600,
    ),
    lang: typeof rawPrefs.lang === 'string' ? rawPrefs.lang : '',
    approvalWindow: rawPrefs.approval_window === true,
    requestPopup: rawPrefs.request_popup !== false,
    mouse: rawPrefs.mouse !== false,
    animations: rawPrefs.animations !== false,
    whatsNew: rawPrefs.whats_new !== false,
    lastVersion: typeof rawPrefs.last_version === 'string' ? rawPrefs.last_version : '',
  };

  return {
    default: cleanName(String(parsed.default ?? 'local'), t('le nom du contexte'), 64),
    vaults,
    preferences,
  };
}

/**
 * Langue enregistrée, ou vide. Lue avant tout le reste : une config illisible ne
 * doit pas arrêter une commande qui n'en a pas besoin, donc rien n'est levé ici.
 */
export function savedLanguage(home: string): string {
  try {
    const parsed = Bun.TOML.parse(readFileSync(configPath(home), 'utf8')) as { preferences?: { lang?: unknown } };
    const lang = parsed.preferences?.lang;
    return typeof lang === 'string' ? lang : '';
  } catch {
    return '';
  }
}

/** Un réglage absent garde sa valeur : un écran n'efface pas ceux qu'il ne montre pas. */
export function savePreferences(home: string, changes: Partial<Preferences>): void {
  const config = loadConfig(home);
  const preferences: Preferences = { ...config.preferences, ...changes };
  config.preferences = {
    autoLockSeconds: preferenceNumber(preferences.autoLockSeconds, DEFAULT_PREFERENCES.autoLockSeconds, 86_400),
    clipboardClearSeconds: preferenceNumber(
      preferences.clipboardClearSeconds,
      DEFAULT_PREFERENCES.clipboardClearSeconds,
      3_600,
    ),
    lang: typeof preferences.lang === 'string' ? preferences.lang : '',
    approvalWindow: preferences.approvalWindow === true,
    requestPopup: preferences.requestPopup !== false,
    mouse: preferences.mouse !== false,
    animations: preferences.animations !== false,
    whatsNew: preferences.whatsNew !== false,
    lastVersion: preferences.lastVersion,
  };
  saveConfig(home, config);
}

export function saveConfig(home: string, config: Config): void {
  ensureHome(home);

  const vaults = emptyVaults<unknown>();
  for (const [name, entry] of Object.entries(config.vaults)) {
    vaults[name] = {
      target: entry.target,
      client_id: entry.clientId,
      label: entry.label,
      fingerprint: entry.fingerprint,
    };
  }

  const toml = Bun.TOML.stringify({
    default: config.default,
    vaults,
    preferences: {
      auto_lock_seconds: config.preferences.autoLockSeconds,
      clipboard_clear_seconds: config.preferences.clipboardClearSeconds,
      // Stored only when set, so an untouched config stays clean.
      ...(config.preferences.lang ? { lang: config.preferences.lang } : {}),
      ...(config.preferences.approvalWindow ? { approval_window: true } : {}),
      ...(config.preferences.requestPopup ? {} : { request_popup: false }),
      ...(config.preferences.mouse ? {} : { mouse: false }),
      ...(config.preferences.animations ? {} : { animations: false }),
      ...(config.preferences.whatsNew ? {} : { whats_new: false }),
      ...(config.preferences.lastVersion ? { last_version: config.preferences.lastVersion } : {}),
    },
  });
  const path = configPath(home);
  writeFileSync(path, toml, 'utf8');
  try {
    chmodSync(path, 0o600);
  } catch {
    /* ignore */
  }
}

export function getContext(home: string, name: string): ContextEntry | null {
  return loadConfig(home).vaults[name] ?? null;
}

/**
 * Nom d'un contexte qu'on enregistre : la règle de relecture de `config.toml`,
 * sinon le fichier écrit ne se charge plus. `local` désigne toujours ce coffre.
 */
export function newContextName(raw: string): string {
  const name = cleanName(raw, t('le nom du contexte'), 64);
  // « __proto__ », « constructor »… désigneraient une propriété de tout objet.
  if (name === 'local' || name in Object.prototype) throw new HushError(t('le nom « {name} » est déjà pris', { name }));
  return name;
}

export function upsertContext(home: string, entry: ContextEntry, makeDefault = true): void {
  const config = loadConfig(home);
  const name = newContextName(entry.name);
  config.vaults[name] = { ...entry, name };
  if (makeDefault) config.default = name;
  if (!config.vaults[config.default]) config.default = 'local';
  saveConfig(home, config);
}

export function removeContext(home: string, name: string): boolean {
  const config = loadConfig(home);
  if (!config.vaults[name]) return false;
  delete config.vaults[name];
  if (config.default === name) config.default = 'local';
  saveConfig(home, config);
  return true;
}

/**
 * Renomme un coffre distant. Le nom n'est qu'une étiquette locale : la cible, le
 * client et l'empreinte ne changent pas, le coffre distant ne voit rien. « local »
 * est un identifiant (il vaut « ce poste » et sert de défaut) : il ne se renomme
 * pas, et personne ne peut prendre son nom.
 */
export function renameContext(home: string, from: string, to: string): string {
  if (from === 'local') throw new HushError(t('le coffre de ce poste ne se renomme pas'));
  const config = loadConfig(home);
  const entry = config.vaults[from];
  if (!entry) throw new HushError(t('contexte inconnu : {name}', { name: from }));

  const name = cleanName(to, t('le nom du contexte'), 64);
  if (name === from) return name;
  if (name === 'local' || name in Object.prototype || config.vaults[name]) {
    throw new HushError(t('le nom « {name} » est déjà pris', { name }));
  }

  // L'ordre de la liste ne bouge pas : on reconstruit la table en place.
  const vaults = emptyVaults<ContextEntry>();
  for (const [key, value] of Object.entries(config.vaults)) {
    vaults[key === from ? name : key] = key === from ? { ...entry, name } : value;
  }
  config.vaults = vaults;
  if (config.default === from) config.default = name;
  saveConfig(home, config);
  return name;
}

export function setDefault(home: string, name: string): void {
  const config = loadConfig(home);
  if (name !== 'local' && !Object.hasOwn(config.vaults, name)) {
    throw new HushError(t('contexte inconnu : {name}', { name }));
  }
  config.default = name;
  saveConfig(home, config);
}

export type Target = { kind: 'local' } | { kind: 'ssh'; host: string };

export function parseTarget(target: string): Target {
  if (!target || target === 'local') return { kind: 'local' };
  if (target.startsWith('ssh://')) {
    const host = target.slice('ssh://'.length).trim();
    if (!host) throw new HushError(t('cible ssh:// sans hôte'));
    return { kind: 'ssh', host };
  }
  throw new HushError(t('cible inconnue « {target} » (attendu : local ou ssh://hôte)', { target }));
}

/**
 * Délai d'auto-lock, en secondes. 0 = désactivé. Une valeur illisible retombe sur
 * 15 minutes : avant, « 0 » verrouillait en une seconde et « abc » ne verrouillait
 * jamais, sans rien dire.
 */
export function parseAutoLock(raw: string | undefined): number {
  if (raw === undefined || raw.trim() === '') return 900;
  const value = Number(raw);
  return Number.isFinite(value) && value >= 0 ? Math.floor(value) : 900;
}
