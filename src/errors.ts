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
  /** Raison stable, indépendante de la langue, pour l'appelant distant. */
  readonly reason?: ErrorReason;

  constructor(message: string, code = 1, reason?: ErrorReason) {
    super(message);
    this.name = 'HushError';
    this.code = code;
    this.reason = reason;
  }
}

/** « password_required » : la requête peut être rejouée avec le mot de passe maître. */
export type ErrorReason = 'password_required';

/** Le secret n'a pas été délivré : mauvais mot de passe, jeton invalide, refus. */
export class AuthError extends HushError {
  constructor(message: string, reason?: ErrorReason) {
    super(message, 2, reason);
    this.name = 'AuthError';
  }
}
