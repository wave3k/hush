// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * Erreurs portées par la CLI.
 *
 * Codes de sortie (convention du projet) :
 *   0  succès
 *   1  erreur
 *   2  refus d'autorisation (mauvais mot de passe, accès non accordé)
 */
export class HushError extends Error {
  readonly code: number;

  constructor(message: string, code = 1) {
    super(message);
    this.name = 'HushError';
    this.code = code;
  }
}

/** Le secret n'a pas été délivré : mauvais mot de passe, jeton invalide, refus. */
export class AuthError extends HushError {
  constructor(message: string) {
    super(message, 2);
    this.name = 'AuthError';
  }
}
