// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * « hush exec » : donner un secret à une commande, le temps qu'elle tourne,
 * sans l'écrire sur la sortie ni sur le disque.
 *
 * Limite à connaître : la commande reçoit la valeur, elle peut donc l'afficher.
 * Cela évite les fuites accidentelles (historique, journal d'agent, fichier
 * temporaire), pas un agent qui choisit de lancer « env ».
 */
import { dlopen, FFIType } from 'bun:ffi';
import { constants } from 'node:os';
import { t } from './i18n.ts';
import { HushError } from './errors.ts';
import { createJob } from './winjob.ts';

/** Une valeur secrète ne doit pas pouvoir détourner l'exécution de la commande. */
const RESERVED = /^(PATH|HOME|SHELL|IFS|ENV|BASH_ENV|NODE_OPTIONS|PYTHONPATH|LD_.*|DYLD_.*|HUSH_.*|COLDVAULT_.*)$/;

/** « gh-github » → GH_GITHUB. */
export const defaultEnvName = (item: string): string =>
  item
    .toUpperCase()
    .replace(/[^A-Z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .replace(/^(?=\d)/, '_');

export function checkEnvName(name: string): string {
  if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) {
    throw new HushError(t('« {name} » n’est pas un nom de variable : précise --env NOM', { name }));
  }
  if (RESERVED.test(name)) throw new HushError(t('la variable {name} est réservée : choisis un autre --env', { name }));
  return name;
}

const PR_SET_DUMPABLE = 4;
let environHidden = false;

/**
 * Linux : retire à la commande l'environnement de « hush », qu'elle lirait dans
 * `/proc/$PPID/environ` (mot de passe, session ou jeton), et sa mémoire. Un
 * processus « non dumpable » n'ouvre plus ces fichiers qu'à root. Un shell
 * intermédiaire ne suffirait pas : il reste à remonter d'un parent. Le fils, lui,
 * redevient ordinaire à son lancement. Meilleur effort : sans libc connue, la
 * commande est lancée quand même.
 */
export function hideEnviron(): void {
  if (environHidden || process.platform !== 'linux') return;
  const musl = `libc.musl-${process.arch === 'arm64' ? 'aarch64' : 'x86_64'}.so.1`;
  for (const name of ['libc.so.6', musl]) {
    try {
      const long = FFIType.u64;
      const libc = dlopen(name, { prctl: { args: [FFIType.i32, long, long, long, long], returns: FFIType.i32 } });
      environHidden = libc.symbols.prctl(PR_SET_DUMPABLE, 0, 0, 0, 0) === 0;
      return;
    } catch {
      /* autre libc */
    }
  }
}

/** L'environnement du fils : jamais les accès au coffre du parent. */
export function childEnv(parent: NodeJS.ProcessEnv): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(parent)) {
    if (value !== undefined && !/^(HUSH|COLDVAULT)_(TOKEN|PASSWORD|NEW_PASSWORD|SESSION)$/.test(key)) env[key] = value;
  }
  return env;
}

export interface ExecOptions {
  command: string[];
  value: string;
  /** Nom de la variable, ou null pour passer la valeur sur l'entrée standard. */
  envName: string | null;
}

/** Lance la commande et renvoie son code de sortie. */
export async function execWithSecret({ command, value, envName }: ExecOptions): Promise<number> {
  hideEnviron();
  const env = childEnv(process.env);
  if (envName !== null) {
    if (value.includes('\0')) throw new HushError(t('cette valeur ne tient pas dans une variable : utilise --stdin'));
    env[envName] = value;
  }

  // Un superviseur qui n'arrête que « hush » doit arrêter la commande : on relaie,
  // puis on attend qu'elle termine pour rendre son code.
  let child: ReturnType<typeof Bun.spawn> | null = null;
  const forwarded = ['SIGINT', 'SIGTERM', 'SIGHUP'] as const;
  const forward = (signal: NodeJS.Signals) => {
    // Au clavier, le terminal envoie déjà Ctrl+C à tout le groupe : le relayer le doublerait.
    if (signal === 'SIGINT' && process.stdin.isTTY) return;
    child?.kill(signal);
  };
  for (const signal of forwarded) process.on(signal, forward);
  try {
    child = Bun.spawn(command, {
      env,
      stdin: envName === null ? new TextEncoder().encode(value) : 'inherit',
      stdout: 'inherit',
      stderr: 'inherit',
    });
    await child.exited;
    // Tué par un signal : convention du shell, 128 + numéro.
    return child.signalCode ? 128 + constants.signals[child.signalCode as NodeJS.Signals] : (child.exitCode ?? 1);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      throw new HushError(t('commande introuvable : {name}', { name: command[0]! }), 127);
    }
    throw error;
  } finally {
    for (const signal of forwarded) process.off(signal, forward);
  }
}

