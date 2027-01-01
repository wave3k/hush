// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * « Nouveautés » : l'essentiel de la version installée, montré une fois par les TUI
 * après une mise à jour, avec un lien vers le changelog complet.
 *
 * Rien n'est téléchargé : les phrases sont dans le programme, et le navigateur ne
 * s'ouvre que sur une touche.
 */
import { spawn } from 'node:child_process';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { windowEnv } from './approvalWindow.ts';
import { loadConfig, savePreferences } from './config.ts';
import { getLocale, t } from './i18n.ts';
import { VERSION } from './version.ts';

export interface News {
  version: string;
  lines: string[];
}

/**
 * La plus récente d'abord, trois ou quatre phrases courtes par version. Une version
 * publiée doit avoir son entrée (vérifié par un test) ; une entrée en avance sur le
 * programme n'est pas montrée.
 */
export const NOTES: Array<{ version: string; lines: Array<() => string> }> = [
  {
    version: '0.3.4',
    lines: [
      () => t('Correctifs de sécurité : sceau du coffre, jetons, sauvegardes et journal. Le détail est dans le changelog.'),
      () => t('« hush approve --yes » exige --digest, l’empreinte affichée par « hush pending ».'),
      () => t('Coffre partagé entre plusieurs machines : mets-les toutes à jour. Une version plus ancienne le dirait modifié hors de Hush.'),
    ],
  },
  {
    version: '0.3.3',
    lines: [
      () => t('Un secret proposé par un agent ne s’accepte que si sa fiche a été affichée en entier.'),
      () => t('Accepter un secret proposé est refusé si le coffre a été modifié hors de Hush.'),
      () => t('Coffre distant : l’interface oublie de nouveau le mot de passe après le délai d’inactivité.'),
    ],
  },
  {
    version: '0.3.2',
    lines: [
      () => t('Correctifs de sécurité : jetons modifiés hors de Hush, journal, sauvegardes et essais de mot de passe. Le détail est dans le changelog.'),
      () => t('Un jeton créé avant la 0.2.4 au nombre d’usages inconnu ne reçoit plus de nouveaux secrets : crée-en un nouveau.'),
      () => t('Depuis la 0.3.0 : une fenêtre pour répondre aux agents (à activer dans les réglages), et des secrets qu’ils peuvent proposer.'),
    ],
  },
  {
    version: '0.3.1',
    lines: [
      () => t('« hush_exec » ne peut plus rendre un morceau de secret quand la sortie de la commande est coupée.'),
      () => t('Windows : un compteur d’essais bloqué par un autre programme ne lève plus l’attente après trop de mots de passe faux.'),
      () => t('Depuis la 0.3.0 : une fenêtre pour répondre aux agents (à activer dans les réglages), et des secrets qu’ils peuvent proposer.'),
    ],
  },
  {
    version: '0.3.0',
    lines: [
      () => t('Fenêtre d’approbation : quand un agent demande un accès, un terminal peut s’ouvrir pour y répondre. À activer dans les réglages.'),
      () => t('Un agent peut proposer un nouveau secret : il n’entre dans le coffre que si tu l’acceptes.'),
      () => t('« hush review » passe les demandes en attente une par une.'),
      () => t('Les réglages permettent d’activer ou de couper plus de choses : souris, ouverture des demandes, presse-papiers, nouveautés.'),
    ],
  },
  {
    version: '0.2.6',
    lines: [
      () => t('La langue choisie vaut partout, commandes comprises.'),
      () => t('Un mot de passe maître de moins de 12 caractères est signalé au premier lancement.'),
      () => t('Revenir à une ancienne version ne peut plus donner le même nom à deux secrets.'),
    ],
  },
];

/** Négatif si `a` est plus ancienne que `b`. Une version illisible vaut 0.0.0. */
export function compareVersions(a: string, b: string): number {
  const parts = (version: string): number[] => (/^(\d+)\.(\d+)\.(\d+)/.exec(version) ?? []).slice(1).map(Number);
  const [left, right] = [parts(a), parts(b)];
  for (let i = 0; i < 3; i += 1) {
    const difference = (left[i] ?? 0) - (right[i] ?? 0);
    if (difference) return difference;
  }
  return 0;
}

/** Les nouveautés de cette version, ou de la dernière qui en avait. */
export function latestNews(version = VERSION): News | null {
  const note = NOTES.find((entry) => compareVersions(entry.version, version) <= 0);
  return note ? { version: note.version, lines: note.lines.map((line) => line()) } : null;
}

/**
 * À montrer à l'ouverture, ou null. Sans version enregistrée, le poste vient d'une
 * version qui ne la notait pas : c'est une mise à jour (un premier lancement la note).
 */
export function pendingNews(home: string, version = VERSION): News | null {
  const { lastVersion, whatsNew } = loadConfig(home).preferences;
  if (!whatsNew || compareVersions(version, lastVersion) <= 0) return null;
  const news = latestNews(version);
  return news && compareVersions(news.version, lastVersion) > 0 ? news : null;
}

/** Cette version a été vue : elle ne s'annonce plus. */
export function markVersionSeen(home: string, version = VERSION): void {
  try {
    if (loadConfig(home).preferences.lastVersion !== version) savePreferences(home, { lastVersion: version });
  } catch {
    /* dossier en lecture seule : on le redira la prochaine fois */
  }
}

export type NewsLink = 'site' | 'github';

export function newsUrl(link: NewsLink, version: string): string {
  return link === 'github'
    ? `https://github.com/wave3k/hush/releases/tag/v${version}`
    : `https://hush.teroryx.fyi/${getLocale() === 'fr' ? 'fr/' : ''}docs/changelog#v${version.replaceAll('.', '-')}`;
}

/** Le programme qui ouvre une adresse ici, ou null (SSH, pas d'écran, rien d'installé). */
export function browserCommand(
  url: string,
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
  which: (name: string) => string | null = Bun.which,
): string[] | null {
  if (env.SSH_CONNECTION || env.SSH_CLIENT || env.SSH_TTY) return null;
  if (platform === 'darwin') return ['/usr/bin/open', url];
  if (platform === 'win32') return [join(env.SystemRoot ?? 'C:\\Windows', 'System32', 'rundll32.exe'), 'url.dll,FileProtocolHandler', url];
  if (!env.WAYLAND_DISPLAY && !env.DISPLAY) return null;
  const opener = which('xdg-open');
  return opener ? [opener, url] : null;
}

/** Au-delà, l'ouvreur tourne encore : le navigateur est lancé. */
const OPEN_MS = 1500;

/** Ouvre le changelog dans le navigateur. Faux si rien ne s'est ouvert. */
export function openNews(home: string, link: NewsLink, version: string): Promise<boolean> {
  const command = browserCommand(newsUrl(link, version));
  if (!command) return Promise.resolve(false);
  return new Promise((done) => {
    const child = spawn(command[0]!, command.slice(1), {
      detached: process.platform !== 'win32',
      windowsHide: true,
      stdio: 'ignore',
      cwd: homedir(),
      // Le navigateur n'hérite ni du mot de passe ni d'un jeton.
      env: windowEnv(process.env, home),
    });
    const timer = setTimeout(() => done(true), OPEN_MS);
    const settle = (ok: boolean): void => {
      clearTimeout(timer);
      done(ok);
    };
    child.on('error', () => settle(false));
    child.on('exit', (code) => settle(code === 0));
    child.unref();
  });
}
