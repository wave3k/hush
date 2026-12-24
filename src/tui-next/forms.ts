// SPDX-License-Identifier: AGPL-3.0-or-later
/** Les formulaires : une liste de champs, et ce que leur validation demande au coffre. */
import { t } from '../i18n.ts';
import type { ItemFull } from '../ops.ts';
import type { AddOptions, ItemType } from '../vault.ts';
import { ITEM_TYPES, isItemType } from '../vault.ts';
import { parseTtl, type CreateTokenOptions } from '../tokens.ts';
import { parseTags, TOKEN_TTL_CHOICES } from '../tui/state.ts';

export interface Field {
  id: string;
  label: string;
  value: string;
  kind: 'text' | 'secret' | 'choice';
  choices?: readonly string[];
}

export type Submit =
  | { type: 'add' }
  | { type: 'edit'; original: string }
  | { type: 'token' }
  | { type: 'passwd' }
  | { type: 'doctor' };

export interface Form {
  kind: 'form';
  title: string;
  fields: Field[];
  focus: number;
  error: string | null;
  busy: boolean;
  submit: Submit;
  /** Une fenêtre imposée : échap ne la ferme pas. */
  forced?: boolean;
}

const form = (title: string, submit: Submit, fields: Field[]): Form => ({ kind: 'form', title, fields, focus: 0, error: null, busy: false, submit });
const text = (id: string, label: string, value = ''): Field => ({ id, label, value, kind: 'text' });
const secret = (id: string, label: string, value = ''): Field => ({ id, label, value, kind: 'secret' });
const choice = (id: string, label: string, choices: readonly string[], value: string): Field => ({ id, label, value, choices, kind: 'choice' });

export function itemForm(current?: ItemFull): Form {
  return form(
    current ? t('modifier {v}', { v: current.name }) : t('nouveau secret'),
    current ? { type: 'edit', original: current.name } : { type: 'add' },
    [
      text('name', t('Nom'), current?.name),
      choice('type', t('Type'), ITEM_TYPES, current?.type ?? 'password'),
      secret('value', t('Valeur'), current?.value),
      text('username', t('Identifiant'), current?.username ?? ''),
      text('url', 'URL', current?.url ?? ''),
      text('tags', t('Tags'), current?.tags.join(', ')),
      text('notes', t('Notes'), current?.notes ?? ''),
    ],
  );
}

/** « tous » et « illimité » sont des libellés : la valeur gardée est vide. */
export const ALL = '';
export const TOKEN_USES = ['1', '10', '50', '200', '1000', ALL] as const;

export const tokenForm = (): Form =>
  form(t('nouveau jeton'), { type: 'token' }, [
    text('name', t('Agent')),
    text('tags', t('Tags')),
    text('items', t('Items')),
    choice('types', t('Types'), [ALL, ...ITEM_TYPES], ALL),
    choice('ttl', t('Durée'), TOKEN_TTL_CHOICES, '1h'),
    choice('uses', t('Usages'), TOKEN_USES, '200'),
    choice('sensitive', t('Sensibles'), [t('non'), t('oui')], t('non')),
  ]);

/** `forced` : le choix du mot de passe d'un coffre provisoire, qui ne se remet pas à plus tard. */
export const passwordForm = (forced = false): Form => ({
  ...form(forced ? t('choisis ton mot de passe') : t('changer le mot de passe'), { type: 'passwd' }, [
    secret('current', t('Actuel')),
    secret('next', t('Nouveau')),
    secret('confirm', t('Confirmation')),
  ]),
  forced,
});

export const doctorForm = (): Form => form(t('diagnostic'), { type: 'doctor' }, [secret('password', t('Mot de passe'))]);

export const read = (entry: Form, id: string): string => entry.fields.find((field) => field.id === id)?.value ?? '';

export function itemOptions(entry: Form): AddOptions {
  const name = read(entry, 'name').trim();
  const type = read(entry, 'type');
  const value = read(entry, 'value');
  if (!name) throw new Error(t('le nom est requis'));
  if (!isItemType(type)) throw new Error(t('type inconnu : {unknown}', { unknown: type }));
  if (!value && type !== 'note') throw new Error(t('la valeur est requise'));
  const optional = (id: 'username' | 'url' | 'notes') => (read(entry, id) ? { [id]: read(entry, id) } : {});
  return { name, type: type as ItemType, value, tags: parseTags(read(entry, 'tags')), ...optional('username'), ...optional('url'), ...optional('notes') };
}

export function tokenOptions(entry: Form): CreateTokenOptions {
  const name = read(entry, 'name').trim();
  const tags = parseTags(read(entry, 'tags'));
  const items = parseTags(read(entry, 'items'));
  const type = read(entry, 'types');
  const uses = read(entry, 'uses');
  if (!name) throw new Error(t('le nom est requis'));
  if (!tags.length && !items.length) throw new Error(t('au moins un tag ou un item'));
  return {
    name,
    tags,
    items,
    types: isItemType(type) ? [type] : [],
    ttlSeconds: parseTtl(read(entry, 'ttl')),
    uses: uses === ALL ? null : Number(uses),
    sensitiveOk: read(entry, 'sensitive') === t('oui'),
  };
}

export function newPassword(entry: Form): { current: string; next: string } {
  const current = read(entry, 'current');
  const next = read(entry, 'next');
  if (!current || !next) throw new Error(t('mot de passe requis'));
  if (next !== read(entry, 'confirm')) throw new Error(t('les deux saisies ne correspondent pas'));
  return { current, next };
}
