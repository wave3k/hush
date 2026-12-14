// SPDX-License-Identifier: AGPL-3.0-or-later
import { envVar } from './env.ts';
/**
 * Presse-papiers best-effort (Wayland, X11, macOS, Windows), avec effacement
 * automatique : un secret copié ne doit pas y traîner indéfiniment.
 */

type Platform = NodeJS.Platform;

const WRITERS = (platform: Platform): string[][] =>
  platform === 'darwin'
    ? [['pbcopy']]
    : platform === 'win32'
      ? [['clip']]
      : [['wl-copy'], ['xclip', '-selection', 'clipboard'], ['xsel', '--clipboard', '--input']];

const READERS = (platform: Platform): string[][] =>
  platform === 'darwin'
    ? [['pbpaste']]
    : platform === 'win32'
      ? [['powershell', '-NoProfile', '-Command', 'Get-Clipboard']]
      : [['wl-paste', '--no-newline'], ['xclip', '-selection', 'clipboard', '-o'], ['xsel', '--clipboard', '--output']];

async function tryCopy(command: string[], text: string): Promise<boolean> {
  let proc: ReturnType<typeof Bun.spawn>;
  try {
    proc = Bun.spawn(command, { stdin: 'pipe', stdout: 'ignore', stderr: 'ignore' });
  } catch {
    return false;
  }

  const sink = proc.stdin as { write(data: string): void; end(): void } | undefined;
  if (!sink) return false;

  try {
    sink.write(text);
    sink.end();
    const timer = setTimeout(() => {
      try {
        proc.kill();
      } catch {
        /* ignore */
      }
    }, 1200);
    const code = await proc.exited;
    clearTimeout(timer);
    return code === 0;
  } catch {
    return false;
  }
}

export async function copyToClipboard(text: string, platform: Platform = process.platform): Promise<boolean> {
  for (const command of WRITERS(platform)) {
    if (await tryCopy(command, text)) return true;
  }
  return false;
}

/** Synchrone : utilisable à la sortie du programme. null si aucun outil ne répond. */
function readClipboardSync(platform: Platform): string | null {
  for (const command of READERS(platform)) {
    try {
      const proc = Bun.spawnSync(command, { stdout: 'pipe', stderr: 'ignore', timeout: 1000 });
      if (proc.exitCode === 0) return proc.stdout.toString().replace(/\r?\n$/, '');
    } catch {
      /* outil absent : suivant */
    }
  }
  return null;
}

function writeClipboardSync(text: string, platform: Platform): boolean {
  for (const command of WRITERS(platform)) {
    try {
      const proc = Bun.spawnSync(command, { stdin: Buffer.from(text), stdout: 'ignore', stderr: 'ignore', timeout: 1000 });
      if (proc.exitCode === 0) return true;
    } catch {
      /* suivant */
    }
  }
  return false;
}

/**
 * Efface le presse-papiers s'il contient encore `secret`. Si on ne peut pas le
 * relire, on l'efface quand même : mieux vaut perdre une copie que laisser un secret.
 */
export function clearIfStill(secret: string, platform: Platform = process.platform): boolean {
  const current = readClipboardSync(platform);
  // La relecture perd le saut de ligne final (clé SSH, PEM) : on compare sans.
  if (current !== null && current !== secret.replace(/\r?\n$/, '')) return false;
  return writeClipboardSync('', platform);
}

/** Délai d'effacement, en secondes. 0 désactive. Défaut : 30 s. */
export function clipboardClearSeconds(): number {
  const raw = envVar('CLIPBOARD_CLEAR');
  if (raw === undefined || raw === '') return 30;
  const value = Number(raw);
  return Number.isFinite(value) && value >= 0 ? value : 30;
}

/** Un seul effacement en attente : la dernière copie remplace la précédente. */
export class ClipboardGuard {
  private pending: { secret: string; timer: ReturnType<typeof setTimeout> } | null = null;
  /** Avance à chaque `flush` : une copie commencée avant est périmée. */
  private epoch = 0;
  private readonly writing = new Set<Promise<unknown>>();

  constructor(
    private delaySeconds = clipboardClearSeconds(),
    private readonly clear: (secret: string) => boolean = (secret) => clearIfStill(secret),
  ) {}

  setDelay(seconds: number): void {
    this.delaySeconds = Number.isFinite(seconds) && seconds >= 0 ? seconds : this.delaySeconds;
  }

  /**
   * Copie et programme l'effacement. Renvoie le délai, ou null si la copie a
   * échoué ou n'a plus lieu d'être (verrouillage pendant l'écriture).
   */
  copy(secret: string, copier: (text: string) => Promise<boolean> = copyToClipboard): Promise<number | null> {
    const write = this.write(secret, copier);
    const settled = write.catch(() => undefined).finally(() => this.writing.delete(settled));
    this.writing.add(settled);
    return write;
  }

  private async write(secret: string, copier: (text: string) => Promise<boolean>): Promise<number | null> {
    const epoch = this.epoch;
    if (!(await copier(secret))) return null;
    // Le secret vient d'arriver après le verrouillage ou la sortie : on le retire.
    if (epoch !== this.epoch) {
      this.clear(secret);
      return null;
    }
    this.cancel();
    if (this.delaySeconds > 0) {
      const timer = setTimeout(() => this.clearPending(), this.delaySeconds * 1000);
      timer.unref?.();
      this.pending = { secret, timer };
    }
    return this.delaySeconds;
  }

  /**
   * Efface maintenant ce qui était programmé (appelé aussi à la sortie).
   * `true` = vidé, `false` = effacement incertain (outil absent), `null` = rien
   * en attente. Le verrouillage s'en sert pour ne pas promettre à tort.
   */
  flush(): boolean | null {
    this.epoch += 1;
    return this.clearPending();
  }

  /** Une copie est en train d'être écrite. */
  get busy(): boolean {
    return this.writing.size > 0;
  }

  /** Avant de quitter : attend les écritures en cours, pour que leur retrait ait lieu. */
  async settle(timeoutMs = 3000): Promise<void> {
    await Promise.race([Promise.all(this.writing), new Promise((resolve) => setTimeout(resolve, timeoutMs).unref?.())]);
  }

  private clearPending(): boolean | null {
    if (!this.pending) return null;
    const { secret, timer } = this.pending;
    clearTimeout(timer);
    this.pending = null;
    return this.clear(secret);
  }

  private cancel(): void {
    if (this.pending) clearTimeout(this.pending.timer);
    this.pending = null;
  }
}
