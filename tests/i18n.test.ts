// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * L'i18n ne doit jamais casser l'interface : une clé manquante retombe sur le
 * français, et les valeurs d'état (comparées dans le code) ne sont pas traduites.
 */
import { describe, expect, test } from 'bun:test';
import { EN, getLocale, normalizeLocale, setLocale, t } from '../src/i18n.ts';

describe('langue', () => {
  test('normalise les variantes locales', () => {
    expect(normalizeLocale('fr_FR.UTF-8')).toBe('fr');
    expect(normalizeLocale('en-US')).toBe('en');
    expect(normalizeLocale('EN')).toBe('en');
    expect(normalizeLocale('de')).toBeNull();
    expect(normalizeLocale('')).toBeNull();
    expect(normalizeLocale(undefined)).toBeNull();
  });

  test('le français est la langue par défaut', () => {
    setLocale(null);
    expect(getLocale()).toBe('fr');
    expect(t('aucune session en cours')).toBe('aucune session en cours');
  });

  test('une langue inconnue retombe sur le français', () => {
    setLocale('fr');
    setLocale('de');
    expect(getLocale()).toBe('fr');
  });
});

describe('traduction', () => {
  test('traduit une phrase connue', () => {
    setLocale('fr');
    const french = t('Mot de passe maître');
    setLocale('en');
    expect(t('Mot de passe maître')).toBe('Master password');
    expect(french).toBe('Mot de passe maître');
    setLocale('fr');
  });

  test('une clé inconnue reste en français plutôt que de disparaître', () => {
    setLocale('en');
    expect(t('cette phrase n’existe pas dans le dictionnaire')).toBe(
      'cette phrase n’existe pas dans le dictionnaire',
    );
    setLocale('fr');
  });

  test('préserve l’indentation de la mise en page', () => {
    setLocale('en');
    expect(t('    Sans elle et sans ton mot de passe, les données sont perdues.')).toBe(
      '    Without it and without your password, the data is lost.',
    );
    setLocale('fr');
  });

  test('interpole les {valeurs}', () => {
    setLocale('en');
    expect(t('il y a {n} min', { n: 5 })).toBe('5 min ago');
    setLocale('fr');
    expect(t('il y a {n} min', { n: 5 })).toBe('il y a 5 min');
  });

  test('une valeur absente reste visible', () => {
    setLocale('en');
    expect(t('il y a {n} min', {})).toBe('{n} min ago');
    setLocale('fr');
  });

  test('français : espaces insécables avant la ponctuation et dans les guillemets', () => {
    setLocale('fr');
    expect(t('usage : ')).toBe('usage\u00A0: ');
    expect(t('n° 1284')).toBe('n°\u00A01284');
    expect(t('Déplacer « github » dans la corbeille ?')).toBe(
      'Déplacer «\u00A0github\u00A0» dans la corbeille\u00A0?',
    );
    setLocale('en');
    expect(t('usage : ')).toBe('usage: ');
    setLocale('fr');
  });
});

describe('le dictionnaire', () => {
  test('ne contient pas de valeur vide', () => {
    for (const [key, value] of Object.entries(EN)) {
      expect(value.trim().length).toBeGreaterThan(0);
      expect(key.trim().length).toBeGreaterThan(0);
    }
  });

  test('les valeurs d’état gardent leur identifiant en code', () => {
    // `token.status` est comparé (`=== 'actif'`) : le type reste 'actif' quel que
    // soit la langue. Seul l'affichage passe par t(), comme dans la TUI.
    setLocale('en');
    expect(t('ok')).toBe('ok');
    expect(t('actif')).toBe('active');
    setLocale('fr');
  });
});

describe('les libellés évalués au chargement', () => {
  // `t()` appelé au niveau module fige la langue du moment de l'import, avant
  // que `initLocale()` n'ait lu HUSH_LANG. Ces constantes-là doivent exposer
  // une fonction, et non une valeur déjà traduite.
  test('les réglages suivent la langue courante', async () => {
    const { settingsLabel } = await import('../src/tui/state.ts');
    setLocale('fr');
    expect(settingsLabel('passwd')).toBe('Changer le mot de passe');
    setLocale('en');
    expect(settingsLabel('passwd')).toBe('Change the master password');
    setLocale('fr');
  });

  test('les champs de jeton suivent la langue courante', async () => {
    const { tokenFields, tokenUseChoices } = await import('../src/tui/state.ts');
    setLocale('fr');
    expect(tokenFields()[4]).toBe('Durée');
    expect(tokenUseChoices()[5]).toBe('illimité');
    setLocale('en');
    expect(tokenFields()[4]).toBe('Duration');
    expect(tokenUseChoices()[5]).toBe('unlimited');
    setLocale('fr');
  });
});

describe('les surfaces d’action sont traduites', () => {
  // Régression : les retours d'action de la TUI étaient des gabarits français
  // en dur, sans t(). En anglais, chaque geste réussi répondait en français,
  // et check-i18n.py ne voyait rien puisqu'il ne cherche que t('…').
  test('les messages d’action interpolent et se traduisent', () => {
    setLocale('en');
    try {
      expect(t('{nom} ajouté', { nom: 'github' })).toBe('github added');
      expect(t('{nom} dans la corbeille', { nom: 'github' })).toBe('github moved to the trash');
      expect(t('jeton {nom} révoqué', { nom: 'ci-bot' })).toBe('token ci-bot revoked');
      expect(t('demande de {nom} refusée', { nom: 'claude-code' })).toBe('request from claude-code denied');
      expect(t('appareil {nom} révoqué', { nom: 'portable' })).toBe('device portable revoked');
      expect(t('valeur copiée — effacée dans {n} s', { n: 30 })).toBe('value copied — cleared in 30 s');
    } finally {
      setLocale('fr');
    }
  });

  test('les titres d’écran interpolent le contexte', () => {
    setLocale('en');
    try {
      expect(t('{contexte} · jetons d’agents', { contexte: 'local' })).toBe('local · agent tokens');
      expect(t('{contexte} · journal d’audit', { contexte: 'vps' })).toBe('vps · audit log');
    } finally {
      setLocale('fr');
    }
  });
});
