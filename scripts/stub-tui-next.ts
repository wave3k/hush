// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * Remplace l'interface expérimentale (HUSH_TUI=next) dans les binaires des
 * plateformes où sa bibliothèque native n'est pas embarquée. Voir scripts/build.ts.
 */
import { HushError } from '../src/errors.ts';
import { t } from '../src/i18n.ts';

const unavailable = (): never => {
  throw new HushError(t('HUSH_TUI=next n’est disponible que sur Linux x64 : utilise l’interface classique (sans HUSH_TUI)'));
};

export function prepareOpenTui(): string {
  return unavailable();
}

export async function runTuiNext(): Promise<void> {
  unavailable();
}
