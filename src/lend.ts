// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * « hush lend » : prêter un accès en choisissant dans une liste. Le périmètre
 * vient d'une sélection, jamais d'une frappe : pas de nom ni de tag à deviner.
 */
import { t } from './i18n.ts';
import { HushError } from './errors.ts';
import type { ItemSummary } from './ops.ts';

export interface LendChoices {
  items: ItemSummary[];
  /** Tags présents, triés, avec leur nombre de secrets. */
  tags: Array<{ tag: string; count: number }>;
}

export function lendChoices(items: ItemSummary[]): LendChoices {
  const sorted = [...items].sort((a, b) => a.name.localeCompare(b.name));
  const counts = new Map<string, number>();
  for (const item of sorted) for (const tag of item.tags) counts.set(tag, (counts.get(tag) ?? 0) + 1);
  return {
    items: sorted,
    tags: [...counts].map(([tag, count]) => ({ tag, count })).sort((a, b) => a.tag.localeCompare(b.tag)),
  };
}

/** « 1,3 t2 » → les secrets 1 et 3, et le deuxième tag. Un numéro hors liste est refusé. */
export function parseSelection(input: string, choices: LendChoices): { items: string[]; tags: string[] } {
  const items = new Set<string>();
  const tags = new Set<string>();

  for (const part of input.split(/[\s,]+/).filter(Boolean)) {
    const match = /^(t?)(\d+)$/i.exec(part);
    const index = match ? Number(match[2]) - 1 : -1;
    const entry = match?.[1] ? choices.tags[index]?.tag : choices.items[index]?.name;
    if (entry === undefined) throw new HushError(t('choix inconnu : « {part} »', { part }));
    (match![1] ? tags : items).add(entry);
  }

  if (items.size === 0 && tags.size === 0) throw new HushError(t('rien de choisi'));
  return { items: [...items], tags: [...tags] };
}