// ---------------------------------------------------------------- sortie capturée

export const EXEC_MAX_CAPTURE = 1024 * 1024;
export const EXEC_MAX_RETURN = 64 * 1024;
export const REDACTED = '[REDACTED]';

/** Le même secret sous les formes où un programme l'écrit le plus souvent. */
function secretForms(value: string): string[] {
  const forms = new Set<string>();
  const add = (form: string): void => {
    if (form.length >= 4) forms.add(form);
  };
  add(value);
  add(value.trim());
  add(encodeURIComponent(value));
  add(Buffer.from(value).toString('base64'));
  add(Buffer.from(value).toString('base64url'));
  add(Buffer.from(value).toString('hex'));
  add(JSON.stringify(value).slice(1, -1));
  // Les plus longues d'abord : une forme ne doit pas en masquer une autre à moitié.
  return [...forms].sort((a, b) => b.length - a.length);
}

/**
 * Masque le secret dans un texte. Au mieux seulement : une commande qui
 * transforme la valeur (inversée, chiffrée, coupée en morceaux) passe à travers.
 */
export function redactSecret(output: string, value: string): { text: string; redacted: boolean } {
  let text = output;
  let redacted = false;
  for (const form of secretForms(value)) {
    if (text.includes(form)) {
      text = text.split(form).join(REDACTED);
      redacted = true;
    }
  }
  return { text, redacted };
}

/**
 * Longueur du plus long début de `form`, incomplet, sur lequel `text` se termine.
 * Temps linéaire (Knuth-Morris-Pratt) : essayer chaque longueur bloquerait le
 * serveur MCP plusieurs secondes sur un grand secret répétitif.
 */
function partialTail(text: string, form: string): number {
  const tail = text.slice(-(form.length - 1));
  const size = Math.min(form.length, tail.length);
  // border[i] : plus long début de `form` qui termine aussi form[0..i].
  const border = new Int32Array(size);
  for (let i = 1, matched = 0; i < size; i += 1) {
    while (matched > 0 && form.charCodeAt(i) !== form.charCodeAt(matched)) matched = border[matched - 1]!;
    if (form.charCodeAt(i) === form.charCodeAt(matched)) matched += 1;
    border[i] = matched;
  }
  let matched = 0;
  for (let i = 0; i < tail.length; i += 1) {
    while (matched > 0 && tail.charCodeAt(i) !== form.charCodeAt(matched)) matched = border[matched - 1]!;
    if (tail.charCodeAt(i) === form.charCodeAt(matched)) matched += 1;
  }
  return matched;
}

/**
 * Une sortie coupée peut finir au milieu du secret : le masquage ne reconnaît
 * que les copies entières, donc on retire ce début de secret resté en fin de texte.
 */
export function dropPartialSecret(text: string, value: string): string {
  // La coupure peut aussi tomber au milieu d'un caractère.
  let end = text.length;
  while (end > 0 && text[end - 1] === '\uFFFD') end -= 1;
  const whole = text.slice(0, end);
  const drop = Math.max(0, ...secretForms(value).map((form) => partialTail(whole, form)));
  return whole.slice(0, whole.length - drop);
}

export interface CapturedRun {
  exitCode: number;
  stdout: string;
  stderr: string;
  redacted: boolean;
  truncated: boolean;
  timedOut: boolean;
}

export interface CaptureOptions extends ExecOptions {
  timeoutMs: number;
}

/** Temps laissé aux tubes pour se vider après l'arrêt, avant de cesser de lire. */
const KILL_GRACE_MS = 500;

/** La commande et tout ce qu'elle a lancé. */
interface ProcessTree {
  kill(): void;
  /** La commande a fini d'elle-même : on cesse de la suivre sans rien arrêter. */
  release(): void;
}

/**
 * Tuer le seul fils direct laisse un « sh -c » ou un « npm run » continuer, secret
 * en main, et garder les tubes ouverts. Ailleurs que sous Windows, le fils est chef
 * de son groupe (« detached ») : on vise le groupe. Sous Windows, un job.
 */
function processTree(pid: number): ProcessTree {
  const job = process.platform === 'win32' ? createJob(pid) : null;
  return {
    kill: () => {
      try {
        if (process.platform !== 'win32') process.kill(-pid, 'SIGKILL');
        else if (!job?.terminate()) {
          Bun.spawnSync(['taskkill', '/pid', String(pid), '/t', '/f'], { stdout: 'ignore', stderr: 'ignore' });
        }
      } catch {
        /* plus personne à arrêter */
      }
    },
    release: () => job?.release(),
  };
}

