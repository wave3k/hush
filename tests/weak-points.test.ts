// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * init sans effet de bord, durée de vie des jetons, presse-papiers, auto-lock.
 */
import { afterEach, describe, expect, test } from 'bun:test';
import { chmodSync, existsSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { insertClient, openDb } from '../src/db.ts';
import { initVault, unlockVault } from '../src/vault.ts';
import { createToken } from '../src/tokens.ts';
import { DEFAULT_PREFERENCES, saveConfig } from '../src/config.ts';
import { ClipboardGuard, clipboardClearSeconds } from '../src/clipboard.ts';
import { TuiClient } from '../src/tui/client.ts';
import { removeDir } from './support/rm.ts';
import { WINDOWS } from './support/platform.ts';

const ROOT = join(import.meta.dir, '..');
const PASSWORD = 'correct horse battery staple';
const dirs: string[] = [];
const savedEnv = { ...process.env };

afterEach(() => {
  for (const dir of dirs.splice(0)) removeDir(dir);
  for (const key of ['HUSH_AUTO_LOCK', 'HUSH_CLIPBOARD_CLEAR', 'HUSH_SSH_BIN']) {
    if (savedEnv[key] === undefined) delete process.env[key];
    else process.env[key] = savedEnv[key];
  }
});

const tempDir = (): string => {
  const dir = mkdtempSync(join(tmpdir(), 'coldvault-weak-'));
  dirs.push(dir);
  return dir;
};

function cli(home: string, args: string[], env: Record<string, string> = {}) {
  const proc = Bun.spawnSync(['bun', 'run', 'src/main.ts', ...args, '--home', home], {
    cwd: ROOT,
    env: { ...process.env, HUSH_SESSION: '', ...env },
    stdin: 'ignore',
    stdout: 'pipe',
    stderr: 'pipe',
  });
  return { code: proc.exitCode ?? -1, out: proc.stdout.toString(), err: proc.stderr.toString() };
}

describe('init sans effet de bord', () => {
  test('un coffre existant est signalé avant de demander le mot de passe', () => {
    const home = tempDir();
    expect(cli(home, ['init', '--json'], { HUSH_PASSWORD: PASSWORD }).code).toBe(0);
    const again = cli(home, ['init'], { HUSH_PASSWORD: '' });
    expect(again.code).toBe(1);
    expect(again.err).toContain('existe déjà');
  });

  test('un init sans mot de passe ne laisse pas de fichier vide', () => {
    const home = tempDir();
    const res = cli(home, ['init'], { HUSH_PASSWORD: '' });
    expect(res.code).not.toBe(0);
    expect(existsSync(join(home, 'vault.db'))).toBe(false);
  });

  test('init garde le contexte distant courant', () => {
    const home = tempDir();
    saveConfig(home, {
      default: 'vps',
      vaults: { vps: { name: 'vps', target: 'ssh://vps', clientId: 'c', label: 'l', fingerprint: 'f' } },
      preferences: { ...DEFAULT_PREFERENCES },
    });
    const res = cli(home, ['init', '--json'], { HUSH_PASSWORD: PASSWORD });
    expect(res.code).toBe(0);
    expect(cli(home, ['contexts', '--json']).out).toContain('"default":true');
    const contexts = cli(home, ['contexts', '--json']).out.trim().split('\n').map((l) => JSON.parse(l));
    expect(contexts.find((c: { name: string; default: boolean }) => c.default)?.name).toBe('vps');
  });
});

describe('durée de vie des jetons plafonnée', () => {
  test('plus de 365 jours est refusé, 365 accepté', async () => {
    const home = tempDir();
    const path = join(home, 'vault.db');
    const db = openDb(path, { create: true });
    await initVault(db, path, PASSWORD);
    const ctx = await unlockVault(db, path, PASSWORD);
    const base = { name: 'a', tags: ['dev'], types: [], items: [], uses: null };

    expect(() => createToken(ctx, { sensitiveOk: true, ...base, ttlSeconds: 366 * 86400 })).toThrow(/365 jours/);
    expect(() => createToken(ctx, { sensitiveOk: true, ...base, ttlSeconds: 365 * 86400 })).not.toThrow();
    db.close();

    const res = cli(home, ['token', 'create', '--for', 'x', '--tag', 'dev', '--ttl', '400d'], { HUSH_PASSWORD: PASSWORD });
    expect(res.code).toBe(1);
    expect(res.err).toContain('365 jours');
  });
});

describe('presse-papiers effacé', () => {
  const okCopier = async () => true;

  test('effacement après le délai, avec le secret copié', async () => {
    const cleared: string[] = [];
    const guard = new ClipboardGuard(0.05, (s) => (cleared.push(s), true));
    expect(await guard.copy('s3cr3t', okCopier)).toBe(0.05);
    expect(cleared).toEqual([]);
    await Bun.sleep(120);
    expect(cleared).toEqual(['s3cr3t']);
  });

  test('une nouvelle copie remplace l’effacement en attente ; flush efface tout de suite', async () => {
    const cleared: string[] = [];
    const guard = new ClipboardGuard(60, (s) => (cleared.push(s), true));
    await guard.copy('premier', okCopier);
    await guard.copy('second', okCopier);
    guard.flush();
    expect(cleared).toEqual(['second']);
    guard.flush();
    expect(cleared).toEqual(['second']);
  });

  test('délai 0 : pas d’effacement ; copie impossible : null', async () => {
    const cleared: string[] = [];
    const guard = new ClipboardGuard(0, (s) => (cleared.push(s), true));
    expect(await guard.copy('x', okCopier)).toBe(0);
    guard.flush();
    expect(cleared).toEqual([]);
    expect(await guard.copy('x', async () => false)).toBeNull();
  });

  test('flush dit si l’effacement a réellement réussi', async () => {
    const guard = new ClipboardGuard(60, () => true);
    expect(guard.flush()).toBeNull();
    await guard.copy('s3cr3t', okCopier);
    expect(guard.flush()).toBe(true);
    expect(guard.flush()).toBeNull();

    const failing = new ClipboardGuard(60, () => false);
    await failing.copy('s3cr3t', okCopier);
    expect(failing.flush()).toBe(false);
  });

  /** Une copie qu'on termine à la main, pour verrouiller pendant qu'elle écrit. */
  const gated = () => {
    let finish: () => void = () => undefined;
    const done = new Promise<void>((resolve) => (finish = resolve));
    return { finish, copier: async () => (await done, true) };
  };

  test('verrouiller pendant l’écriture retire la valeur dès qu’elle arrive', async () => {
    const cleared: string[] = [];
    const guard = new ClipboardGuard(60, (s) => (cleared.push(s), true));
    const slow = gated();
    const copy = guard.copy('s3cr3t', slow.copier);
    guard.flush();
    expect(cleared).toEqual([]);
    slow.finish();
    expect(await copy).toBeNull();
    expect(cleared).toEqual(['s3cr3t']);
  });

  test('settle attend l’écriture en cours avant de rendre la main', async () => {
    const cleared: string[] = [];
    const guard = new ClipboardGuard(60, (s) => (cleared.push(s), true));
    const slow = gated();
    void guard.copy('s3cr3t', slow.copier);
    guard.flush();
    setTimeout(slow.finish, 30);
    await guard.settle();
    expect(cleared).toEqual(['s3cr3t']);
  });

  test('l’échéance d’une ancienne copie ne périme pas la suivante', async () => {
    const cleared: string[] = [];
    const guard = new ClipboardGuard(0.03, (s) => (cleared.push(s), true));
    await guard.copy('ancien', okCopier);
    const slow = gated();
    const copy = guard.copy('nouveau', slow.copier);
    await Bun.sleep(80);
    slow.finish();
    expect(await copy).toBe(0.03);
    expect(cleared).toEqual(['ancien']);
  });

  test('HUSH_CLIPBOARD_CLEAR', () => {
    delete process.env.HUSH_CLIPBOARD_CLEAR;
    expect(clipboardClearSeconds()).toBe(30);
    process.env.HUSH_CLIPBOARD_CLEAR = '0';
    expect(clipboardClearSeconds()).toBe(0);
    process.env.HUSH_CLIPBOARD_CLEAR = 'n’importe quoi';
    expect(clipboardClearSeconds()).toBe(30);
  });
});

describe('TUI distante : auto-lock du mot de passe', () => {
  test.skipIf(WINDOWS)('après le délai d’inactivité, le mot de passe est oublié', async () => {
    // Serveur : un coffre avec un client appairé.
    const server = tempDir();
    const path = join(server, 'vault.db');
    const db = openDb(path, { create: true });
    await initVault(db, path, PASSWORD);
    insertClient(db, { id: 'client-tui', label: 'tui', fingerprint: null, pairedAt: Date.now(), lastSeenAt: null });
    db.close();

    // Faux ssh : vérifie le « -- » avant l'hôte, puis lance le RPC en local.
    const bin = tempDir();
    writeFileSync(
      join(bin, 'ssh'),
      `#!/bin/sh
while [ "$1" != "--" ]; do [ $# -eq 0 ] && { echo "pas de --" >&2; exit 9; }; shift; done
shift; shift
HUSH_HOME='${server}' exec bun run '${join(ROOT, 'src/main.ts')}' __rpc
`,
    );
    chmodSync(join(bin, 'ssh'), 0o755);

    const client = tempDir();
    saveConfig(client, {
      default: 'vps',
      vaults: { vps: { name: 'vps', target: 'ssh://fakehost', clientId: 'client-tui', label: 'tui', fingerprint: 'f' } },
      preferences: { ...DEFAULT_PREFERENCES },
    });

    process.env.HUSH_SSH_BIN = join(bin, 'ssh');
    // 12 s : plus long que les allers-retours du faux ssh (un processus Bun à
    // chaque appel), même sur une machine ou un runner chargé. Avec 1 s puis 5 s,
    // le déverrouillage expirait parfois avant la vérification qui le suit.
    process.env.HUSH_AUTO_LOCK = '12';
    const tui = new TuiClient(client);
    expect(tui.isRemote).toBe(true);

    await tui.unlock(PASSWORD);
    expect((await tui.status())!.unlocked).toBe(true);
    await tui.add({ name: 'k', type: 'password', value: 'v', tags: [] });

    await Bun.sleep(12_300);
    expect((await tui.status())!.unlocked).toBe(false);
    await expect(tui.get('k')).rejects.toThrow(/mot de passe requis/);
  }, 60_000);
});

describe('auto-lock : 0 = désactivé, valeur illisible = 15 min', () => {
  test('parseAutoLock', async () => {
    const { parseAutoLock } = await import('../src/config.ts');
    expect(parseAutoLock(undefined)).toBe(900);
    expect(parseAutoLock('')).toBe(900);
    expect(parseAutoLock('0')).toBe(0);
    expect(parseAutoLock('300')).toBe(300);
    expect(parseAutoLock('abc')).toBe(900);
    expect(parseAutoLock('-5')).toBe(900);
  });

  test('avec 0, le démon reste déverrouillé et n’annonce pas d’échéance', async () => {
    const { ensureBroker } = await import('../src/broker/spawn.ts');
    const { call, tryCall } = await import('../src/broker/client.ts');
    const home = tempDir();
    const path = join(home, 'vault.db');
    const db = openDb(path, { create: true });
    await initVault(db, path, PASSWORD);
    db.close();

    process.env.HUSH_AUTO_LOCK = '0';
    try {
      await ensureBroker(home);
      const { session } = await call<{ session: string }>(home, { op: 'unlock', password: PASSWORD });
      // Avant le correctif, le minuteur verrouillait à la première seconde.
      await Bun.sleep(2500);
      const status = await call<{ unlocked: boolean; auto_lock_seconds: number; expires_in_seconds: number | null }>(
        home,
        { op: 'status', session },
      );
      expect(status).toMatchObject({ unlocked: true, auto_lock_seconds: 0, expires_in_seconds: null });

      const shown = cli(home, ['status'], { HUSH_SESSION: session });
      expect(shown.out).toContain('auto-lock désactivé');
    } finally {
      await tryCall(home, { op: 'shutdown' });
    }
  }, 30_000);
});
