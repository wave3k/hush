// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * La fenêtre d'approbation : un terminal qui s'ouvre sur « hush review » quand un
 * agent dépose une demande.
 *
 * Désactivée par défaut. Une fenêtre qui demande le mot de passe maître sans
 * qu'on ait rien tapé y habitue, et un autre processus du même compte peut en
 * dessiner une pareille (voir THREAT-MODEL.md).
 *
 * Rien de ce que l'agent a écrit ne passe par ici : la fenêtre reçoit le dossier
 * et le nom du coffre, en arguments séparés, et lit la demande dans le coffre une
 * fois le mot de passe donné.
 */
import { spawn } from 'node:child_process';
import { readFileSync, rmSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { brokerEnv, selfCommand } from './broker/spawn.ts';
import { t } from './i18n.ts';
import { alive } from './unlockLimit.ts';

/** Après un refus ou une fenêtre fermée, aucune autre ne s'ouvre pendant ce temps. */
export const QUIET_MS = 5 * 60_000;
/** Au-delà, un pid encore vivant est sans doute celui d'un autre programme. */
const STALE_MS = 30 * 60_000;
/** Le temps qu'un terminal démarre et prenne sa place dans le fichier d'état. */
const LAUNCH_MS = 5000;

interface WindowState {
  /** Processus de la fenêtre ouverte ; 0 quand elle est fermée. */
  pid: number;
  startedAt: number;
  quietUntil: number;
}

export const windowStatePath = (home: string): string => join(home, 'approval-window.json');

function readState(home: string): WindowState | null {
  try {
    const raw = JSON.parse(readFileSync(windowStatePath(home), 'utf8')) as Partial<WindowState>;
    return { pid: Number(raw.pid) || 0, startedAt: Number(raw.startedAt) || 0, quietUntil: Number(raw.quietUntil) || 0 };
  } catch {
    return null;
  }
}

const isOpen = (state: WindowState, now: number): boolean =>
  state.pid > 0 && state.pid !== process.pid && now - state.startedAt < STALE_MS && alive(state.pid);

/** Pourquoi ne pas ouvrir de fenêtre maintenant, ou null. */
export function windowBusy(home: string, now = Date.now()): 'open' | 'quiet' | null {
  const state = readState(home);
  if (!state) return null;
  if (isOpen(state, now)) return 'open';
  // Borné : une horloge reculée ne doit pas couper les fenêtres pour longtemps.
  return state.quietUntil > now && state.quietUntil <= now + QUIET_MS ? 'quiet' : null;
}

/**
 * Une fenêtre à la fois. La pause est écrite dès l'ouverture : une fenêtre fermée
 * d'un clic n'a pas l'occasion de l'écrire en partant.
 */
export function claimWindow(home: string, now = Date.now()): boolean {
  const path = windowStatePath(home);
  const state: WindowState = { pid: process.pid, startedAt: now, quietUntil: now + QUIET_MS };
  for (let attempt = 0; attempt < 3; attempt += 1) {
    try {
      writeFileSync(path, JSON.stringify(state), { flag: 'wx', mode: 0o600 });
      return true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') return true; // dossier en lecture seule
    }
    const other = readState(home);
    if (other && isOpen(other, now)) return false;
    try {
      unlinkSync(path);
    } catch {
      /* retiré entre-temps */
    }
  }
  return false;
}

/** `quiet` : l'humain a refusé, remis à plus tard ou n'a pas répondu. */
export function releaseWindow(home: string, quiet: boolean, now = Date.now()): void {
  const path = windowStatePath(home);
  try {
    if (quiet) writeFileSync(path, JSON.stringify({ pid: 0, startedAt: 0, quietUntil: now + QUIET_MS }), { mode: 0o600 });
    else unlinkSync(path);
  } catch {
    /* sans fichier d'état, la fenêtre suivante s'ouvrira simplement */
  }
}

type Which = (name: string) => string | null;

/** Terminaux de Linux, et comment chacun reçoit une commande en arguments séparés. */
const TERMINALS: Array<[string, string[]]> = [
  ['xdg-terminal-exec', []],
  ['ghostty', ['-e']],
  ['kitty', []],
  ['alacritty', ['-e']],
  ['foot', []],
  ['wezterm', ['start', '--']],
  ['ptyxis', ['--']],
  ['gnome-terminal', ['--']],
  ['konsole', ['-e']],
  ['xfce4-terminal', ['-x']],
  ['xterm', ['-e']],
];

/**
 * macOS : Terminal ouvre un fichier « .command ». Lui parler par AppleScript
 * demanderait une autorisation d'automatisation, et rien ne s'ouvrirait avant.
 */
const quoteShell = (arg: string): string => `'${arg.replaceAll("'", "'\\''")}'`;

/** Le programme et ses arguments viennent de l'environnement : PowerShell ne les interprète pas. */
const POWERSHELL = 'Start-Process -FilePath $env:HUSH_WINDOW_EXE -ArgumentList $env:HUSH_WINDOW_ARGS';

/** Un argument dans une ligne de commande Windows, selon les règles de CommandLineToArgvW. */
const quoteWindows = (arg: string): string =>
  arg && !/[\s"]/.test(arg) ? arg : `"${arg.replace(/(\\*)"/g, '$1$1\\"').replace(/(\\+)$/, '$1$1')}"`;

export interface Launch {
  argv: string[];
  env?: Record<string, string>;
  /** Script à écrire avant de lancer. */
  script?: { path: string; content: string };
}

export type Launcher = { ok: true; wrap: (command: string[], home: string) => Launch } | { ok: false; reason: string };

/** Comment ouvrir un terminal ici, ou pourquoi c'est impossible. */
export function findLauncher(
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
  which: Which = Bun.which,
): Launcher {
  if (env.SSH_CONNECTION || env.SSH_CLIENT || env.SSH_TTY) return { ok: false, reason: t('session SSH') };

  if (platform === 'darwin') {
    return {
      ok: true,
      wrap: (command, home) => {
        const path = resolve(home, 'approval-window.command');
        return {
          argv: ['/usr/bin/open', '-a', 'Terminal', path],
          script: { path, content: `#!/bin/sh\nexec ${command.map(quoteShell).join(' ')}\n` },
        };
      },
    };
  }
  if (platform === 'win32') {
    const powershell = join(env.SystemRoot ?? 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
    return {
      ok: true,
      wrap: ([exe, ...args]) => ({
        argv: [powershell, '-NoProfile', '-NonInteractive', '-Command', POWERSHELL],
        env: { HUSH_WINDOW_EXE: exe!, HUSH_WINDOW_ARGS: args.map(quoteWindows).join(' ') },
      }),
    };
  }
  if (!env.WAYLAND_DISPLAY && !env.DISPLAY) return { ok: false, reason: t('pas de session graphique (ni WAYLAND_DISPLAY ni DISPLAY)') };
  for (const [name, before] of TERMINALS) {
    const path = which(name);
    if (path) return { ok: true, wrap: (command) => ({ argv: [path, ...before, ...command] }) };
  }
  return { ok: false, reason: t('aucun terminal trouvé') };
}

/** « hush review » pour ce coffre. `context` : nom d'un coffre distant, ou null. */
export function reviewCommand(home: string, context: string | null): string[] {
  const { cmd, args } = selfCommand(['review', '--window', `--home=${resolve(home)}`, `--context=${context ?? 'local'}`]);
  return [cmd, ...args];
}

/** Ni jeton, ni session, ni mot de passe : la fenêtre demande toujours le mot de passe. */
export function windowEnv(base: NodeJS.ProcessEnv, home: string): NodeJS.ProcessEnv {
  const env = brokerEnv(base, home);
  for (const prefix of ['HUSH', 'COLDVAULT']) {
    delete env[`${prefix}_TOKEN`];
    delete env[`${prefix}_SESSION`];
  }
  return env;
}

const launchPath = (home: string): string => join(home, 'approval-window.launch');

/**
 * Entre le lancement et `claimWindow`, le terminal démarre : ce fichier retient la
 * place, pour tous les « hush mcp » du dossier. Un seul d'entre eux obtient vrai.
 */
export function claimLaunch(home: string, now = Date.now()): boolean {
  const path = launchPath(home);
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      writeFileSync(path, String(now), { flag: 'wx', mode: 0o600 });
      return true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') return true; // dossier en lecture seule
    }
    try {
      // L'heure du fichier, pas son contenu : l'autre processus vient peut-être de le créer.
      if (Math.abs(now - statSync(path).mtimeMs) < LAUNCH_MS) return false;
      unlinkSync(path);
    } catch {
      /* retiré entre-temps */
    }
  }
  return false;
}

/**
 * Ouvre la fenêtre. Renvoie la raison si elle ne s'ouvre pas. Sous Windows, la fin
 * de ce processus emporterait PowerShell avant qu'il ait lancé le terminal : on
 * attend donc sa réponse.
 */
export async function openApprovalWindow(home: string, context: string | null): Promise<string | null> {
  const launcher = findLauncher();
  if (!launcher.ok) return launcher.reason;
  const now = Date.now();
  if (windowBusy(home, now) === 'open' || !claimLaunch(home, now)) return t('déjà ouverte');

  const { argv, env, script } = launcher.wrap(reviewCommand(home, context), home);
  if (script) {
    // Recréé à chaque fois : un fichier existant garderait ses droits.
    rmSync(script.path, { force: true });
    writeFileSync(script.path, script.content, { flag: 'wx', mode: 0o700 });
  }
  const child = spawn(argv[0]!, argv.slice(1), {
    // PowerShell détaché n'a pas de console, et n'ouvre rien.
    detached: process.platform !== 'win32',
    windowsHide: true,
    stdio: 'ignore',
    cwd: homedir(),
    env: { ...windowEnv(process.env, home), ...env },
  });
  const failed = await new Promise<string | null>((done) => {
    child.on('error', (error) => done(error.message));
    if (process.platform === 'win32') {
      child.on('exit', (code) => done(code === 0 ? null : t('PowerShell a échoué (code {code})', { code: code ?? '?' })));
    } else {
      child.on('spawn', () => {
        child.unref();
        done(null);
      });
    }
  });
  // Rien ne s'est ouvert : la prochaine demande peut réessayer tout de suite.
  if (failed) rmSync(launchPath(home), { force: true });
  return failed;
}
