// SPDX-License-Identifier: AGPL-3.0-or-later
/** Bibliothèque native importée comme fichier : on ne récupère que son chemin. */
declare module '*.so' {
  const path: string;
  export default path;
}
