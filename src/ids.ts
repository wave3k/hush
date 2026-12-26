// SPDX-License-Identifier: AGPL-3.0-or-later
import { t } from './i18n.ts';
import { HushError } from './errors.ts';

/**
 * Les identifiants affichés sont tronqués à 8 caractères. On accepte donc un
 * préfixe, mais seulement s'il désigne une seule entrée : révoquer le mauvais
 * appareil ou le mauvais jeton serait pire qu'une erreur.
 */
export function resolveId<T extends { id: string }>(entries: T[], query: string, what: string): T {
  const needle = query.trim();
  if (!needle) throw new HushError(t('identifiant de {what} requis', { what }));

  const exact = entries.find((entry) => entry.id === needle);
  if (exact) return exact;

  const matches = entries.filter((entry) => entry.id.startsWith(needle));
  if (matches.length === 0) throw new HushError(t("aucun {what} avec l'identifiant {needle}", { what, needle }));
  if (matches.length > 1) {
    const ids = matches.map((entry) => entry.id.slice(0, 12)).join(', ');
    throw new HushError(t('identifiant ambigu « {needle} » ({what}) : {ids} — donne plus de caractères', { needle, what, ids }));
  }
  return matches[0];
}
