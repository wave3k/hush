// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * Les options de chaque commande. Une option inconnue est refusée : ignorée, une
 * faute de frappe dans « --uses » ou « --ttl » créait un jeton plus large que
 * demandé, sans rien dire.
 */
import { t } from './i18n.ts';
import { HushError } from './errors.ts';

/** `--yes` ne fait que répondre aux confirmations : accepté partout, même sans question. */
const EVERYWHERE = ['home', 'context', 'json', 'help', 'yes'];

const OPTIONS: Record<string, string[]> = {
  tui: [],
  init: ['provisional', 'allow-demo'],
  unlock: ['shell'],
  lock: ['shell'],
  status: [],
  daemon: [],
  passwd: [],
  recover: ['new-recovery-key', 'force'],
  'recovery-key': [],
  doctor: ['reseal', 'fix-permissions'],
  mcp: [],
  pending: [],
  requests: [],
  approve: ['ttl', 'uses', 'allow-sensitive', 'digest'],
  deny: [],
  review: ['window'],
  window: [],
  backup: [],
  'backup auto': ['keep'],
  'restore-backup': [],
  audit: ['out', 'limit', 'since', 'until', 'actor', 'action', 'item', 'denied', 'force'],
  'audit retention': ['keep-days'],
  'audit export': ['keep-days', 'force'],
  'audit prune': ['keep-days', 'archive'],
  contexts: [],
  use: [],
  connect: ['ssh', 'name', 'fingerprint', 'code'],
  disconnect: [],
  invite: [],
  clients: [],
  unpair: [],
  token: [],
  'token create': ['for', 'name', 'tag', 'item', 'type', 'ttl', 'uses', 'allow-sensitive'],
  'token list': [],
  'token revoke': ['for'],
  'token rotate': [],
  'token purge': [],
  'token info': [],
  whoami: [],
  lend: ['for'],
  exec: ['item', 'env', 'stdin', 'wait', 'for', 'reason'],
  check: ['require'],
  add: ['type', 'value', 'value-stdin', 'username', 'url', 'notes', 'tag'],
  get: ['copy', 'wait', 'for', 'reason'],
  list: ['tag', 'trash'],
  edit: ['type', 'value', 'value-stdin', 'username', 'url', 'notes', 'tag', 'clear-tags', 'name'],
  rm: [],
  remove: [],
  restore: [],
  purge: [],
  history: [],
  rollback: ['version'],
};

/**
 * Commandes qui accordent un accès : un mot en trop y est refusé aussi. « -ttl 5m »
 * ou « —ttl 5m » passaient pour des arguments, et la durée par défaut s'appliquait.
 */
const MAX_POSITIONAL: Record<string, number> = { approve: 1, review: 0, window: 1, 'token create': 1 };

/** Nombre de retouches entre deux noms, pour proposer le plus proche. */
function distance(a: string, b: string): number {
  let row = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i += 1) {
    const next = [i];
    for (let j = 1; j <= b.length; j += 1) {
      next[j] = Math.min(row[j]! + 1, next[j - 1]! + 1, row[j - 1]! + (a[i - 1] === b[j - 1] ? 0 : 1));
    }
    row = next;
  }
  return row[b.length]!;
}

/** Ne juge pas les commandes inconnues ni internes : le point d'entrée s'en charge. */
export function checkArguments(command: string | null, positional: string[], flags: Record<string, unknown>): void {
  const sub = positional[0] ?? '';
  const full = command === null ? 'tui' : OPTIONS[`${command} ${sub}`] ? `${command} ${sub}` : command;
  if (!Object.hasOwn(OPTIONS, full)) return;

  const allowed = [...OPTIONS[full]!, ...EVERYWHERE];
  for (const name of Object.keys(flags)) {
    if (allowed.includes(name)) continue;
    const closest = allowed
      .map((option) => ({ option, far: distance(name, option) }))
      .sort((a, b) => a.far - b.far)[0]!;
    const hint = closest.far <= 2 ? t(' — voulais-tu dire --{option} ?', { option: closest.option }) : '';
    throw new HushError(t('option inconnue pour « {command} » : --{name}', { command: `hush ${full}`, name }) + hint);
  }

  const max = MAX_POSITIONAL[full];
  if (max !== undefined && positional.length > max) {
    throw new HushError(t('argument en trop : « {arg} » (une option commence par deux tirets)', { arg: positional[max]! }));
  }
}