/** Commandes en cours : hors de notre groupe, un signal reçu ne les atteint plus tout seul. */
const running = new Set<ProcessTree>();
const STOP_SIGNALS = ['SIGINT', 'SIGTERM', 'SIGHUP'] as const;

function stopRunning(signal: NodeJS.Signals): void {
  for (const tree of running) tree.kill();
  running.clear();
  for (const each of STOP_SIGNALS) process.off(each, stopRunning);
  // Sans autre écouteur, le signal reprend son effet par défaut.
  if (process.listenerCount(signal) === 0) process.kill(process.pid, signal);
}

function track(tree: ProcessTree): () => void {
  if (running.size === 0) for (const signal of STOP_SIGNALS) process.on(signal, stopRunning);
  running.add(tree);
  return () => {
    tree.release();
    running.delete(tree);
    if (running.size === 0) for (const signal of STOP_SIGNALS) process.off(signal, stopRunning);
  };
}

/**
 * Comme `execWithSecret`, mais pour un appelant dont la sortie standard est un
 * protocole (le serveur MCP) : la sortie est captée, bornée, puis expurgée de la
 * valeur avant d'être rendue. Le délai arrête la commande et ses
 * sous-processus ; au-delà de EXEC_MAX_CAPTURE octets de sortie, aussi.
 */
export async function runCaptured({ command, value, envName, timeoutMs }: CaptureOptions): Promise<CapturedRun> {
  hideEnviron();
  const env = childEnv(process.env);
  if (envName !== null) {
    if (value.includes('\0')) throw new HushError(t('cette valeur ne tient pas dans une variable : utilise --stdin'));
    env[envName] = value;
  }

  let child: ReturnType<typeof Bun.spawn>;
  try {
    child = Bun.spawn(command, {
      env,
      stdin: envName === null ? new TextEncoder().encode(value) : 'ignore',
      stdout: 'pipe',
      stderr: 'pipe',
      detached: process.platform !== 'win32',
    });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      throw new HushError(t('commande introuvable : {name}', { name: command[0]! }), 127);
    }
    throw error;
  }

  let timedOut = false;
  let overflow = false;
  const tree = processTree(child.pid);
  const untrack = track(tree);
  const readers: ReadableStreamDefaultReader<Uint8Array>[] = [];
  let grace: ReturnType<typeof setTimeout> | undefined;
  const stop = (): void => {
    tree.kill();
    // Un sous-processus sorti du groupe peut tenir les tubes : on n'attend pas.
    grace ??= setTimeout(() => {
      for (const reader of readers) void reader.cancel().catch(() => {});
    }, KILL_GRACE_MS);
  };
  const timer = setTimeout(() => {
    timedOut = true;
    stop();
  }, timeoutMs);

  const collect = async (stream: ReadableStream<Uint8Array>): Promise<Buffer> => {
    const chunks: Buffer[] = [];
    let size = 0;
    const reader = stream.getReader() as ReadableStreamDefaultReader<Uint8Array>;
    readers.push(reader);
    for (;;) {
      const { done, value: chunk } = await reader.read();
      if (done) break;
      chunks.push(Buffer.from(chunk));
      size += chunk.length;
      if (size > EXEC_MAX_CAPTURE) {
        overflow = true;
        stop();
        await reader.cancel().catch(() => {});
        break;
      }
    }
    return Buffer.concat(chunks).subarray(0, EXEC_MAX_CAPTURE);
  };

  try {
    const [out, err] = await Promise.all([
      collect(child.stdout as ReadableStream<Uint8Array>),
      collect(child.stderr as ReadableStream<Uint8Array>),
      child.exited,
    ]);

    const clean = (raw: Buffer): { text: string; redacted: boolean } => {
      const masked = redactSecret(raw.toString('utf8'), value);
      // Commande arrêtée en route (trop de sortie, délai) : la fin est coupée.
      return overflow || timedOut ? { ...masked, text: dropPartialSecret(masked.text, value) } : masked;
    };
    const cleanOut = clean(out);
    const cleanErr = clean(err);
    const cut = (text: string): string => (text.length > EXEC_MAX_RETURN ? `${text.slice(0, EXEC_MAX_RETURN)}…` : text);

    return {
      exitCode: child.signalCode ? 128 + constants.signals[child.signalCode as NodeJS.Signals] : (child.exitCode ?? 1),
      stdout: cut(cleanOut.text),
      stderr: cut(cleanErr.text),
      redacted: cleanOut.redacted || cleanErr.redacted,
      truncated: overflow || cleanOut.text.length > EXEC_MAX_RETURN || cleanErr.text.length > EXEC_MAX_RETURN,
      timedOut,
    };
  } finally {
    clearTimeout(timer);
    clearTimeout(grace);
    untrack();
  }
}
