// SPDX-License-Identifier: AGPL-3.0-or-later
import { t } from './i18n.ts';
import { HushError } from './errors.ts';
import { safeText } from './text.ts';

/**
 * Bornes des entrées et forme des noms.
 *
 * Noms et tags sont normalisés en NFC : « café » saisi en caractère composé ou
 * en « e » + accent combinant désigne le même secret, et deux noms qui
 * s'affichent pareil ne peuvent pas coexister. Aucun caractère de contrôle,
 * de largeur nulle ou de direction (bidi) n'y est admis.
 *
 * Les noms se comparent sans la casse ; les tags gardent la leur (« dev » ne
 * couvre pas « Dev ») : changer cela élargirait en silence le périmètre des
 * jetons existants.
 */
export const LIMITS = {
  name: 256,
  tag: 64,
  tags: 32,
  types: 16,
  scopeItems: 128,
  username: 256,
  url: 2048,
  notes: 64 * 1024,
  value: 1024 * 1024,
  agentName: 128,
} as const;

/** Clé de comparaison d'un nom : NFC, sans espaces autour, sans casse. */
export const nameKey = (name: string): string => name.normalize('NFC').trim().toLowerCase();

const visible = (text: string): boolean => safeText(text) === text;

const CONFUSABLE_SCRIPTS = [/\p{Script=Latin}/u, /\p{Script=Cyrillic}/u, /\p{Script=Greek}/u];

/** Un mélange latin/cyrillique/grec rend deux noms visuellement identiques. */
export const mixesConfusableScripts = (text: string): boolean =>
  CONFUSABLE_SCRIPTS.filter((script) => script.test(text)).length > 1;

export function cleanName(raw: string, what = t('le nom de l\'item'), max: number = LIMITS.name): string {
  const name = String(raw ?? '').normalize('NFC').trim();
  if (!name) throw new HushError(t('{what} ne peut pas être vide', { what }));
  if (!visible(name)) throw new HushError(t('{what} contient des caractères invisibles ou de contrôle', { what }));
  if (name.normalize('NFKC') !== name) throw new HushError(t('{what} contient des caractères de compatibilité', { what }));
  if (mixesConfusableScripts(name)) throw new HushError(t('{what} mélange des écritures', { what }));
  if ([...name].length > max) throw new HushError(t('{what} dépasse {max} caractères', { what, max }));
  return name;
}

/**
 * Nom d'un item qu'on crée ou renomme : sans espace, pour ne jamais avoir à le
 * mettre entre guillemets. Les noms existants restent lisibles tels quels.
 */
export function cleanItemName(raw: string): string {
  const name = cleanName(raw);
  if (/\s/u.test(name)) {
    throw new HushError(
      t('le nom d’un item ne contient pas d’espace — essaie « {suggestion} »', { suggestion: name.replace(/\s+/gu, '-') }),
    );
  }
  return name;
}

/** Tags : NFC, sans vide, sans doublon, bornés en nombre et en longueur. */
export function cleanTags(raw: readonly string[], max: number = LIMITS.tags): string[] {
  const out: string[] = [];
  for (const entry of raw) {
    const tag = cleanName(entry, t('un tag'), LIMITS.tag);
    if (!out.includes(tag)) out.push(tag);
  }
  if (out.length > max) throw new HushError(t('au plus {max} tags', { max }));
  return out;
}

export function checkLength(value: string | undefined | null, max: number, what: string): void {
  if (value !== undefined && value !== null && value.length > max) {
    throw new HushError(t('{what} dépasse la limite ({max} caractères)', { what, max }));
  }
}
